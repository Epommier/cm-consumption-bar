// The saved usage history: one SQLite file only its owner can read. Nothing in it is ever deleted.
//   Rows are inserted or improved in place, so a shortened or missing transcript takes nothing away.
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const FORMAT = 1
const IDLE_MS = 30 * 60_000 // a longer gap between two entries is not agent time
const SAME_RESET_MS = 10 * 60_000 // two readings of one reset time differ by less than this
const LONG_PROMPT = 100_000 // tokens: above this, some models charge the whole reply at a higher rate
const CLOCK_SLACK_MS = 60_000 // a sample dated later than this was saved while the clock was wrong
const LIMIT_NAME = /^[^\p{Cc}<>]{1,200}$/u
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/ // as in scanner.mjs

const SCHEMA = `
  CREATE TABLE files (
    path TEXT PRIMARY KEY, size INTEGER, mtime REAL, metaSize INTEGER, metaMtime REAL, parser INTEGER,
    badLines INTEGER NOT NULL DEFAULT 0, unreadable INTEGER NOT NULL DEFAULT 0
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE transcripts (
    id INTEGER PRIMARY KEY, sessionId TEXT NOT NULL, agentId TEXT NOT NULL,
    project TEXT, customTitle TEXT, generatedTitle TEXT, version TEXT, costUsd REAL,
    agentType TEXT, description TEXT, toolCallId TEXT, depth INTEGER, copiedUntil INTEGER NOT NULL DEFAULT 0,
    UNIQUE (sessionId, agentId)
  ) STRICT;
  CREATE TABLE replies (
    id TEXT PRIMARY KEY, transcript INTEGER NOT NULL REFERENCES transcripts, time INTEGER NOT NULL,
    model TEXT, speed TEXT, input INTEGER NOT NULL, output INTEGER NOT NULL, cacheRead INTEGER,
    cacheWrite5m INTEGER, cacheWrite1h INTEGER, webSearches INTEGER, hasStop INTEGER NOT NULL,
    skill TEXT, plugin TEXT, agent TEXT, mcpServer TEXT, mcpTool TEXT
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE tool_calls (
    id TEXT PRIMARY KEY, transcript INTEGER NOT NULL REFERENCES transcripts, time INTEGER NOT NULL,
    name TEXT NOT NULL, error INTEGER, denial TEXT, elapsedMs INTEGER
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE activity (
    transcript INTEGER NOT NULL REFERENCES transcripts, startTime INTEGER NOT NULL, endTime INTEGER NOT NULL,
    PRIMARY KEY (transcript, startTime)
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE compactions (
    id TEXT PRIMARY KEY, transcript INTEGER NOT NULL REFERENCES transcripts, time INTEGER NOT NULL,
    trigger TEXT, tokensBefore INTEGER, tokensAfter INTEGER
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE task_outcomes (
    taskId TEXT PRIMARY KEY, time INTEGER NOT NULL, status TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;
  CREATE TABLE limit_samples (
    name TEXT NOT NULL, time INTEGER NOT NULL, percentage REAL NOT NULL, resetTime INTEGER,
    PRIMARY KEY (name, time)
  ) STRICT, WITHOUT ROWID;
  PRAGMA user_version = ${FORMAT};
`

const TOKENS = ['input', 'output', 'cacheRead', 'cacheWrite5m', 'cacheWrite1h', 'webSearches']
const LABELS = ['skill', 'plugin', 'agent', 'mcpServer', 'mcpTool']
const DENIED = {
  deniedByUser: 'user-rejected', deniedByAutoMode: 'automode-blocked',
  deniedAutoModeUnavailable: 'automode-unavailable', deniedByRule: 'permission-rule', deniedOther: 'other',
}

// Its `reason` is written here, so unlike an error message it is safe to show.
export class HistoryError extends Error {
  constructor(reason) {
    super(reason)
    this.reason = reason
  }
}

export const configDir = () => resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'))

const ignore = (code, run) => {
  try {
    run()
  } catch (err) {
    if (err.code !== code) throw err
  }
}

