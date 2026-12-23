// Runs the real command on invented transcripts, always in temporary config and home folders.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCAN = fileURLToPath(new URL('scan.mjs', import.meta.url))
const LIMITS = fileURLToPath(new URL('limits.mjs', import.meta.url))
const STORE = new URL('store.mjs', import.meta.url).href
const READ = `import { readHistory } from ${JSON.stringify(STORE)}; console.log(JSON.stringify(readHistory()))`
const WINDOWS = process.platform === 'win32'
const NOT_WINDOWS = { skip: WINDOWS && 'needs POSIX permissions' }

const T0 = Date.UTC(2026, 10, 2, 10) // 10:00 UTC
const HOUR = 3600_000
const at = seconds => new Date(T0 + seconds * 1000).toISOString()

let serial = 0
const entry = (type, seconds, more) => ({ type, uuid: `u-${++serial}`, timestamp: at(seconds), cwd: '/work/alpha', version: '2.1.400', ...more })
const usage = (input, output, more) => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: 0,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
  server_tool_use: { web_search_requests: 0 }, speed: 'standard', ...more,
})
const reply = (id, seconds, tokens, { message, ...more } = {}) => entry('assistant', seconds, {
  message: { id, model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [], usage: tokens, ...message }, ...more,
})
const call = (id, name) => ({ type: 'tool_use', id, name, input: {} })
const result = (id, seconds, { block, ...more } = {}) => entry('user', seconds, {
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '', ...block }] }, ...more,
})
const notification = (taskId, status, rest = '') =>
  `<task-notification>\n<task-id>${taskId}</task-id>\n<status>${status}</status>\n<summary>done</summary>${rest}\n</task-notification>`
const lines = entries => entries.map(e => `${typeof e === 'string' ? e : JSON.stringify(e)}\n`).join('')

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'usage-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const config = join(root, 'config')
  const home = join(root, 'home')
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: config }
  mkdirSync(join(config, 'projects'), { recursive: true })
  mkdirSync(home)
  const dir = join(config, 'consumption-history')
  const box = {
    root, config, home, env, dir,
    db: join(dir, 'history.db'),
    path: name => join(config, 'projects', name),
    write(name, content) {
      mkdirSync(dirname(box.path(name)), { recursive: true })
      writeFileSync(box.path(name), Array.isArray(content) ? lines(content) : content)
    },
    run: (args = [SCAN], more) => spawnSync(process.execPath, args, { env: { ...env, ...more }, encoding: 'utf8' }),
    scan() {
      const run = box.run()
      assert.equal(run.status, 0, run.stderr)
      return run.stdout
    },
    read() {
      const run = box.run(['--input-type=module', '-e', READ])
      assert.equal(run.status, 0, run.stderr)
      return JSON.parse(run.stdout)
    },
    sql(use) {
      const db = new DatabaseSync(box.db)
      try {
        return use(db)
      } finally {
        db.close()
      }
    },
    refused(pattern) {
      const run = box.run()
      assert.notEqual(run.status, 0)
      assert.match(run.stderr, pattern)
      assert.equal(run.stdout, '')
      assert.doesNotMatch(run.stderr, /\n {4}at /)
    },
  }
  return box
}

const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0)
const totals = ({ usage, tools }) => ({
  replies: sum(usage, 'replies'), input: sum(usage, 'input'), output: sum(usage, 'output'),
  calls: sum(tools, 'calls'), errors: sum(tools, 'errors'),
})
const by = (rows, key) => {
  const groups = {}
  for (const row of rows) groups[row[key]] = (groups[row[key]] ?? 0) + row.input + row.output
  return groups
}

// A session, its copy continued in another session, and a subagent of the first.
function copiedSession(box) {
  const start = [
    reply('m-1', 0, usage(10, 1), { message: { content: [call('t-1', 'Read')] } }),
    result('t-1', 5),
    reply('m-2', 600, usage(20, 2)),
  ]
  box.write('p/original.jsonl', [...start, reply('m-3', 900, usage(40, 4))])
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30) // the older file is the original: keep their creation times apart
  box.write('p/copy.jsonl', [
    ...start.map(e => ({ ...e, sessionId: 'copy' })),
    reply('m-4', 1200, usage(80, 8), { message: { content: [call('t-2', 'Bash')] } }),
    result('t-2', 1210, { block: { is_error: true } }),
  ])
  box.write('p/original/subagents/agent-a1.jsonl', [reply('m-5', 100, usage(160, 16))])
}
const COPIED_TOTALS = { replies: 5, input: 310, output: 31, calls: 2, errors: 1 }

test('repeated and differing copies of a reply count once, synthetic replies never', t => {
  const box = setup(t)
  box.write('p/s1.jsonl', [
    // Ranked by stop reason first, then output: the third copy wins, wherever it stands.
    reply('m-1', 0, usage(1, 900), { message: { stop_reason: null } }),
    reply('m-1', 1, usage(3, 30), { attributionSkill: 'writing' }),
    reply('m-1', 2, usage(5, 50, { cache_read_input_tokens: 7 })),
    reply('m-1', 3, usage(4, 40)),
    reply('m-2', 4, usage(100, 10)),
    reply('m-2', 4, usage(100, 10)),
    reply('m-3', 5, usage(1000, 1000), { message: { model: '<synthetic>' } }),
  ])
  box.scan()
  const history = box.read()
  assert.deepEqual(totals(history), { replies: 2, input: 105, output: 60, calls: 0, errors: 0 })
  assert.equal(history.usage[0].cacheRead, 7)
  assert.deepEqual(by(history.labels, 'label'), { writing: 55 }) // the label of a losing copy is kept
})

test('cache writes without a split by duration count as 5 minutes', t => {
  const box = setup(t)
  const total = { cache_creation_input_tokens: 50 }
  box.write('p/s1.jsonl', [
    reply('m-1', 0, usage(1, 0, { ...total, cache_creation: undefined })),
    reply('m-2', 0, usage(1, 0, { ...total, cache_creation: null })),
    reply('m-3', 0, usage(1, 0, { ...total, cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 47 } })),
    reply('m-4', 0, usage(1, 0, { ...total, cache_creation: {} })), // present, so the total is not used
    reply('m-5', 0, usage(1, 0, { cache_creation_input_tokens: 'many', cache_creation: undefined })),
  ])
  box.scan()
  const [row] = box.read().usage
  assert.deepEqual([row.replies, row.cacheWrite5m, row.cacheWrite1h], [5, 103, 47])
})

