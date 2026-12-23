// Turns the saved history into one HTML page that works offline and can't load or send anything.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { costOf } from './prices.mjs'
import { TOOL_KEYS } from './stats.mjs'

// A browser turns CRLF into LF before it checks a hash, so the hash must be made from LF too.
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8').replace(/\r\n?/g, '\n')
const SCRIPT = `\n${read('stats.mjs')}\n${read('page.js')}`
const STYLE = `\n${read('page.css')}`

const hash = text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`
const POLICY = `default-src 'none'; script-src ${hash(SCRIPT)}; style-src ${hash(STYLE)}; base-uri 'none'; form-action 'none'`

const isWindows = path => /^([a-z]:|\\\\)/i.test(path)
const foldersOf = path => path.split(isWindows(path) ? /[\\/]/ : '/').filter(Boolean)
// Windows programs disagree on the case of the drive letter.
const sameDrive = path => path?.replace(/^[a-z]:/, drive => drive.toUpperCase()) ?? null

// The last folder, with as many parents as it takes to differ from every other project.
function projectNames(paths) {
  const all = paths.map(path => foldersOf(path ?? ''))
  const end = (folders, count) => folders.slice(-count).join('/')
  return all.map((folders, i) => {
    let count = 1
    while (count <= folders.length && all.some((other, j) => j !== i && end(other, count) === end(folders, count))) count++
    return end(folders, count) || (paths[i] ? '/' : 'Unknown folder')
  })
}

// Gives each different value a position, in order of appearance.
function positions() {
  const seen = new Map()
  const of = value => {
    if (!seen.has(value)) seen.set(value, seen.size)
    return seen.get(value)
  }
  return { of, values: () => [...seen.keys()] }
}

function modelName({ model, speed }) {
  const name = model ?? 'unnamed model'
  return !speed || speed === 'standard' ? name : `${name} (${speed} speed)`
}

const LABELS = ['mcpServer', 'skill', 'plugin']
const tokensOf = row => row.input + row.output + row.cacheWrite5m + row.cacheWrite1h

// The subagents of a session are added together and zeros left out, to keep the page small.
function toolRows(rows, sessions, names) {
  const sums = new Map()
  for (const row of rows) {
    const key = JSON.stringify([row.hour, row.sessionId, row.tool])
    if (!sums.has(key)) sums.set(key, { hour: row.hour, session: sessions.of(row.sessionId), tool: names.of(row.tool) })
    const sum = sums.get(key)
    for (const name of TOOL_KEYS) if (row[name]) sum[name] = (sum[name] ?? 0) + row[name]
  }
  return [...sums.values()]
}

// Only what the page shows. No session id, agent id or full path: rows point to each other by position.
function boardData(history, prices, now) {
  const projects = positions()
  const models = positions()
  const sessions = positions()
  const agents = positions()
  const names = positions() // of tools, servers, skills and plugins
  const agentKey = row => `${row.sessionId}/${row.agentId}`
  const subagentOf = row => (row.agentId ? agents.of(agentKey(row)) : null)
  const data = {
    builtAt: now,
    firstActivity: history.activity[0]?.startTime ?? history.usage[0]?.hour ?? null,
    unreadable: { ...history.unreadable[0] },
    sessions: history.sessions.map(row => {
      sessions.of(row.sessionId)
      return {
        title: row.title, project: projects.of(sameDrive(row.project)),
        firstActivity: row.firstActivity, lastActivity: row.lastActivity, ownCost: row.costUsd,
      }
    }),
    subagents: history.subagents.map(row => {
      agents.of(agentKey(row))
      return {
        session: sessions.of(row.sessionId), type: row.agentType, description: row.description,
        start: row.startTime, duration: row.durationMs, outcome: row.outcome,
      }
    }),
    usage: history.usage.map(row => ({
      hour: row.hour, session: sessions.of(row.sessionId), subagent: subagentOf(row),
      model: models.of(modelName(row)),
      tokens: tokensOf(row), cacheRead: row.cacheRead,
      prompt: row.input + row.cacheRead + row.cacheWrite5m + row.cacheWrite1h, peak: row.peakContext,
      cost: costOf(row, prices),
    })),
    labels: history.labels.filter(row => LABELS.includes(row.kind)).map(row => ({
      hour: row.hour, session: sessions.of(row.sessionId), kind: row.kind, label: names.of(row.label),
      tokens: tokensOf(row), cacheRead: row.cacheRead, cost: costOf(row, prices),
    })),
    tools: toolRows(history.tools, sessions, names),
    activity: history.activity.map(row => ({ session: sessions.of(row.sessionId), subagent: subagentOf(row), start: row.startTime, end: row.endTime })),
    compactions: history.compactions.map(row => ({
      session: sessions.of(row.sessionId), time: row.time, trigger: row.trigger, before: row.tokensBefore, after: row.tokensAfter,
    })),
    limits: history.limits.map(({ name, time, percentage, resetTime }) => ({ name, time, percentage, resetTime })),
  }
  return { ...data, projects: projectNames(projects.values()), models: models.values(), names: names.values() }
}

// `history` is what readHistory() returns, `now` the time of the build in milliseconds.
export function boardPage(history, prices, now) {
  // Without any `<`, no text of the history can end the block or open a tag.
  const json = JSON.stringify(boardData(history, prices, now)).replaceAll('<', '\\u003c')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${POLICY}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Consumption board</title>
<style>${STYLE}</style>
</head>
<body>
<script type="application/json" id="data">${json}</script>
<script type="module">${SCRIPT}</script>
</body>
</html>
`
}