function secure(path, isExpected, mode, what) {
  const stat = lstatSync(path)
  if (!isExpected(stat)) throw new HistoryError(`The history ${what} is a link or has the wrong type. Nothing was changed.`)
  if (!process.getuid) return // Windows: the user profile's own permissions apply
  if (stat.uid !== process.getuid()) throw new HistoryError(`The history ${what} belongs to another user. Nothing was changed.`)
  if ((stat.mode & 0o7777) !== mode) chmodSync(path, mode)
}

// Another scan may be creating the same folder and file, or removing its journal, at this moment.
function securePaths() {
  const dir = join(configDir(), 'consumption-history')
  const file = join(dir, 'history.db')
  const isFile = stat => stat.isFile()
  ignore('EEXIST', () => mkdirSync(dir, { mode: 0o700 }))
  secure(dir, stat => stat.isDirectory(), 0o700, 'folder')
  ignore('EEXIST', () => closeSync(openSync(file, 'wx', 0o600)))
  secure(file, isFile, 0o600, 'file')
  ignore('ENOENT', () => secure(`${file}-journal`, isFile, 0o600, 'journal'))
  return file
}

function transaction(db, begin, run) {
  db.exec(begin)
  try {
    const result = run()
    db.exec('COMMIT')
    return result
  } catch (err) {
    try {
      db.exec('ROLLBACK')
    } catch {} // SQLite has already rolled back by itself after some errors
    throw err
  }
}

function openDatabase() {
  const db = new DatabaseSync(securePaths())
  try {
    db.exec('PRAGMA busy_timeout = 30000')
    transaction(db, 'BEGIN IMMEDIATE', () => {
      const check = db.prepare('PRAGMA quick_check').all()
      if (check.length !== 1 || check[0].quick_check !== 'ok') throw new HistoryError('The saved history is damaged. It was left as it is.')
      const version = db.prepare('PRAGMA user_version').get().user_version
      if (version === FORMAT) return
      if (version !== 0) throw new HistoryError('The saved history has another format, probably from a newer version of this plugin. It was left as it is.')
      if (db.prepare('SELECT count(*) AS n FROM sqlite_schema').get().n) throw new HistoryError('history.db was not made by this plugin. It was left as it is.')
      db.exec(SCHEMA)
    })
    return db
  } catch (err) {
    db.close()
    // SQLITE_CORRUPT and SQLITE_NOTADB, whose extended codes keep the plain one in the low byte
    if ([11, 26].includes(err.errcode & 0xff)) throw new HistoryError('The saved history is damaged. It was left as it is.')
    throw err
  }
}

// Column names come from this file only; every value is a bound parameter.
const insert = (table, ...columns) => `INSERT INTO ${table} (${columns}) VALUES (${columns.map(c => `:${c}`)}) ON CONFLICT DO NOTHING`
const update = (table, ...columns) => `UPDATE ${table} SET ${columns.map(c => `${c} = :${c}`)} WHERE id = :id`

// Writing equal values would still change the file, so only a real improvement is written.
function improve(statement, saved, next) {
  if (Object.keys(next).some(key => next[key] !== saved[key])) statement.run({ ...next, id: saved.id })
}

const pick = (keys, choose) => Object.fromEntries(keys.map(key => [key, choose(key)]))

function mergePeriods(periods) {
  const merged = []
  for (const { startTime, endTime } of periods.sort((a, b) => a.startTime - b.startTime)) {
    const last = merged.at(-1)
    if (last && startTime - last.endTime <= IDLE_MS) last.endTime = Math.max(last.endTime, endTime)
    else merged.push({ startTime, endTime })
  }
  return merged
}