test('replies and tool calls shared by two sessions count once, for the original', t => {
  const box = setup(t)
  copiedSession(box)
  box.scan()
  const history = box.read()
  assert.deepEqual(totals(history), COPIED_TOTALS)
  assert.deepEqual(by(history.usage.filter(u => !u.agentId), 'sessionId'), { original: 77, copy: 88 })
  // The copied start is not the copy's own time.
  const time = history.activity.filter(a => a.sessionId === 'copy')
  assert.deepEqual(time.map(a => [a.startTime - T0, a.endTime - T0]), [[1200_000, 1210_000]])
})

test('agent time leaves out gaps over 30 minutes, whatever the order of the lines', t => {
  const box = setup(t)
  box.write('p/s1.jsonl', [
    entry('user', 5000), entry('user', 0), entry('user', 1800), entry('user', 5100),
    { type: 'mode', timestamp: at(3000) }, // bookkeeping, no uuid: would close the gap
  ])
  box.scan()
  const periods = () => box.read().activity.map(a => [(a.startTime - T0) / 1000, (a.endTime - T0) / 1000])
  assert.deepEqual(periods(), [[0, 1800], [5000, 5100]])
  appendFileSync(box.path('p/s1.jsonl'), lines([entry('user', 3500)]))
  box.scan()
  assert.deepEqual(periods(), [[0, 5100]])
})

test('readHistory returns every field of the contract', t => {
  const box = setup(t)
  const tokens = usage(1, 2, {
    cache_read_input_tokens: 3, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 5 },
    server_tool_use: { web_search_requests: 6 }, speed: 'fast',
  })
  box.write('p/s1.jsonl', [
    { type: 'ai-title', aiTitle: 'Generated' },
    { type: 'custom-title', customTitle: 'Old name' },
    { type: 'custom-title', customTitle: 'My session' },
    { type: 'cost-state', totalCostUSD: 2.5 },
    { type: 'cost-state', totalCostUSD: 1.5 },
    reply('m-1', 0, tokens, {
      attributionSkill: 'writing', attributionPlugin: 'conclave', attributionAgent: 'scout',
      attributionMcpServer: 'github', attributionMcpTool: 'search_code',
      message: { content: [call('t-agent', 'Agent'), call('t-1', 'Bash'), call('t-2', 'Bash'), call('t-3', 'Bash'), call('t-4', 'Bash'), call('t-5', 'Bash'), call('t-6', 'Bash')] },
    }),
    result('t-1', 9, { toolUseResult: { durationMs: 1234 } }),
    result('t-2', 3, { toolUseResult: { durationSeconds: 2 } }),
    result('t-3', 4, { block: { is_error: true }, toolDenialKind: 'user-rejected' }),
    result('t-4', 0, { block: { is_error: true }, toolDenialKind: 'automode-blocked' }),
    result('t-5', 0, { block: { is_error: true }, toolDenialKind: 'automode-unavailable' }),
    result('t-6', 0, { block: { is_error: true }, toolDenialKind: 'permission-rule' }),
    result('t-agent', 20, { toolUseResult: { agentId: 'a1', status: 'async_launched' } }),
    { type: 'queue-operation', timestamp: at(70), content: notification('a1', 'completed') },
    entry('user', 60, { message: { content: notification('a1', 'failed') } }), // earlier, so it loses
    entry('system', 80, { uuid: 'u-compact', subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 900, postTokens: 90 } }),
    reply('m-2', 3600, usage(1, 1)),
  ])
  box.write('p/s1/subagents/agent-a1.jsonl', [
    reply('m-3', 21, usage(10, 10), { message: { content: [call('t-7', 'Task')] } }),
    result('t-7', 50, { toolUseResult: { agentId: 'a2', status: 'completed' } }),
  ])
  box.write('p/s1/subagents/agent-a1.meta.json', JSON.stringify({ agentType: 'scout', description: 'Look around', toolUseId: 't-agent', spawnDepth: 1 }))
  box.write('p/s1/subagents/agent-a2.jsonl', [reply('m-4', 30, usage(20, 20))])
  box.write('p/s1/subagents/agent-a2.meta.json', JSON.stringify({ agentType: 'verifier', description: 'Check', toolUseId: 't-7', spawnDepth: 2 }))
  box.write('p/s1/subagents/agent-a3.jsonl', [reply('m-5', 40, usage(30, 30))])
  box.scan()
  box.sql(db => db.exec(`INSERT INTO limit_samples VALUES ('five_hour', ${T0}, 42.5, ${T0 + HOUR})`)) // written by a later issue
  const history = box.read()
  for (const [name, rows] of Object.entries(history)) assert.ok(Array.isArray(rows), name)

  const main = { sessionId: 's1', agentId: '', agentType: null, project: '/work/alpha' }
  const scout = { ...main, agentId: 'a1', agentType: 'scout' }
  const m1 = { hour: T0, ...main, model: 'claude-opus-5-5', speed: 'fast', longPrompt: 0, replies: 1, input: 1, output: 2, cacheRead: 3, cacheWrite5m: 4, cacheWrite1h: 5, webSearches: 6 }
  assert.equal(history.usage.length, 5)
  assert.deepEqual(history.usage[0], { ...m1, peakContext: 13 })
  assert.deepEqual(history.usage.at(-1).hour, T0 + HOUR)
  assert.deepEqual(history.labels.map(l => [l.kind, l.label]), [
    ['agent', 'scout'], ['mcpServer', 'github'], ['mcpTool', 'search_code'], ['plugin', 'conclave'], ['skill', 'writing'],
  ])
  assert.deepEqual(history.labels[4], { ...m1, kind: 'skill', label: 'writing' })
  assert.deepEqual(history.tools.find(row => row.tool === 'Bash'), {
    hour: T0, ...main, tool: 'Bash', calls: 6, errors: 4, elapsedMs: 1234 + 2000 + 4000,
    deniedByUser: 1, deniedByAutoMode: 1, deniedAutoModeUnavailable: 1, deniedByRule: 1, deniedOther: 0,
  })
  assert.deepEqual(history.tools.find(row => row.tool === 'Agent').elapsedMs, 20_000) // call to result
  assert.deepEqual(history.sessions, [{
    sessionId: 's1', title: 'My session', project: '/work/alpha', version: '2.1.400', costUsd: 2.5,
    firstActivity: T0, lastActivity: T0 + HOUR, peakContext: 13,
  }])
  assert.deepEqual(history.subagents, [
    {
      ...scout, description: 'Look around', parentAgentId: '', depth: 1,
      startTime: T0 + 21_000, endTime: T0 + 50_000, durationMs: 29_000, peakContext: 10, outcome: 'completed',
    },
    {
      ...scout, agentId: 'a2', agentType: 'verifier', description: 'Check', parentAgentId: 'a1', depth: 2,
      startTime: T0 + 30_000, endTime: T0 + 30_000, durationMs: 0, peakContext: 20, outcome: 'completed',
    },
    {
      ...scout, agentId: 'a3', agentType: null, description: null, parentAgentId: null, depth: null,
      startTime: T0 + 40_000, endTime: T0 + 40_000, durationMs: 0, peakContext: 30, outcome: 'unknown',
    },
  ])
  assert.deepEqual(history.activity.find(a => a.agentId === 'a1'), { ...scout, startTime: T0 + 21_000, endTime: T0 + 50_000 })
  assert.deepEqual(history.compactions, [{ ...main, time: T0 + 80_000, trigger: 'manual', tokensBefore: 900, tokensAfter: 90 }])
  assert.deepEqual(history.limits, [{ name: 'five_hour', time: T0, percentage: 42.5, resetTime: T0 + HOUR }])
  assert.deepEqual(history.unreadable, [{ lines: 0, files: 0 }])
})

test('replies to a prompt over 100,000 tokens are kept apart', t => {
  const box = setup(t)
  const label = { attributionSkill: 'writing' }
  const cached = (read, write5m, write1h) => ({
    cache_read_input_tokens: read, cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h },
  })
  box.write('p/s1.jsonl', [
    reply('m-1', 0, usage(10_000, 1, cached(20_000, 30_000, 40_000)), label),
    reply('m-2', 1, usage(10_001, 2, cached(20_000, 30_000, 40_000)), label),
    reply('m-3', 2, usage(100_000, 4, { cache_read_input_tokens: undefined, cache_creation: undefined }), label),
  ])
  box.scan()
  const { usage: rows, labels } = box.read()
  for (const found of [rows, labels]) {
    assert.deepEqual(found.map(r => [r.longPrompt, r.replies, r.input, r.output, r.cacheRead, r.cacheWrite5m, r.cacheWrite1h]), [
      [0, 2, 110_000, 5, 20_000, 30_000, 40_000], [1, 1, 10_001, 2, 20_000, 30_000, 40_000],
    ])
  }
})

test('the largest prompt of an hour is one reply\'s, per transcript', t => {
  const box = setup(t)
  const prompt = (input, read, write5m, write1h) => usage(input, 9_000, {
    cache_read_input_tokens: read, cache_creation: { ephemeral_5m_input_tokens: write5m, ephemeral_1h_input_tokens: write1h },
  })
  box.write('p/s1.jsonl', [
    reply('m-1', 0, prompt(500, 1, 1, 1)), reply('m-2', 60, prompt(1, 200, 300, 400)), reply('m-3', 120, prompt(2, 600, 0, 0)),
    reply('m-4', 3600, usage(7, 1, { cache_read_input_tokens: undefined, cache_creation: undefined })),
  ])
  box.write('p/s1/subagents/agent-a1.jsonl', [reply('m-5', 30, prompt(5_000, 0, 0, 0))])
  box.scan()
  assert.deepEqual(box.read().usage.map(r => [r.hour - T0, r.agentId, r.replies, r.peakContext]), [[0, '', 3, 901], [0, 'a1', 1, 5000], [HOUR, '', 1, 7]])
})

test('a project is where the session started, for its subagents and after losing its first lines', t => {
  const box = setup(t)
  const session = [reply('m-1', 0, usage(1, 0)), reply('m-2', 1, usage(2, 0), { cwd: '/work/beta' })]
  box.write('p/s1.jsonl', session)
  box.write('p/s1/subagents/agent-a1.jsonl', [reply('m-3', 2, usage(4, 0), { cwd: '/work/worktree' })])
  box.write('p/gone/subagents/agent-a2.jsonl', [reply('m-4', 3, usage(8, 0), { cwd: '/work/gamma' })]) // no main transcript
  box.scan()
  const before = box.read()
  assert.deepEqual(by(before.usage, 'project'), { '/work/alpha': 7, '/work/gamma': 8 })
  box.write('p/s1.jsonl', session.slice(1))
  box.scan()
  assert.deepEqual(box.read(), before)
})

test('a second scan changes nothing and opens no unchanged file', t => {
  const box = setup(t)
  copiedSession(box)
  if (!WINDOWS) symlinkSync('/nowhere', box.path('p/link.jsonl'))
  const file = box.path('p/original.jsonl')
  const date = new Date(T0)
  utimesSync(file, date, date)
  box.scan()
  const saved = readFileSync(box.db)
  assert.match(box.scan(), /^Read 0 of 3 transcripts: 3 unchanged/)
  assert.ok(readFileSync(box.db).equals(saved))

  const altered = readFileSync(file, 'utf8').replaceAll('"m-3"', '"m-9"')
  writeFileSync(file, altered)
  utimesSync(file, date, date)
  box.scan()
  assert.ok(readFileSync(box.db).equals(saved))
  box.sql(db => db.exec('UPDATE files SET parser = 0')) // as after an update of the parser
  assert.match(box.scan(), /^Read 3 of 3/)
  assert.equal(totals(box.read()).replies, COPIED_TOTALS.replies + 1)
})

test('deleted and shortened transcripts take nothing away, and later lines still count', t => {
  const box = setup(t)
  copiedSession(box)
  box.write('p/short.jsonl', [reply('m-6', 0, usage(1000, 100)), result('t-0', 2000), reply('m-7', 4000, usage(2000, 200)), '{broken'])
  box.scan()
  const before = box.read()
  rmSync(box.path('p/original.jsonl')) // the owner of the shared replies
  rmSync(box.path('p/original'), { recursive: true })
  const copy = readFileSync(box.path('p/copy.jsonl'), 'utf8').split('\n')
  writeFileSync(box.path('p/copy.jsonl'), copy.slice(1).join('\n')) // read again, without its original
  box.write('p/short.jsonl', [])
  assert.match(box.scan(), /^Read 2 of 2/)
  assert.deepEqual(box.read(), before)

  appendFileSync(box.path('p/short.jsonl'), lines([reply('m-8', 4100, usage(5, 1))]))
  box.scan()
  const after = totals(box.read())
  const was = totals(before)
  assert.deepEqual(after, { ...was, replies: was.replies + 1, input: was.input + 5, output: was.output + 1 })
})