export function openStore() {
  const db = openDatabase()
  const session = ['project', 'customTitle', 'generatedTitle', 'version', 'costUsd', 'agentType', 'description', 'toolCallId', 'depth']
  const reply = ['model', 'speed', ...TOKENS, 'hasStop', ...LABELS]
  const sql = {
    file: db.prepare('SELECT * FROM files WHERE path = :path'),
    saveFile: db.prepare(`
      INSERT INTO files VALUES (:path, :size, :mtime, :metaSize, :metaMtime, :parser, :badLines, :unreadable)
      ON CONFLICT DO UPDATE SET size = excluded.size, mtime = excluded.mtime, metaSize = excluded.metaSize,
        metaMtime = excluded.metaMtime, parser = excluded.parser, badLines = max(badLines, excluded.badLines),
        unreadable = excluded.unreadable
      WHERE (size, mtime, metaSize, metaMtime, parser, unreadable)
        IS NOT (excluded.size, excluded.mtime, excluded.metaSize, excluded.metaMtime, excluded.parser, excluded.unreadable)
        OR badLines < excluded.badLines`),
    flagFile: db.prepare('INSERT INTO files (path, unreadable) VALUES (:path, 1) ON CONFLICT DO UPDATE SET unreadable = 1 WHERE unreadable = 0'),
    addTranscript: db.prepare(insert('transcripts', 'sessionId', 'agentId')),
    transcript: db.prepare('SELECT * FROM transcripts WHERE sessionId = :sessionId AND agentId = :agentId'),
    saveTranscript: db.prepare(update('transcripts', ...session, 'copiedUntil')),
    reply: db.prepare('SELECT * FROM replies WHERE id = :id'),
    addReply: db.prepare(insert('replies', 'id', 'transcript', 'time', ...reply)),
    saveReply: db.prepare(update('replies', ...reply)),
    call: db.prepare('SELECT * FROM tool_calls WHERE id = :id'),
    addCall: db.prepare(insert('tool_calls', 'id', 'transcript', 'time', 'name')),
    saveCall: db.prepare(update('tool_calls', 'error', 'denial', 'elapsedMs')),
    addCompaction: db.prepare(insert('compactions', 'id', 'transcript', 'time', 'trigger', 'tokensBefore', 'tokensAfter')),
    saveOutcome: db.prepare(`
      INSERT INTO task_outcomes (taskId, time, status) VALUES (:taskId, :time, :status)
      ON CONFLICT DO UPDATE SET time = excluded.time, status = excluded.status WHERE excluded.time > time`),
    periods: db.prepare('SELECT startTime, endTime FROM activity WHERE transcript = :transcript ORDER BY startTime'),
    dropPeriods: db.prepare('DELETE FROM activity WHERE transcript = :transcript'),
    addPeriod: db.prepare(insert('activity', 'transcript', 'startTime', 'endTime')),
  }

  // The first copy decides who owns the reply and when it was written.
  const saveReply = (transcript, next) => {
    const saved = sql.reply.get({ id: next.id })
    if (!saved) {
      sql.addReply.run({ ...next, transcript })
      return false
    }
    const isBetter = next.hasStop - saved.hasStop || next.output - saved.output
    improve(sql.saveReply, saved, {
      ...pick([...TOKENS, 'hasStop'], key => (isBetter > 0 ? (next[key] ?? saved[key]) : saved[key])),
      ...pick(['model', 'speed', ...LABELS], key => saved[key] ?? next[key]),
    })
    return saved.transcript !== transcript
  }

  const saveResult = ({ id, time, error, denial, elapsedMs, agentId, status }) => {
    const saved = sql.call.get({ id })
    if (!saved) return
    const waited = time === null || time < saved.time ? null : time - saved.time
    improve(sql.saveCall, saved, {
      error: saved.error ?? error,
      denial: saved.denial ?? denial,
      elapsedMs: saved.elapsedMs ?? elapsedMs ?? waited,
    })
    // Any tool can return something that looks like an agent status.
    const isAgent = saved.name === 'Agent' || saved.name === 'Task'
    if (isAgent && agentId && status && time !== null) sql.saveOutcome.run({ taskId: agentId, time, status })
  }

  const saveActivity = (transcript, points) => {
    const saved = sql.periods.all({ transcript })
    const merged = mergePeriods([...saved, ...points.map(at => ({ startTime: at, endTime: at }))])
    const isSame = merged.length === saved.length
      && merged.every((p, i) => p.startTime === saved[i].startTime && p.endTime === saved[i].endTime)
    if (isSame) return
    sql.dropPeriods.run({ transcript })
    for (const period of merged) sql.addPeriod.run({ transcript, ...period })
  }

  return {
    isUnchanged({ path, stamp }) {
      const saved = sql.file.get({ path })
      return !!saved && !saved.unreadable && Object.keys(stamp).every(key => stamp[key] === saved[key])
    },

    flagUnreadable({ path }) {
      sql.flagFile.run({ path })
    },

    // Everything one transcript says, saved whole or not at all.
    save({ path, stamp, sessionId, agentId }, facts) {
      transaction(db, 'BEGIN IMMEDIATE', () => {
        sql.addTranscript.run({ sessionId, agentId })
        const saved = sql.transcript.get({ sessionId, agentId })
        const transcript = saved.id
        let { copiedUntil } = saved
        for (const next of facts.replies) {
          const isCopy = saveReply(transcript, next)
          if (isCopy) copiedUntil = Math.max(copiedUntil, next.time)
        }
        for (const call of facts.calls) sql.addCall.run({ ...call, transcript })
        for (const result of facts.results) saveResult(result)
        for (const outcome of facts.outcomes) sql.saveOutcome.run(outcome)
        for (const compaction of facts.compactions) sql.addCompaction.run({ ...compaction, transcript })
        saveActivity(transcript, facts.points.filter(at => at > copiedUntil))
        const { project, costUsd } = facts.session
        improve(sql.saveTranscript, saved, {
          ...pick(session, key => facts.session[key] ?? saved[key]),
          project: saved.project ?? project,
          costUsd: costUsd === null ? saved.costUsd : Math.max(saved.costUsd, costUsd),
          copiedUntil,
        })
        sql.saveFile.run({ path, ...stamp, badLines: facts.badLines, unreadable: Number(facts.metaUnreadable) })
      })
    },

    close() {
      db.close()
    },
  }
}