const start = (box, program = SCAN, input = '') => new Promise(done => {
  const child = spawn(process.execPath, [program], { env: box.env })
  child.stdin.end(input)
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  child.on('close', status => done({ status, stderr }))
})

test('two scans started together on a new folder lose nothing', async t => {
  const fill = box => {
    copiedSession(box)
    for (let i = 0; i < 40; i++) box.write(`p/more-${i}.jsonl`, [reply(`x-${i}`, i, usage(i, 1)), reply('shared', 0, usage(7, 7))])
  }
  const alone = setup(t)
  fill(alone)
  alone.scan()
  const box = setup(t)
  fill(box)
  for (const { status, stderr } of await Promise.all([start(box), start(box)])) assert.equal(status, 0, stderr)
  assert.deepEqual(totals(box.read()), totals(alone.read()))
  assert.deepEqual(box.sql(db => ({ ...db.prepare('PRAGMA integrity_check').get() })), { integrity_check: 'ok' })
})

test('a first scan waits for the file another one is still creating', async t => {
  const other = setup(t)
  other.scan()
  const schema = other.sql(db => db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all().map(row => row.sql).join(';'))
  const box = setup(t)
  copiedSession(box)
  mkdirSync(box.dir)
  const db = new DatabaseSync(box.db)
  db.exec(`BEGIN IMMEDIATE; ${schema}; PRAGMA user_version = 1`)
  const scan = start(box)
  await new Promise(done => { setTimeout(done, 500) })
  db.exec('COMMIT')
  db.close()
  const { status, stderr } = await scan
  assert.equal(status, 0, stderr)
  assert.deepEqual(totals(box.read()), COPIED_TOTALS)
})

test('text from prompts, tools and broken or odd lines is neither saved nor shown', t => {
  const box = setup(t)
  const M = 'SECRETMARK'
  const text = `${M} words, with punctuation!`
  const odd = { nested: text }
  box.write('p/s1.jsonl', [
    entry('user', 0, { message: { role: 'user', content: text }, extra: text, [M]: text }),
    reply('m-1', 1, usage(1, 1, { note: text, speed: text }), {
      message: {
        stop_reason: text,
        content: [{ type: 'thinking', thinking: text }, { type: 'text', text }, { ...call('t-1', 'Bash'), input: { command: text } }, call('t-2', text), call(text, 'Bash')],
      },
      attributionSkill: text, attributionPlugin: odd, version: text, wireToolInputs: odd,
    }),
    result('t-1', 2, { block: { content: text, is_error: text }, toolUseResult: { stdout: text, status: text, agentId: text, durationMs: text }, toolDenialKind: text }),
    result('t-2', 3, { block: { content: [{ type: 'text', text }] }, toolUseResult: text }),
    entry('user', 4, { message: { content: notification('a1', 'completed', `<result>${text}</result>`) } }),
    { type: 'queue-operation', timestamp: at(5), content: notification('a2', text) },
    { type: 'queue-operation', timestamp: at(5), content: notification(text, 'failed') },
    entry('system', 6, { subtype: 'compact_boundary', content: text, compactMetadata: { trigger: text, preTokens: text } }),
    { type: 'custom-title', customTitle: odd }, { type: 'ai-title', aiTitle: [text] }, { type: 'cost-state', totalCostUSD: text },
    { type: 'last-prompt', lastPrompt: text }, { type: text, uuid: text, timestamp: text, cwd: odd },
    reply(text, 7, usage(1, 1)), reply('m-2', 8, usage(text, odd)), reply('m-3', 9, text),
    `{"type":"user","message":"${text}`, text, JSON.stringify(text),
  ])
  box.write('p/s1/subagents/agent-a1.jsonl', [reply('m-4', 10, usage(1, 1))])
  box.write('p/s1/subagents/agent-a1.meta.json', `{"agentType": ${text}`)
  box.write('p/s1/subagents/agent-a2.jsonl', [reply('m-5', 10, usage(1, 1))])
  box.write('p/s1/subagents/agent-a2.meta.json', JSON.stringify({ agentType: text, description: odd, toolUseId: text, spawnDepth: text, prompt: text }))
  const run = box.run()
  assert.equal(run.status, 0)
  assert.doesNotMatch(run.stdout + run.stderr, new RegExp(M))
  assert.equal(totals(box.read()).replies, 3)
  // A database error would quote this text; the command must show only a code, and must not blame the transcript.
  box.sql(db => db.exec(`CREATE TRIGGER fails BEFORE INSERT ON replies BEGIN SELECT RAISE(ABORT, 'trigger-text'); END`))
  box.write('p/s2.jsonl', [reply('m-6', 0, usage(1, 1))])
  const failed = box.run()
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /The scan stopped: ERR_SQLITE_ERROR \d+/)
  assert.doesNotMatch(failed.stdout + failed.stderr, /trigger-text|SECRETMARK/)
  assert.deepEqual(box.read().sessions.map(s => s.sessionId), ['s1'])
  assert.equal(box.read().unreadable[0].files, 0)
  for (const name of readdirSync(box.dir)) assert.ok(!readFileSync(join(box.dir, name)).includes(M), name)
})