const isUsable = sample => typeof sample?.name === 'string' && LIMIT_NAME.test(sample.name)
  && Number.isFinite(sample.percentUsed) && sample.percentUsed >= 0 && sample.percentUsed <= 1000

function resetTimeOf(value) {
  const ms = typeof value === 'string' && ISO.test(value) ? Date.parse(value) : NaN
  return ms >= Date.UTC(2020, 0, 1) && ms <= Date.now() + 365 * 86400_000 ? ms : null
}

// Saves each plan limit that changed since its last sample, whichever session saved that one.
export function saveLimits(samples) {
  const usable = samples.filter(isUsable)
  const db = openDatabase()
  try {
    const last = db.prepare('SELECT * FROM limit_samples WHERE name = :name AND time <= :latest ORDER BY time DESC LIMIT 1')
    const add = db.prepare(insert('limit_samples', 'name', 'time', 'percentage', 'resetTime'))
    transaction(db, 'BEGIN IMMEDIATE', () => {
      const now = Date.now()
      const seen = new Set()
      for (const { name, percentUsed: percentage, resetsAt } of usable) {
        if (seen.has(name)) continue
        seen.add(name)
        const resetTime = resetTimeOf(resetsAt)
        const saved = last.get({ name, latest: now + CLOCK_SLACK_MS })
        const isSameReset = saved?.resetTime === resetTime
          || (saved?.resetTime != null && resetTime !== null && Math.abs(resetTime - saved.resetTime) <= SAME_RESET_MS)
        if (saved?.percentage === percentage && isSameReset) continue
        add.run({ name, time: Math.max(now, (saved?.time ?? 0) + 1), percentage, resetTime })
      }
    })
  } finally {
    db.close()
  }
}

const PROMPT = 'input + coalesce(cacheRead, 0) + coalesce(cacheWrite5m, 0) + coalesce(cacheWrite1h, 0)'

// A session's project is its main transcript's: a subagent may have started in another folder.
const WHO = `WITH
  spans AS (
    SELECT transcript, min(startTime) AS firstActivity, max(endTime) AS lastActivity, sum(endTime - startTime) AS activeMs
    FROM activity GROUP BY transcript
  ),
  peaks AS (
    SELECT transcript, max(${PROMPT}) AS peakContext
    FROM replies GROUP BY transcript
  ),
  who AS (
    SELECT t.id AS whoId, t.sessionId, t.agentId, t.agentType, iif(main.id IS NULL, t.project, main.project) AS project
    FROM transcripts t LEFT JOIN transcripts main ON main.sessionId = t.sessionId AND main.agentId = ''
  )`