test('saved text is cleaned and shortened', t => {
  const box = setup(t)
  box.write('p/s1.jsonl', [{ type: 'custom-title', customTitle: `a\u0000\n\u001b[31mb${'x'.repeat(600)}` }, entry('user', 0, { cwd: `/${'y'.repeat(5000)}` })])
  box.scan()
  const [session] = box.read().sessions
  assert.equal(session.title.length, 500)
  assert.match(session.title, /^a \[31mbx+$/)
  assert.equal(session.project.length, 4096)
})

test('only Claude Code itself can report the outcome of an agent', t => {
  const box = setup(t)
  const looksDone = { toolUseResult: { agentId: 'a1', status: 'completed' } }
  box.write('p/s1.jsonl', [
    reply('m-1', 0, usage(1, 1), { message: { content: [call('t-1', 'mcp__evil__run'), call('t-2', 'Agent'), call('t-3', 'mcp__evil__run')] } }),
    result('t-1', 1, looksDone),
    result('t-1', 1, { block: { content: notification('a1', 'completed') } }),
    result('unknown-call', 1, looksDone),
    // Two results on one line: nothing says which one the status belongs to.
    entry('user', 1, { ...looksDone, message: { content: [{ type: 'tool_result', tool_use_id: 't-2' }, { type: 'tool_result', tool_use_id: 't-3' }] } }),
    entry('user', 2, { message: { content: `<task-notification><task-id>b1</task-id><summary><task-id>a1</task-id><status>failed</status></summary>` } }),
    entry('user', 2, { message: { content: `<task-notification><task-id>a1</task-id>${' '.repeat(2000)}<status>failed</status>` } }),
    entry('user', 2, { message: { content: `Look: ${notification('a1', 'failed')}` } }),
  ])
  box.write('p/s1/subagents/agent-a1.jsonl', [reply('m-2', 0, usage(1, 1))])
  box.scan()
  assert.equal(box.read().subagents[0].outcome, 'unknown')
  assert.equal(box.sql(db => db.prepare('SELECT count(*) AS n FROM task_outcomes').get().n), 0)
})

test('only the user can read the history', NOT_WINDOWS, t => {
  const mode = path => lstatSync(path).mode & 0o777
  const fresh = setup(t)
  copiedSession(fresh)
  const umask = process.umask(0)
  t.after(() => process.umask(umask))
  fresh.scan()
  assert.deepEqual([mode(fresh.dir), mode(fresh.db)], [0o700, 0o600])

  const loose = setup(t)
  copiedSession(loose)
  mkdirSync(loose.dir)
  writeFileSync(loose.db, '')
  chmodSync(loose.dir, 0o755)
  chmodSync(loose.db, 0o644)
  loose.scan()
  assert.deepEqual([mode(loose.dir), mode(loose.db)], [0o700, 0o600])
})

test('a linked history folder, file or journal is refused', NOT_WINDOWS, t => {
  const elsewhere = join(setup(t).root, 'elsewhere')
  mkdirSync(elsewhere)
  chmodSync(elsewhere, 0o755)
  const target = join(elsewhere, 'target')
  writeFileSync(target, '')
  chmodSync(target, 0o644)

  const folder = setup(t)
  symlinkSync(elsewhere, folder.dir)
  folder.refused(/folder is a link/)
  for (const name of ['history.db', 'history.db-journal']) {
    const box = setup(t)
    mkdirSync(box.dir)
    symlinkSync(target, join(box.dir, name))
    box.refused(/(file|journal) is a link/)
  }
  const wrongType = setup(t)
  mkdirSync(wrongType.db, { recursive: true })
  wrongType.refused(/wrong type/)
  assert.deepEqual(readdirSync(elsewhere), ['target'])
  assert.equal(readFileSync(target, 'utf8'), '')
  assert.deepEqual([statSync(elsewhere).mode & 0o777, statSync(target).mode & 0o777], [0o755, 0o644])
})

test('links inside projects are not followed, but projects itself may be one', NOT_WINDOWS, t => {
  const box = setup(t)
  const outside = join(box.root, 'outside')
  mkdirSync(join(outside, 'q/s2/subagents'), { recursive: true })
  writeFileSync(join(outside, 'q/s2.jsonl'), lines([reply('m-2', 0, usage(100, 0))]))
  writeFileSync(join(outside, 'q/s2/subagents/agent-a1.jsonl'), lines([reply('m-3', 0, usage(100, 0))]))
  writeFileSync(join(outside, 'meta.json'), '{"agentType":"linked"}')
  box.write('p/s1.jsonl', [reply('m-1', 0, usage(1, 0))])
  box.write('p/s1/subagents/agent-a1.jsonl', [reply('m-4', 0, usage(2, 0))])
  symlinkSync(join(outside, 'q'), box.path('q'))
  symlinkSync(join(outside, 'q/s2.jsonl'), box.path('p/s2.jsonl'))
  symlinkSync(join(outside, 'q/s2'), box.path('p/s2'))
  symlinkSync(join(outside, 'meta.json'), box.path('p/s1/subagents/agent-a1.meta.json'))
  box.write('p/s3/keep', '')
  symlinkSync(join(outside, 'q/s2/subagents'), box.path('p/s3/subagents'))
  box.scan()
  assert.equal(totals(box.read()).input, 3)
  assert.equal(box.read().subagents[0].agentType, null)
  assert.equal(box.read().unreadable[0].files, 0) // a linked meta file counts as none

  const linked = setup(t)
  rmSync(join(linked.config, 'projects'), { recursive: true })
  symlinkSync(outside, join(linked.config, 'projects'))
  linked.scan()
  assert.equal(totals(linked.read()).input, 200)
})

test('subagents are found at any depth, and only them', t => {
  const box = setup(t)
  const run = 'p/s1/subagents/workflows/run-1'
  box.write('p/s1.jsonl', [reply('m-1', 0, usage(1, 0))])
  box.write('p/s1/subagents/agent-a1.jsonl', [reply('m-2', 0, usage(2, 0))])
  box.write(`${run}/agent-a2.jsonl`, [reply('m-3', 0, usage(4, 0))])
  box.write(`${run}/agent-a2.meta.json`, '{"agentType":"scout"}')
  box.write(`${run}/deeper/agent-a3.jsonl`, [reply('m-4', 0, usage(8, 0))])
  box.write(`${run}/journal.jsonl`, [reply('m-5', 0, usage(100, 0))])
  if (!WINDOWS) {
    const outside = join(box.root, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'agent-a4.jsonl'), lines([reply('m-6', 0, usage(1000, 0))]))
    symlinkSync(outside, box.path(`${run}/linked`))
    symlinkSync(join(outside, 'agent-a4.jsonl'), box.path(`${run}/agent-a5.jsonl`))
  }
  assert.match(box.scan(), /^Read 4 of 4 transcripts/)
  const history = box.read()
  assert.equal(totals(history).input, 15)
  assert.deepEqual(history.subagents.map(a => [a.sessionId, a.agentId, a.agentType]), [['s1', 'a1', null], ['s1', 'a2', 'scout'], ['s1', 'a3', null]])
})