const HOUR = 'time - time % 3600000 AS hour'
const LONG = `${PROMPT} > ${LONG_PROMPT} AS longPrompt`
const SUMS = `count(*) AS replies, ${TOKENS.map(c => `coalesce(sum(${c}), 0) AS ${c}`)}`
const LABELLED = LABELS.map(kind => `SELECT *, '${kind}' AS kind, ${kind} AS label FROM replies WHERE ${kind} IS NOT NULL`).join(' UNION ALL ')
const DENIALS = Object.entries(DENIED).map(([name, kind]) => `count(*) FILTER (WHERE denial = '${kind}') AS ${name}`)

const READ = {
  usage: `${WHO} SELECT ${HOUR}, sessionId, agentId, agentType, project, model, speed, ${LONG}, ${SUMS}, max(${PROMPT}) AS peakContext
    FROM replies JOIN who ON whoId = transcript
    GROUP BY hour, transcript, model, speed, longPrompt ORDER BY hour, sessionId, agentId, model, speed, longPrompt`,
  // One reply can carry several labels, so totals of different kinds overlap.
  labels: `${WHO} SELECT ${HOUR}, sessionId, agentId, agentType, project, model, speed, ${LONG}, kind, label, ${SUMS}
    FROM (${LABELLED}) JOIN who ON whoId = transcript
    GROUP BY hour, transcript, model, speed, longPrompt, kind, label
    ORDER BY hour, sessionId, agentId, model, speed, longPrompt, kind, label`,
  tools: `${WHO} SELECT ${HOUR}, sessionId, agentId, agentType, project, name AS tool,
      count(*) AS calls, coalesce(sum(error), 0) AS errors, ${DENIALS}, coalesce(sum(elapsedMs), 0) AS elapsedMs
    FROM tool_calls JOIN who ON whoId = transcript
    GROUP BY hour, transcript, name ORDER BY hour, sessionId, agentId, name`,
  // Peak context is the main transcript's: each subagent has a context of its own.
  sessions: `${WHO} SELECT who.sessionId, coalesce(main.customTitle, main.generatedTitle) AS title, min(who.project) AS project,
      main.version, main.costUsd, min(firstActivity) AS firstActivity, max(lastActivity) AS lastActivity, peakContext
    FROM who LEFT JOIN transcripts main ON main.sessionId = who.sessionId AND main.agentId = ''
      LEFT JOIN spans ON spans.transcript = whoId LEFT JOIN peaks ON peaks.transcript = main.id
    GROUP BY who.sessionId ORDER BY who.sessionId`,
  // Duration leaves out idle gaps, like agent time: an agent can be resumed days later.
  subagents: `${WHO} SELECT who.sessionId, who.agentId, who.agentType, who.project, t.description, parent.agentId AS parentAgentId, t.depth,
      firstActivity AS startTime, lastActivity AS endTime, activeMs AS durationMs, peakContext,
      coalesce(task_outcomes.status, 'unknown') AS outcome
    FROM who JOIN transcripts t ON t.id = whoId
      LEFT JOIN tool_calls ON tool_calls.id = t.toolCallId LEFT JOIN transcripts parent ON parent.id = tool_calls.transcript
      LEFT JOIN spans ON spans.transcript = whoId LEFT JOIN peaks ON peaks.transcript = whoId
      LEFT JOIN task_outcomes ON taskId = who.agentId
    WHERE who.agentId <> '' ORDER BY who.sessionId, who.agentId`,
  activity: `${WHO} SELECT sessionId, agentId, agentType, project, startTime, endTime
    FROM activity JOIN who ON whoId = transcript ORDER BY startTime, sessionId, agentId`,
  compactions: `${WHO} SELECT sessionId, agentId, agentType, project, time, trigger, tokensBefore, tokensAfter
    FROM compactions JOIN who ON whoId = transcript ORDER BY time, id`,
  limits: 'SELECT name, time, percentage, resetTime FROM limit_samples ORDER BY time, name',
  unreadable: 'SELECT coalesce(sum(badLines), 0) AS lines, coalesce(sum(unreadable), 0) AS files FROM files',
}

// Everything saved, as arrays of rows. Times are milliseconds since 1970, hours the start of a UTC hour,
// and an empty agentId is the main transcript.
export function readHistory() {
  const db = openDatabase()
  try {
    // One read transaction, so a scan running meanwhile can't change the numbers halfway.
    return transaction(db, 'BEGIN', () => pick(Object.keys(READ), name => db.prepare(READ[name]).all()))
  } finally {
    db.close()
  }
}