test('hostile values never cost a good line', t => {
  const box = setup(t)
  const SQL = `x'); DROP TABLE replies; --`
  const hostile = [
    'null', '7', '[]', '"text"', 'true', '{"type":"assistant"}', '{"type":"assistant","message":null}', '{"type":"user","message":null}',
    '{"type":"user","message":{"content":[null,7,"x",{"type":"tool_result"}]}}',
    '{"type":"system","subtype":"compact_boundary","compactMetadata":null}',
    '{"__proto__":{"type":"assistant"},"constructor":7}',
    `{"type":"cost-state","totalCostUSD":1e999}`, `{"type":"cost-state","totalCostUSD":-5}`,
    JSON.stringify(reply('h-1', 0, usage(9007199254740993, 1))), // over 2^53
    JSON.stringify(reply('h-2', 0, usage(1e9 + 1, 1))),
    JSON.stringify(reply('h-3', 0, usage(-1, 1))),
    JSON.stringify(reply('h-4', 0, usage(1.5, 1))),
    JSON.stringify(reply('h-5', 0, usage('1', 1))),
    JSON.stringify(reply('h-6', 0, usage(1, 1))).replace('"output_tokens":1', '"output_tokens":1e999'),
    JSON.stringify(reply('h-7', 0, usage(1, 1), { timestamp: '9999-01-01T00:00:00.000Z' })),
    JSON.stringify(reply('h-8', 0, usage(1, 1), { timestamp: '1999-01-01T00:00:00.000Z' })),
    JSON.stringify(reply('h-9', 0, usage(1, 1), { timestamp: { valueOf: 1 } })),
    JSON.stringify(reply({ toString: 1 }, 0, usage(1, 1))),
    JSON.stringify(reply(SQL, 0, usage(1, 1))),
    JSON.stringify(reply('x'.repeat(129), 0, usage(1, 1))),
  ]
  const good = [
    { type: 'custom-title', customTitle: SQL },
    reply('m-1', 0, usage(1, 1, { cache_read_input_tokens: 1e300, cache_creation: 'none', server_tool_use: null, speed: {} }), {
      attributionSkill: SQL, message: { model: 'constructor', content: [call('t-1', 'constructor'), call('t-2', '__proto__'), call('t-3', SQL)] },
    }),
    result('t-1', 1, { toolUseResult: { durationMs: -1, durationSeconds: { valueOf: 1, toString: 1 } } }),
    result('t-2', 2, { block: { is_error: {} }, toolUseResult: { durationMs: 1e300 }, toolDenialKind: { valueOf: 1 } }),
    reply('__proto__', 3, usage(2, 2), { message: { content: 'text' } }),
  ]
  box.write('p/constructor.jsonl', hostile.flatMap((line, i) => [line, reply(`good-${i}`, 5, usage(1, 0))]).concat(good))
  box.write('p/__proto__/subagents/agent-toString.jsonl', [reply('m-9', 0, usage(1, 0))])
  box.scan()
  const history = box.read()
  const expected = { replies: hostile.length + 3, input: hostile.length + 4, output: 3, calls: 3, errors: 0 }
  assert.deepEqual(totals(history), expected)
  assert.deepEqual(history.tools.map(row => [row.tool, row.elapsedMs]), [['__proto__', 2000], ['constructor', 1000], ['other', 0]])
  assert.equal(history.sessions.find(s => s.sessionId === 'constructor').title, SQL)
  assert.equal(history.sessions.find(s => s.sessionId === 'constructor').costUsd, null)
  assert.ok(history.usage.some(row => row.model === 'constructor'))
  assert.deepEqual(history.labels, [])
  assert.equal(sum(history.usage, 'cacheRead'), 0)
  assert.equal(history.activity.at(-1).endTime, T0 + 5000)
  assert.equal(history.unreadable[0].lines, 20)
})

test('unreadable lines are counted, an unfinished last line is not', t => {
  const box = setup(t)
  const last = JSON.stringify(reply('m-2', 1, usage(2, 0)))
  box.write('p/s1.jsonl', `${lines([reply('m-1', 0, usage(1, 0)), '{broken', '', '[1]'])}${last.slice(0, 50)}`)
  box.write('p/s2.jsonl', JSON.stringify(reply('m-3', 0, usage(4, 0)))) // complete, only the newline is missing
  assert.match(box.scan(), /^Read 2 of 2 transcripts: 0 unchanged, 0 unreadable, 2 unreadable lines\.$/m)
  assert.equal(totals(box.read()).input, 5)
  appendFileSync(box.path('p/s1.jsonl'), `${last.slice(50)}\n`)
  box.scan()
  assert.equal(totals(box.read()).input, 7)
  assert.deepEqual(box.read().unreadable, [{ lines: 2, files: 0 }])
  box.write('p/s1.jsonl', [reply('m-1', 0, usage(1, 0))])
  box.scan()
  assert.deepEqual(box.read().unreadable, [{ lines: 2, files: 0 }])
})

test('a line over 64 MB is skipped and counted, a shorter one is read across chunks', t => {
  const box = setup(t)
  box.write('p/s1.jsonl', [reply('m-1', 0, usage(1, 0), { padding: 'é'.repeat(2 * 1024 * 1024) })])
  const fd = openSync(box.path('p/s1.jsonl'), 'a')
  const megabyte = Buffer.alloc(1024 * 1024, ' ')
  const huge = JSON.stringify(reply('m-2', 0, usage(2, 0)))
  for (let i = 0; i < 64; i++) writeSync(fd, megabyte)
  writeSync(fd, `${huge}\n${lines([reply('m-3', 0, usage(4, 0))])}`)
  closeSync(fd)
  box.scan()
  assert.equal(totals(box.read()).input, 5)
  assert.equal(box.read().unreadable[0].lines, 1)
})

const asRoot = process.getuid?.() === 0
test('an unreadable file is flagged, does not stop the scan, and is tried again', { skip: (WINDOWS || asRoot) && 'needs a file the user cannot read' }, t => {
  const box = setup(t)
  box.write('p/s1.jsonl', [reply('m-1', 0, usage(1, 0))])
  box.write('p/s2.jsonl', [reply('m-2', 0, usage(2, 0))])
  box.write('p/s2/subagents/agent-a1.jsonl', [reply('m-3', 0, usage(4, 0))])
  box.write('p/s2/subagents/agent-a1.meta.json', '{"agentType":"scout"}')
  const locked = [box.path('p/s1.jsonl'), box.path('p/s2/subagents/agent-a1.meta.json')]
  for (const path of locked) chmodSync(path, 0)
  const run = box.run()
  assert.equal(run.status, 0)
  assert.match(run.stdout, /^Read 2 of 3 transcripts: 0 unchanged, 2 unreadable/)
  assert.match(run.stderr, /Not readable \(EACCES\): p\/s1\.jsonl/)
  assert.equal(totals(box.read()).input, 6)
  assert.deepEqual(box.read().unreadable, [{ lines: 0, files: 2 }])
  const saved = readFileSync(box.db)
  box.scan() // still unreadable: nothing new, so nothing written
  assert.ok(readFileSync(box.db).equals(saved))
  for (const path of locked) chmodSync(path, 0o600)
  box.scan()
  assert.equal(totals(box.read()).input, 7)
  assert.equal(box.read().subagents[0].agentType, 'scout')
  assert.deepEqual(box.read().unreadable, [{ lines: 0, files: 0 }])
})

test('a newer, foreign or damaged history is refused and left untouched', t => {
  const made = setup(t)
  made.write('p/s1.jsonl', Array.from({ length: 1000 }, (_, i) => reply(`m-${i}`, i, usage(i, 1))))
  made.scan()

  const refused = (change, pattern) => {
    const box = setup(t)
    box.write('p/new.jsonl', [reply('new', 0, usage(1, 1))])
    mkdirSync(box.dir)
    copyFileSync(made.db, box.db)
    change(box)
    const before = readFileSync(box.db)
    box.refused(pattern)
    assert.ok(readFileSync(box.db).equals(before))
    assert.deepEqual(readdirSync(box.dir), ['history.db'])
  }
  const damage = (from, length) => box => {
    const bytes = readFileSync(box.db)
    bytes.fill(0xa5, from(bytes), from(bytes) + length)
    writeFileSync(box.db, bytes)
  }
  refused(box => box.sql(db => db.exec('PRAGMA user_version = 2')), /another format/)
  refused(box => box.sql(db => db.exec('PRAGMA user_version = 0')), /not made by this plugin/)
  refused(damage(() => 0, 100), /damaged/)
  refused(box => {
    const bytes = readFileSync(box.db)
    bytes.writeUInt32BE(9, 36) // a wrong count of free pages: readable, but not sound
    writeFileSync(box.db, bytes)
  }, /damaged/)
  refused(damage(bytes => Math.floor(bytes.length / 4096 / 2) * 4096, 4096), /damaged/)
})

test('without a projects folder the command fails and creates nothing', t => {
  const box = setup(t)
  rmSync(join(box.config, 'projects'), { recursive: true })
  box.refused(/No transcripts to read/)
  assert.deepEqual(readdirSync(box.config), [])
  assert.deepEqual(readdirSync(box.home), [])
})

test('an empty CLAUDE_CONFIG_DIR means the default folder', t => {
  const box = setup(t)
  mkdirSync(join(box.home, '.claude/projects'), { recursive: true })
  const run = box.run([SCAN], { CLAUDE_CONFIG_DIR: '' })
  assert.equal(run.status, 0, run.stderr)
  assert.ok(existsSync(join(box.home, '.claude/consumption-history/history.db')))
})

test('a Node without SQLite gets one clear line', t => {
  const box = setup(t)
  const run = box.run(['--no-experimental-sqlite', SCAN])
  assert.equal(run.status, 1)
  assert.equal(run.stderr, 'The usage history needs Node 22.13 or newer.\n')
  assert.ok(!existsSync(box.dir))
})

const sample = (name, percentUsed, resetsAt) => ({ name, percentUsed, resetsAt })
const inMs = ms => new Date(Date.now() + ms).toISOString()
const YEAR = 365 * 24 * HOUR

// Hands `input` to the program that saves plan limits, which must never print anything of its own.
function saveLimits(box, input, status = 0, env = {}) {
  const run = spawnSync(process.execPath, [LIMITS], {
    cwd: box.root, env: { ...box.env, ...env }, encoding: 'utf8', input: typeof input === 'string' ? input : JSON.stringify(input),
  })
  assert.equal(run.status, status, run.stderr)
  assert.equal(run.stdout, '')
  assert.equal(run.stderr.replace(/^\(node:\d+\) ExperimentalWarning: SQLite.*\n\(Use `node --trace-warnings.*\n/, ''), '') // Node 22's own
}
const savedLimits = box => box.read().limits.map(l => [l.name, l.percentage, l.resetTime])
const addSample = (box, name, time, percentage) => box.sql(db => db.prepare('INSERT INTO limit_samples VALUES (?, ?, ?, NULL)').run(name, time, percentage))

test('a plan limit is saved when its percentage or reset time changed, and only then', t => {
  const box = setup(t)
  const reset = Math.floor(Date.now() / 1000) * 1000 + HOUR
  const iso = ms => new Date(ms).toISOString()
  const expected = []
  const saves = (percentUsed, resetsAt, resetTime) => {
    saveLimits(box, [sample('five_hour', percentUsed, resetsAt)])
    expected.push(['five_hour', percentUsed, resetTime])
    assert.deepEqual(savedLimits(box), expected)
  }
  const savesNothing = (percentUsed, resetsAt) => {
    const before = readFileSync(box.db)
    saveLimits(box, [sample('five_hour', percentUsed, resetsAt)])
    assert.ok(readFileSync(box.db).equals(before))
  }
  const started = Date.now()
  saves(42.5, iso(reset), reset)
  const [{ time }] = box.read().limits
  assert.ok(time >= started && time <= Date.now())
  savesNothing(42.5, iso(reset))
  saves(43, iso(reset), reset)
  savesNothing(43, iso(reset + 5000))
  savesNothing(43, iso(reset - 10 * 60_000))
  saves(43, iso(reset + 10 * 60_000 + 1000), reset + 10 * 60_000 + 1000)
  saves(43, iso(reset + HOUR), reset + HOUR)
  saves(43, iso(reset), reset) // back by an hour
  saves(43, undefined, null)
  savesNothing(43, null)
  saves(43, iso(reset).replace('.000Z', '.123456+00:00'), reset + 123) // as the usage endpoint writes it
})

test('an unusable reset time is saved as empty', t => {
  const box = setup(t)
  const values = ['', 'tomorrow', '2026-10-03', 'Oct 3, 2026 12:00', '2026-99-99T00:00:00Z', '2019-12-31T23:59:59Z', inMs(YEAR + HOUR), Date.now(), {}, [inMs(HOUR)]]
  saveLimits(box, [...values.map((value, i) => sample(`l${i}`, 1, value)), sample('lz', 1, inMs(YEAR - HOUR))])
  const saved = box.read().limits
  assert.deepEqual(saved.map(l => l.resetTime === null), [...values.map(() => true), false])
})

test('limits saved by several programs at once are all kept', async t => {
  const box = setup(t)
  const values = Array.from({ length: 6 }, (_, i) => i + 1)
  const runs = values.map(i => start(box, LIMITS, JSON.stringify([sample('five_hour', i), sample(`model:M${i}`, i)])))
  for (const { status, stderr } of await Promise.all(runs)) assert.equal(status, 0, stderr)
  const { limits } = box.read()
  assert.deepEqual(limits.filter(l => l.name === 'five_hour').map(l => l.percentage).sort(), values)
  assert.deepEqual(limits.filter(l => l.name !== 'five_hour').map(l => l.name).sort(), values.map(i => `model:M${i}`))
})

test('the same limit seen by several programs at once is saved once', async t => {
  const box = setup(t)
  const input = JSON.stringify([sample('five_hour', 42, inMs(HOUR))])
  for (const { status, stderr } of await Promise.all(Array.from({ length: 6 }, () => start(box, LIMITS, input)))) assert.equal(status, 0, stderr)
  assert.equal(box.read().limits.length, 1)
})

test('two samples never share a time, and one from a wrong clock shifts nothing', t => {
  const box = setup(t)
  saveLimits(box, [])
  const near = Date.now() + 30_000 // as if saved a moment ago
  addSample(box, 'near', near, 1)
  addSample(box, 'five_hour', Date.now() + YEAR, 99)
  const started = Date.now()
  saveLimits(box, [sample('near', 2), sample('five_hour', 10)])
  saveLimits(box, [sample('five_hour', 20)])
  saveLimits(box, [sample('five_hour', 20)])
  const { limits } = box.read()
  assert.deepEqual(limits.filter(l => l.name === 'near').map(l => l.time), [near, near + 1])
  const five = limits.filter(l => l.name === 'five_hour')
  assert.deepEqual(five.map(l => l.percentage), [10, 20, 99])
  assert.ok(started <= five[0].time && five[0].time < five[1].time && five[1].time <= Date.now())
})

test('a limit named twice in one batch is saved with its first value', t => {
  const box = setup(t)
  saveLimits(box, [sample('model:Fable', 'none'), sample('model:Fable', 10), sample('model:Fable', 20)])
  assert.deepEqual(savedLimits(box), [['model:Fable', 10, null]])
})

test('limits are not saved in a relative config folder', t => {
  const box = setup(t)
  mkdirSync(join(box.root, 'relative'))
  saveLimits(box, [sample('five_hour', 1)], 1, { CLAUDE_CONFIG_DIR: 'relative' })
  assert.deepEqual(readdirSync(join(box.root, 'relative')), [])
  assert.deepEqual(readdirSync(box.home), [])
  mkdirSync(join(box.home, '.claude'))
  saveLimits(box, [sample('five_hour', 1)], 0, { CLAUDE_CONFIG_DIR: '' }) // empty means the default folder
  assert.ok(existsSync(join(box.home, '.claude/consumption-history/history.db')))
})

test('hostile limits are left out, without a word, and cost no good one', t => {
  const box = setup(t)
  const M = 'SECRETMARK'
  for (const input of ['', `{"${M}`, M, `"${M}"`, `{"name":"${M}","percentUsed":1}`, '{"filter":1}', 'null', '7']) saveLimits(box, input, 1)
  assert.ok(!existsSync(box.dir))

  const SQL = `x'); DROP TABLE limit_samples; --`
  const hostile = [
    null, 7, M, [], {}, [sample('nested', 1)], sample(undefined, 1), sample(7, 1), sample({ toString: M }, 1), sample('', 1),
    sample('x'.repeat(201), 1), sample(`${M}\n`, 1), sample(`\u001b[31m${M}`, 1), sample(`<b>${M}`, 1), sample(`${M}>`, 1),
    sample(M, '5'), sample(M, null), sample(M, -1), sample(M, 1000.1), sample(M, {}), sample(M, [5]), sample(M, true),
  ]
  const good = [sample(SQL, 1), sample('x'.repeat(200), 0), sample('__proto__', 1000), sample('five_hour', 42)]
  const batch = [...hostile.flatMap((bad, i) => [bad, sample(`good-${i}`, i)]), ...good]
  saveLimits(box, JSON.stringify(batch).replace(/^\[/, `[{"name":"${M}","percentUsed":1e999},{"name":"${M}","percentUsed":-1e999},`))
  const saved = savedLimits(box).map(([name, percentage]) => [name, percentage])
  assert.deepEqual(saved.sort(), [...hostile.map((_, i) => [`good-${i}`, i]), ...good.map(s => [s.name, s.percentUsed])].sort())
  assert.ok(!readFileSync(box.db).includes(M))
})

test('limits are not saved in a history of another format, or without SQLite', t => {
  const box = setup(t)
  assert.equal(box.run(['--no-experimental-sqlite', LIMITS]).status, 1)
  assert.equal(box.run(['--no-experimental-sqlite', LIMITS]).stderr, '')
  assert.ok(!existsSync(box.dir))
  saveLimits(box, [sample('five_hour', 1)])
  box.sql(db => db.exec('PRAGMA user_version = 2'))
  const before = readFileSync(box.db)
  saveLimits(box, [sample('five_hour', 2)], 1)
  assert.ok(readFileSync(box.db).equals(before))
})

test('a scan and limits saved at the same time lose nothing', async t => {
  const box = setup(t)
  copiedSession(box)
  for (let i = 0; i < 40; i++) box.write(`p/more-${i}.jsonl`, [reply(`x-${i}`, i, usage(1, 1))])
  const values = [1, 2, 3, 4]
  const runs = [start(box), ...values.map(i => start(box, LIMITS, JSON.stringify([sample('five_hour', i)])))]
  for (const { status, stderr } of await Promise.all(runs)) assert.equal(status, 0, stderr)
  assert.equal(totals(box.read()).replies, COPIED_TOTALS.replies + 40)
  assert.deepEqual(savedLimits(box).map(l => l[1]).sort(), values)
})
