// Builds pages from invented history only, and reads them back the way a browser would.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openCommands } from './open.mjs'
import { boardPage } from './page.mjs'
import { costOf, PRICES } from './prices.mjs'
import {
  agentPart, agentTypes, barsOf, changeText, compactionsIn, contextsOf, costText, countText, dayStart, daysOf, denialsOf, factsOf, heatmapOf, hitRateOf,
  isWeekly, labelSums, limitIn, limitRange, limitsOf, modelsOf, ownCostOf, peakOf, percentText, periodOf, pointsText, projectTotals, serverSums, sessionPart, shortTimeText, ticksOf,
  timeText, toolSums, totalsOf,
} from './stats.mjs'

const HOUR = 3600_000
const MINUTE = 60_000
const HERE = fileURLToPath(new URL('.', import.meta.url))
const HOSTILE = '</script><img src=x onerror=alert(1)><!-- "double" \'single\' \u2028 \u202egnp.exe & &lt;'

const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearches: 0 }
const row = more => {
  const all = { model: 'claude-opus-5-5', speed: 'standard', longPrompt: 0, ...tokens, ...more }
  return { peakContext: all.input + all.cacheRead + all.cacheWrite5m + all.cacheWrite1h, ...all }
}

// Rows as readHistory() returns them. Each session: { id, project, title, costUsd, spans, usage, compactions, tools, labels, agents }.
// Each tool row: [time, tool, counts]. Each label row: [time, kind, label, usage].
// Each limit sample: [name, time, percentage, resetTime].
function historyOf(sessions, unreadable = { lines: 0, files: 0 }, limits = []) {
  const history = { usage: [], sessions: [], subagents: [], activity: [], labels: [], tools: [], compactions: [], limits: [], unreadable: [unreadable] }
  const activity = (who, spans) => history.activity.push(...spans.map(([startTime, endTime]) => ({ ...who, startTime, endTime })))
  const usage = (who, rows) => history.usage.push(...rows.map(([time, more]) => ({ hour: time - time % HOUR, ...who, ...row(more) })))
  const compactions = (who, rows) => history.compactions.push(...rows.map(([time, tokensBefore = 900, tokensAfter = 90, trigger = 'auto']) => ({ ...who, time, trigger, tokensBefore, tokensAfter })))
  const tools = (who, rows) => history.tools.push(...rows.map(([time, tool, more]) => ({
    hour: time - time % HOUR, ...who, tool, calls: 1, errors: 0, elapsedMs: 0,
    deniedByUser: 0, deniedByAutoMode: 0, deniedAutoModeUnavailable: 0, deniedByRule: 0, deniedOther: 0, ...more,
  })))
  const labels = (who, rows) => history.labels.push(...rows.map(([time, kind, label, more]) => ({ hour: time - time % HOUR, ...who, ...row(more), kind, label })))
  history.limits = limits.map(([name, time, percentage, resetTime = null]) => ({ name, time, percentage, resetTime })).sort((a, b) => a.time - b.time)
  for (const { id, project = '/work/alpha', title = null, costUsd = null, spans = [], usage: rows = [], compactions: compacted = [], tools: called = [], labels: labelled = [], agents = [] } of sessions) {
    const main = { sessionId: id, agentId: '', agentType: null, project }
    const times = [spans, ...agents.map(agent => agent.spans ?? [])].flat(2)
    history.sessions.push({
      sessionId: id, title, project, version: null, costUsd, peakContext: null,
      firstActivity: times.length ? Math.min(...times) : null, lastActivity: times.length ? Math.max(...times) : null,
    })
    activity(main, spans)
    usage(main, rows)
    compactions(main, compacted)
    tools(main, called)
    labels(main, labelled)
    for (const {
      id: agentId, type: agentType = 'scout', description = null, outcome = 'completed',
      spans: own = [], usage: ownRows = [], compactions: ownCompacted = [], tools: ownCalled = [], labels: ownLabelled = [],
    } of agents) {
      const who = { ...main, agentId, agentType }
      history.subagents.push({ ...who, description, startTime: own[0]?.[0] ?? null, durationMs: own.length ? own.reduce((sum, [a, b]) => sum + b - a, 0) : null, outcome })
      activity(who, own)
      usage(who, ownRows)
      compactions(who, ownCompacted)
      tools(who, ownCalled)
      labels(who, ownLabelled)
    }
  }
  history.activity.sort((a, b) => a.startTime - b.startTime)
  for (const rows of [history.usage, history.tools, history.labels]) rows.sort((a, b) => a.hour - b.hour)
  history.compactions.sort((a, b) => a.time - b.time)
  return history
}

const JSON_BLOCK = /<script type="application\/json" id="data">([^<]*)<\/script>/
const dataOf = page => JSON.parse(JSON_BLOCK.exec(page)[1])
const outside = page => page.replace(JSON_BLOCK, '')
const NOW = Date.UTC(2026, 10, 20, 12)
const build = (sessions, now = NOW, unreadable, limits) => boardPage(historyOf(sessions, unreadable, limits), PRICES, now)
const boardData = (...args) => dataOf(build(...args))
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`)

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), 'usage-board-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('each kind of token, web searches and multipliers have their price', () => {
  const million = 1e6
  const cost = more => costOf(row(more), PRICES)
  near(cost({ input: million }), 4)
  near(cost({ output: million }), 20)
  near(cost({ cacheRead: million }), 0.2)
  near(cost({ cacheWrite5m: million }), 5)
  near(cost({ cacheWrite1h: million }), 8)
  near(cost({ webSearches: 3 }), 0.03)
  const all = { input: million, output: million, cacheRead: million, cacheWrite5m: million, cacheWrite1h: million }
  near(cost(all), 37.2)
  near(cost({ ...all, speed: 'fast', webSearches: 1 }), 74.41)
  near(cost({ ...all, longPrompt: 1 }), 37.2) // this model has no long-prompt rate
  const haiku = { ...all, model: 'claude-haiku-5-5' }
  near(cost(haiku), 0.935)
  near(cost({ ...haiku, longPrompt: 1, webSearches: 1 }), 4.685)
  near(cost({ model: 'claude-haiku-4-5-20251001', input: million }), 1)
  for (const speed of [null, '', 'standard']) near(cost({ input: million, speed }), 4)
})

test('the price table is the published one', () => {
  const table = `
    fable-5-2 mythos-5-2: 8 40 0.20 fast 2
    fable-5-1 mythos-5-1: 10 50 0.25
    fable-5 mythos-5: 10 50 1
    opus-5-6 opus-5-5: 4 20 0.20 fast 2
    opus-5: 5 25 0.50 fast 2
    opus-4-8 opus-4-7 opus-4-6 opus-4-5: 5 25 0.50
    opus-4-1 opus-4: 15 75 1.50
    sonnet-5-6 sonnet-5-5: 2 10 0.10
    sonnet-5: 2 10 0.20
    sonnet-4-6 sonnet-4-5 sonnet-4: 3 15 0.30
    haiku-5-5: 0.10 0.50 0.01 longPrompt 5
    haiku-4-5: 1 5 0.10`
  const expected = table.trim().split('\n').flatMap(line => {
    const [names, values] = line.trim().split(': ')
    const [input, output, cacheRead, kind, times] = values.split(' ')
    return names.split(' ').map(name => [`claude-${name}`, { input: +input, output: +output, cacheRead: +cacheRead, ...(kind && { [kind]: +times }) }])
  })
  assert.deepEqual(PRICES, Object.fromEntries(expected))
})

test('a model has the same price under its Amazon Bedrock and Google Cloud names', () => {
  const names = {
    'claude-opus-4-6': ['us.anthropic.claude-opus-4-6-v1', 'us-gov.anthropic.claude-opus-4-6-v1', 'claude-opus-4-6[1m]', 'global.anthropic.claude-opus-4-6-v1[1m]'],
    'claude-sonnet-4-5': ['eu.anthropic.claude-sonnet-4-5-20250929-v1:0', 'claude-sonnet-4-5@20250929'],
    'claude-haiku-5-5': ['anthropic.claude-haiku-5-5'],
    'claude-opus-4': ['claude-opus-4-20250514', 'claude-opus-4@20250514'],
    'claude-opus-5-6': ['arn:aws:bedrock:us-west-2:123456789012:inference-profile/global.anthropic.claude-opus-5-6'],
  }
  for (const [id, others] of Object.entries(names)) {
    for (const model of others) assert.equal(costOf(row({ model, input: 1e6 }), PRICES), PRICES[id].input, model)
  }
})

test('a cost that can\'t be known is null, never 0', () => {
  for (const model of ['claude-nova-1', 'constructor', '__proto__', 'toString', 'claude-opus-5-5-2025', 'x-claude-opus-5-5', 'us.other.claude-opus-5-5', 'claude-opus-5-5-v1x', 'arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc', '', null]) {
    assert.equal(costOf(row({ model, input: 5 }), PRICES), null, model)
  }
  assert.equal(costOf(row({ model: 'claude-opus-4-8', speed: 'fast', input: 5 }), PRICES), null)
  assert.equal(costOf(row({ speed: 'other', input: 5 }), PRICES), null)
  assert.equal(costOf(row({}), PRICES), 0)
})

test('the same history and clock give the same page, also once the transcripts are gone', t => {
  const root = folder(t)
  const config = join(root, 'config')
  const env = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config }
  const run = (...args) => {
    const done = spawnSync(process.execPath, args, { env, encoding: 'utf8' })
    assert.equal(done.status, 0, done.stderr)
    return done.stdout
  }
  const transcript = (name, id, model) => {
    const file = join(config, 'projects', name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, [0, 600, 1200].map(seconds => `${JSON.stringify({
      type: 'assistant', uuid: `${id}-${seconds}`, timestamp: new Date(Date.UTC(2026, 10, 2, 10) + seconds * 1000).toISOString(), cwd: '/work/alpha',
      message: {
        id: `${id}-${seconds}`, model, stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 20 },
        content: [{ type: 'tool_use', id: `${id}-call-${seconds}`, name: 'mcp__plugin_x_y__find', input: {} }],
      },
      attributionMcpServer: 'plugin:x:y', attributionSkill: 'x:look', attributionPlugin: 'x', attributionMcpTool: 'find',
    })}\n${JSON.stringify({
      type: 'user', uuid: `${id}-result-${seconds}`, timestamp: new Date(Date.UTC(2026, 10, 2, 10) + seconds * 1000 + 5000).toISOString(), cwd: '/work/alpha',
      toolDenialKind: 'user-rejected', message: { content: [{ type: 'tool_result', tool_use_id: `${id}-call-${seconds}`, is_error: true, content: 'no' }] },
    })}\n`).join('') + `${JSON.stringify({
      type: 'system', uuid: `${id}-compact`, timestamp: new Date(Date.UTC(2026, 10, 2, 10, 5)).toISOString(), cwd: '/work/alpha',
      subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 900, postTokens: 90 },
    })}\n{broken\n`)
  }
  transcript('p/s1.jsonl', 'm1', 'claude-opus-5-5')
  transcript('p/s1/subagents/agent-a1.jsonl', 'm2', 'claude-nova-1')
  const program = `
    import { readHistory } from ${JSON.stringify(new URL('../history/store.mjs', import.meta.url).href)}
    import { boardPage } from ${JSON.stringify(new URL('page.mjs', import.meta.url).href)}
    import { PRICES } from ${JSON.stringify(new URL('prices.mjs', import.meta.url).href)}
    process.stdout.write(boardPage(readHistory(), PRICES, ${NOW}))`
  const scanAndBuild = () => {
    run(join(HERE, '../history/scan.mjs'))
    return run('--input-type=module', '-e', program)
  }
  run('--input-type=module', '-e', `
    import { saveLimits } from ${JSON.stringify(new URL('../history/store.mjs', import.meta.url).href)}
    saveLimits([{ name: 'five_hour', percentUsed: 42.5, resetsAt: '2026-11-02T15:00:00Z' }])`)
  const page = scanAndBuild()
  assert.deepEqual(dataOf(page).compactions.map(c => [c.session, c.trigger, c.before, c.after]), [[0, 'manual', 900, 90], [0, 'manual', 900, 90]])
  assert.deepEqual(dataOf(page).limits.map(({ name, percentage, resetTime }) => [name, percentage, resetTime]), [['five_hour', 42.5, Date.UTC(2026, 10, 2, 15)]])
  const all = periodOf(dataOf(page), null)
  assert.equal(totalsOf(dataOf(page), null, all).tokens, 180)
  // The main session and its subagent share one row per hour, without its zeros.
  const { hour, session, tool, ...counts } = dataOf(page).tools[0]
  assert.deepEqual([dataOf(page).tools.length, counts], [1, { calls: 6, errors: 6, elapsedMs: 30_000, deniedByUser: 6 }])
  assert.deepEqual(serverSums(dataOf(page), null, all).map(sum => [sum.name, sum.calls, sum.tokens, costText(sum)]), [['plugin:x:y', 6, 180, '<$0.01 + unknown']])
  assert.deepEqual(['skill', 'plugin'].map(kind => labelSums(dataOf(page), null, all, kind).map(sum => [sum.name, sum.tokens])), [[['x:look', 180]], [['x', 180]]])
  assert.deepEqual([...new Set(dataOf(page).labels.map(label => label.kind))].sort(), ['mcpServer', 'plugin', 'skill'])
  assert.equal(scanAndBuild(), page)
  rmSync(join(config, 'projects'), { recursive: true })
  mkdirSync(join(config, 'projects'))
  assert.equal(scanAndBuild(), page)
})

test('hostile text stays inside the data, without any <, and unchanged', () => {
  const spans = [[NOW - HOUR, NOW]]
  const page = build([
    { id: 's1', title: HOSTILE, project: `/work/${HOSTILE.replaceAll('/', '|')}`, spans, agents: [{ id: 'a1', description: HOSTILE, type: HOSTILE, spans }] },
    { id: 's2', project: '/work/constructor', spans, usage: [[NOW - HOUR, { model: '__proto__', input: 7 }], [NOW - HOUR, { input: 1e6 }]] },
    { id: 's3', project: '/work/__proto__', spans, usage: [[NOW - HOUR, { model: 'constructor', output: 5 }]] },
  ], NOW, undefined, [[HOSTILE, NOW - HOUR, 5], ['__proto__', NOW - HOUR, 6], ['constructor', NOW - HOUR, 7]])
  assert.doesNotMatch(outside(page), /onerror|<!--|\u2028|\u202e|gnp/)
  assert.equal(page.match(/<script/g).length, 2)
  assert.equal(page.match(/<\/script/g).length, 2)
  const data = dataOf(page) // its pattern accepts no `<` at all
  assert.equal(data.sessions[0].title, HOSTILE)
  assert.equal(data.projects[0], HOSTILE.replaceAll('/', '|'))
  assert.deepEqual([data.subagents[0].description, data.subagents[0].type], [HOSTILE, HOSTILE])
  assert.deepEqual(limitsOf(data).map(({ name, samples }) => [name, samples[0].percentage]), [[HOSTILE, 5], ['__proto__', 6], ['constructor', 7]])

  const range = periodOf(data, 7)
  const byProject = projectTotals(data, range)
  const constructor = byProject[data.projects.indexOf('constructor')]
  assert.deepEqual([constructor.tokens, constructor.cost, costText(constructor)], [1_000_007, 4, '$4.00 + unknown'])
  assert.equal(byProject[data.projects.indexOf('__proto__')].tokens, 5)
  assert.deepEqual([...totalsOf(data, null, range).unpricedModels], [['__proto__', 7], ['constructor', 5]])
})

test('hostile tool, label and agent type names stay text, and are counted under their own name', () => {
  const names = [HOSTILE, 'constructor', '__proto__', 'toString']
  const at = NOW - HOUR
  const page = build([{
    id: 's1', spans: [[at, NOW]],
    tools: names.flatMap((name, i) => [[at, name, { calls: i + 1 }], [NOW, name], [at, `mcp__${name}__x`, { calls: 10 * (i + 1) }]]),
    labels: ['mcpServer', 'skill', 'plugin'].flatMap(kind => names.flatMap((name, i) => [[at, kind, name, { output: i + 1 }], [NOW, kind, name, { output: 10 }]])),
    agents: names.map((type, i) => ({ id: `a${i}`, type, outcome: 'failed', spans: [[at, NOW]], usage: [[at, { output: i + 1 }]] })),
  }])
  assert.doesNotMatch(outside(page), /onerror|<!--|\u2028|\u202e|gnp/)
  assert.equal(page.match(/<script/g).length, 2)
  const data = dataOf(page)
  const range = periodOf(data, 7)
  const found = (sums, key) => Object.entries(Object.groupBy(sums, sum => names.indexOf(sum.name))).filter(([i]) => i >= 0).map(([, [sum, ...more]]) => [sum[key], more.length])
  assert.deepEqual(found(toolSums(data, null, range), 'calls'), [[2, 0], [3, 0], [4, 0], [5, 0]])
  for (const kind of ['skill', 'plugin']) assert.deepEqual(found(labelSums(data, null, range, kind), 'tokens'), [[11, 0], [12, 0], [13, 0], [14, 0]])
  assert.deepEqual(found(serverSums(data, null, range), 'tokens'), [[11, 0], [12, 0], [13, 0], [14, 0]])
  assert.deepEqual(serverSums(data, null, range).filter(sum => ['constructor', 'toString'].includes(sum.name)).map(sum => sum.calls), [40, 20])
  assert.deepEqual(found(agentTypes(data, null, range), 'tokens'), [[1, 0], [2, 0], [3, 0], [4, 0]])
  assert.deepEqual(agentTypes(data, null, range).map(sum => countText(sum.outcomes)), Array(4).fill('1: 1 failed'))
})

test('the policy allows the one script and the one style of the page, and nothing else', () => {
  const page = build([{ id: 's1', spans: [[NOW - HOUR, NOW]] }])
  const policy = /^<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(page)[1]
  const hash = text => `'sha256-${createHash('sha256').update(text).digest('base64')}'`
  const script = /<script type="module">([\s\S]*?)<\/script>/.exec(page)[1]
  const style = /<style>([\s\S]*?)<\/style>/.exec(page)[1]
  assert.equal(policy, `default-src 'none'; script-src ${hash(script)}; style-src ${hash(style)}; base-uri 'none'; form-action 'none'`)
  assert.doesNotMatch(page, /unsafe-inline/)
  assert.doesNotMatch(outside(page).replaceAll('http://www.w3.org/2000/svg', ''), /https?:|src=|href=|url\(|@import/i)
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|setHTML|srcdoc|createContextualFragment|\bimport\s*[('"{*]/)
})

test('page files with Windows line ends give the same page', async t => {
  const copy = folder(t)
  cpSync(HERE, copy, { recursive: true })
  for (const name of ['page.js', 'page.css', 'stats.mjs']) {
    writeFileSync(join(copy, name), readFileSync(join(copy, name), 'utf8').replace(/\r?\n/g, '\r\n'))
  }
  const windows = await import(new URL(`file://${process.platform === 'win32' ? '/' : ''}${join(copy, 'page.mjs')}`))
  const history = historyOf([{ id: 's1', title: 'a', spans: [[NOW - HOUR, NOW]] }])
  const page = windows.boardPage(history, PRICES, NOW)
  assert.equal(page, boardPage(history, PRICES, NOW))
  assert.doesNotMatch(page, /\r/)
})

test('the page holds no session id, agent id or full path, and tells projects apart', () => {
  const spans = [[NOW - HOUR, NOW]]
  const paths = ['/home/sam/one/api', '/home/sam/two/api', '/home/sam/web', 'C:\\Users\\sam\\shop', 'c:\\Users\\sam\\shop', '/', null, '/x/y/deep', '/z/y/deep', '/api']
  const page = build(paths.map((project, i) => ({ id: `session-${i}-id`, project, spans, compactions: [[NOW - HOUR]], tools: [[NOW, 'Bash']], labels: [[NOW, 'skill', 'x'], [NOW, 'agent', `session-${i}-id`]], agents: [{ id: `agent-${i}-id`, spans, compactions: [[NOW - HOUR]], tools: [[NOW, 'Bash']], labels: [[NOW, 'skill', 'x']] }] })), NOW, undefined, [['five_hour', NOW, 5]])
  for (const secret of [...paths.filter(path => path?.length > 4), 'C:\\\\Users', '/home/sam', 'Users']) assert.ok(!page.includes(secret), secret)
  assert.doesNotMatch(page, /session-\d-id|agent-\d-id/)
  const data = dataOf(page)
  assert.deepEqual(data.projects, ['one/api', 'two/api', 'web', 'shop', '/', 'Unknown folder', 'x/y/deep', 'z/y/deep', 'api'])
  assert.equal(data.sessions[3].project, data.sessions[4].project) // one folder, whatever the case of its drive
})

test('the page says what was not readable and when the history starts', () => {
  const data = boardData([{ id: 's1', costUsd: 2.5, spans: [[NOW - 2 * HOUR, NOW]] }], NOW, { lines: 12, files: 3 })
  assert.deepEqual(data.unreadable, { lines: 12, files: 3 })
  assert.deepEqual([data.builtAt, data.firstActivity], [NOW, NOW - 2 * HOUR])
})

// Statistics follow the local time zone, so they run in several. Only New York changes its clock in this period.
for (const zone of ['UTC', 'America/New_York', 'Asia/Kolkata']) {
  const inZone = (name, run) => test(`${name} (${zone})`, t => {
    const before = process.env.TZ
    t.after(() => {
      if (before === undefined) delete process.env.TZ
      else process.env.TZ = before
    })
    process.env.TZ = zone
    run((month, day, hour = 0, minute = 0) => new Date(2026, month - 1, day, hour, minute).getTime())
  })

  inZone('a period is made of local days, and the previous one stops at the same time of day', on => {
    const now = on(11, 3, 15, 30)
    const at = [
      on(10, 28), on(11, 3, 15), // the first and last moments of the last 7 days
      on(10, 21), on(10, 27, 15, 30) - 1, // of the 7 days before
      on(10, 27, 15, 30), on(10, 27, 23, 59), on(10, 20, 23, 59), // in neither
    ]
    const data = boardData(at.map((time, i) => ({ id: `s${i}`, spans: [[time, time]] })), now)
    const period = periodOf(data, 7)
    const sessions = range => [...totalsOf(data, null, range).sessions.keys()]
    assert.deepEqual(sessions(period), [0, 1])
    assert.deepEqual(sessions(period.previous).sort(), [2, 3])
    assert.equal(daysOf(data, null, period).length, 7)
    assert.equal(period.previous.isComplete, true)
    assert.equal(periodOf(data, 30).previous.isComplete, false)
    assert.equal(periodOf(data, null).previous, null)
    assert.equal(sessions(periodOf(data, null)).length, 7)
    assert.equal(dayStart(on(11, 1, 12), 1) - on(11, 1), zone === 'America/New_York' ? 25 * HOUR : 24 * HOUR)
  })

  inZone('agent time is split at local midnight and adds every agent', on => {
    const data = boardData([
      { id: 's1', spans: [[on(10, 31, 22), on(11, 2, 1)]], agents: [{ id: 'a1', spans: [[on(10, 31, 23), on(11, 1)]] }] },
      { id: 's2', spans: [[on(11, 1, 9), on(11, 1, 10, 30)]] },
    ], on(11, 3, 12))
    const change = zone === 'America/New_York' ? 1 : 0
    const range = periodOf(data, 7)
    const days = daysOf(data, null, range)
    assert.deepEqual(days.map(day => day.agentTime / HOUR), [0, 0, 0, 3, 25.5 + change, 1, 0])
    assert.deepEqual(days.map(day => day.threads.size), [0, 0, 0, 1, 2, 1, 0])
    assert.equal(totalsOf(data, null, range).agentTime, (29.5 + change) * HOUR)
    // A period that starts inside a span takes only its own part.
    const late = { start: on(11, 1), end: on(11, 2) }
    assert.equal(totalsOf(data, null, late).agentTime, (25.5 + change) * HOUR)
    assert.deepEqual(daysOf(data, null, late).map(day => day.agentTime / HOUR), [25.5 + change])
  })

  inZone('usage is counted on its day, for the chosen project, with cache reads apart', on => {
    const data = boardData([
      { id: 's1', project: '/w/one', spans: [[on(11, 1, 9), on(11, 1, 10)]], usage: [[on(11, 1, 9), { input: 1, output: 2, cacheWrite5m: 4, cacheWrite1h: 8, cacheRead: 1000 }]] },
      { id: 's2', project: '/w/two', spans: [[on(11, 2, 9), on(11, 2, 11)]], usage: [[on(11, 2, 9), { input: 100, cacheRead: 5 }], [on(10, 1, 9), { input: 7 }]] },
    ], on(11, 3, 12))
    const range = periodOf(data, 7)
    const { tokens: used, cacheRead, agentTime } = totalsOf(data, 0, range)
    assert.deepEqual([used, cacheRead, agentTime], [15, 1000, HOUR])
    assert.deepEqual(daysOf(data, 0, range).map(day => day.tokens), [0, 0, 0, 0, 15, 0, 0])
    assert.deepEqual(daysOf(data, 1, range).map(day => day.tokens), [0, 0, 0, 0, 0, 100, 0])
    assert.deepEqual(projectTotals(data, range).map(sum => [sum.tokens, sum.agentTime / HOUR]), [[15, 1], [100, 2]])
    assert.equal(totalsOf(data, null, range).tokens, 115)
    // Usage can start before the first activity, because it is saved by whole hours. All still holds it.
    assert.equal(totalsOf(data, null, periodOf(data, null)).tokens, 122)
    assert.equal(daysOf(data, null, periodOf(data, null)).reduce((sum, day) => sum + day.tokens, 0), 122)
  })

  inZone('bars are days up to 120 days, then weeks from Monday', on => {
    const session = first => [{ id: 's1', spans: [[first, first + HOUR], [on(11, 1, 12), on(11, 1, 13)], [on(11, 2, 12), on(11, 2, 14)]] }]
    const now = on(11, 4, 12) // a Wednesday
    const shorter = daysOf(boardData(session(on(7, 8)), now), null, { start: on(7, 8), end: on(11, 5) })
    assert.equal(shorter.length, 120)
    assert.equal(barsOf(shorter), shorter)
    const data = boardData(session(on(7, 7)), now)
    const days = daysOf(data, null, periodOf(data, null))
    assert.deepEqual([days.length, isWeekly(days)], [121, true])
    const weeks = barsOf(days)
    assert.deepEqual([weeks.length, weeks[0].start, weeks.at(-1).start], [18, on(7, 6), on(11, 2)])
    assert.deepEqual([weeks[0], weeks.at(-2), weeks.at(-1)].map(week => [week.agentTime / HOUR, week.threads.size]), [[1, 1], [1, 1], [2, 1]])
  })

  inZone('streaks and facts belong to the chosen project and period', on => {
    const now = on(11, 10, 12)
    const day = (date, hours) => [on(11, date, 1), on(11, date, 1 + hours)]
    const usage = [[on(11, 9, 1), { input: 1e6 }]]
    const data = boardData([
      { id: 's1', project: '/w/one', spans: [day(1, 5), day(2, 1), day(3, 1), day(4, 1)] },
      { id: 's2', project: '/w/one', spans: [day(8, 2), day(9, 3)], usage },
      { id: 's3', project: '/w/two', spans: [day(10, 1)], usage: [[on(11, 10, 1), { input: 1000 }]] },
    ], now)
    const facts = (project, days) => {
      const range = periodOf(data, days)
      const { busiestDay, longestThread, costliestThread, ...rest } = factsOf(daysOf(data, project, range), totalsOf(data, project, range))
      return [rest.activeDays, rest.currentStreak, rest.longestStreak, busiestDay?.start, longestThread?.session, costliestThread?.session]
    }
    assert.deepEqual(facts(null, 30), [7, 3, 4, on(11, 1), 0, 1])
    assert.deepEqual(facts(0, 30), [6, 2, 4, on(11, 1), 0, 1]) // active until yesterday: still running
    assert.deepEqual(facts(0, 7), [3, 2, 2, on(11, 9), 1, 1])
    assert.deepEqual(facts(1, 7), [1, 1, 1, on(11, 10), 2, 2])
    const old = boardData([{ id: 's1', spans: [day(8, 1)] }], now)
    const range = periodOf(old, 7)
    assert.equal(factsOf(daysOf(old, null, range), totalsOf(old, null, range)).currentStreak, 0)
  })

  inZone('the heatmap has twelve weeks and marks the days outside the period', on => {
    const data = boardData([{ id: 's1', project: '/w/one', spans: [[on(11, 3, 1), on(11, 3, 5)], [on(9, 1, 1), on(9, 1, 2)]] }, { id: 's2', project: '/w/two', spans: [[on(11, 3, 1), on(11, 3, 9)]] }], on(11, 4, 12))
    const cells = heatmapOf(data, 0, periodOf(data, 7))
    assert.deepEqual([cells.length, cells[0].start, cells.at(-1).start], [80, on(8, 17), on(11, 4)])
    assert.equal(cells.filter(cell => cell.isInPeriod).length, 7)
    assert.deepEqual(cells.filter(cell => cell.level).map(cell => [cell.start, cell.level, cell.agentTime / HOUR]), [[on(9, 1), 1, 1], [on(11, 3), 4, 4]])
  })

  inZone('the cache hit rate comes from sums, and is missing without usage', on => {
    const used = (time, input, cacheRead, more) => [time, { input, cacheRead, ...more }]
    const data = boardData([
      { id: 's1', project: '/w/one', spans: [[on(11, 2, 9), on(11, 2, 12)]], usage: [used(on(11, 2, 9), 100, 0), used(on(11, 2, 11), 100, 800), used(on(11, 3, 9), 0, 2000)] },
      { id: 's2', project: '/w/two', spans: [[on(11, 4, 9), on(11, 4, 10)]], usage: [used(on(10, 1, 9), 1000, 0)], agents: [{ id: 'a1', usage: [used(on(11, 3, 9), 0, 0, { cacheWrite5m: 600, cacheWrite1h: 400, output: 5000 })] }] },
    ], on(11, 4, 12))
    const range = periodOf(data, 7)
    assert.equal(hitRateOf(totalsOf(data, null, range)), 0.7) // the average of the rows is not
    assert.equal(hitRateOf(totalsOf(data, 1, range)), 0)
    assert.deepEqual(projectTotals(data, range).map(hitRateOf), [2800 / 3000, 0])
    assert.deepEqual(daysOf(data, null, range).map(hitRateOf), [null, null, null, null, 0.8, 2 / 3, null]) // active on the last day, without usage
    const weeks = barsOf(daysOf(data, null, { start: on(7, 6), end: on(11, 5) }))
    assert.deepEqual([weeks.at(-1).start, hitRateOf(weeks.at(-1)), peakOf(weeks.at(-1))], [on(11, 2), 0.7, 2000])
    assert.equal(hitRateOf(weeks.at(-2)), null)
    assert.equal(hitRateOf(totalsOf(boardData([{ id: 's1', spans: [[on(11, 4), on(11, 4)]] }], on(11, 4, 12)), null, range)), null)
  })

  inZone('peak context is the largest prompt of main sessions inside the period', on => {
    const at = (day, input, peakContext) => [on(11, day, 9), { input, ...(peakContext && { peakContext }) }]
    const data = boardData([
      { id: 's1', project: '/w/one', usage: [[on(10, 1, 9), { input: 9000 }], at(1, 800, 500), at(2, 900, 300)], agents: [{ id: 'a1', usage: [at(2, 7000), at(3, 7000)] }] },
      { id: 's2', project: '/w/two', usage: [at(2, 650)] },
    ], on(11, 4, 12))
    const range = periodOf(data, 7)
    const totals = totalsOf(data, null, range)
    assert.deepEqual([peakOf(totals), peakOf(totalsOf(data, 0, range)), peakOf(totalsOf(data, null, periodOf(data, null)))], [650, 500, 9000])
    assert.deepEqual(daysOf(data, null, range).map(peakOf), [null, null, null, 500, 650, null, null])
    assert.deepEqual(contextsOf(totals).map(sum => [sum.session, sum.peak]), [[1, 650], [0, 500]])
  })

  inZone('compactions follow the period and the project, and a subagent\'s belong to its thread', on => {
    const data = boardData([
      { id: 's1', project: '/w/one', spans: [[on(11, 2, 8), on(11, 2, 12)]], compactions: [[on(10, 28), 1], [on(10, 27, 9), 2]], agents: [{ id: 'a1', compactions: [[on(11, 2, 9), 3, null, 'manual']] }] },
      { id: 's2', project: '/w/two', compactions: [[on(11, 3, 23, 59), 4]] },
    ], on(11, 3, 12))
    const range = periodOf(data, 7)
    const found = project => compactionsIn(data, project, range)
    assert.deepEqual(found(null).map(c => [c.session, c.before]), [[0, 1], [0, 3], [1, 4]])
    assert.deepEqual(found(0)[1], { session: 0, time: on(11, 2, 9), trigger: 'manual', before: 3, after: null })
    const totals = totalsOf(data, null, range)
    assert.deepEqual([totals.compactions, totals.sessions.get(0).compactions, totals.sessions.size], [3, 2, 1]) // the Overview's threads are not changed
    assert.deepEqual([0, 1].map(project => totalsOf(data, project, range).compactions), [2, 1])
    assert.equal(totalsOf(data, null, range.previous).compactions, 1)
    assert.deepEqual(daysOf(data, null, range).map(day => day.compactions), [1, 0, 0, 0, 0, 1, 1])
  })

  inZone('the cost per model adds up to the cost of the Overview', on => {
    const models = [['claude-opus-5-5', 1e6], ['claude-haiku-5-5', 3e5], ['claude-nova-1', 50], ['claude-opus-4-8', 1e5], ['claude-opus-4-8', 20, 'fast'], ['claude-opus-5-5', 1e6, null], ['claude-nova-2', 70]]
    const data = boardData(models.map(([model, input, speed = 'standard'], i) => (
      { id: `s${i}`, project: i % 3 ? '/w/one' : '/w/two', usage: [[on(11, 3, 9), { model, input, speed }], [on(10, 1 + i, 9), { model, output: input, speed }]] }
    )), on(11, 4, 12))
    for (const project of [null, 0, 1]) {
      for (const days of [7, 30, null]) {
        const totals = totalsOf(data, project, periodOf(data, days))
        const found = modelsOf(totals)
        for (const key of ['tokens', 'cost', 'priced', 'unpriced', 'prompt']) near(found.reduce((sum, model) => sum + model[key], 0), totals[key])
        near(found.reduce((sum, { share }) => sum + (share ?? 0), 0), 1)
      }
    }
    const totals = totalsOf(data, null, periodOf(data, 7))
    assert.deepEqual(modelsOf(totals).map(sum => [sum.model, costText(sum)]), [
      ['claude-opus-5-5', '$8.00'], ['claude-opus-4-8', '$0.50'], ['claude-haiku-5-5', '$0.03'], // one model, whether its speed was saved or not
      ['claude-nova-2', 'unknown'], ['claude-nova-1', 'unknown'], ['claude-opus-4-8 (fast speed)', 'unknown'],
    ])
    assert.equal(costText(totals), '$8.53 + unknown')
    const unknown = boardData([{ id: 's1', usage: [[on(11, 3, 9), { model: 'claude-nova-1', input: 5 }]] }], on(11, 4, 12))
    assert.deepEqual(modelsOf(totalsOf(unknown, null, periodOf(unknown, 7))).map(sum => sum.share), [null])
  })

  inZone('a period of a limit has its own highest value, resets and days', on => {
    const now = on(11, 4, 12)
    const data = boardData([{ id: 's1', spans: [[on(8, 1), on(8, 1, 1)], [on(10, 28, 22), on(10, 29, 3)]] }], now, undefined, [
      ['five_hour', on(10, 2, 9), 95, on(10, 2, 10)],
      ['five_hour', on(10, 28, 23), 30, on(10, 29, 3)], ['five_hour', on(10, 29, 1), 104.5, on(10, 29, 3)], ['five_hour', on(10, 29, 2), 60, on(10, 29, 3)],
      ['five_hour', on(11, 1, 9), 12, on(11, 1, 14)], ['five_hour', on(11, 4, 11), 0, on(11, 4, 16)],
      ['seven_day', on(10, 28, 23), 20, on(11, 3, 5)],
    ])
    const [five, seven] = limitsOf(data)
    const week = periodOf(data, 7)
    const found = limitIn(five, week)
    assert.deepEqual([found.highest.percentage, found.highest.time, found.last.percentage, found.top], [104.5, on(10, 29, 1), 0, 104.5])
    assert.deepEqual(found.resets, [on(10, 29, 3), on(11, 1, 14)]) // not the one still to come
    assert.deepEqual(found.days, [ // the days without a sample are absent
      { start: on(10, 29), highest: 104.5, last: 60, resets: [on(10, 29, 3)] },
      { start: on(11, 1), highest: 12, last: 12, resets: [on(11, 1, 14)] },
      { start: on(11, 4), highest: 0, last: 0, resets: [] },
    ])
    // The value of the evening before was still true when the week began.
    assert.deepEqual([found.samples.length, found.line.length, found.line[0].time, found.line[0].percentage], [4, 5, week.start, 30])
    const old = limitIn(seven, week)
    assert.deepEqual([old.samples, old.line, old.days, old.highest, old.last.percentage, old.resetsElsewhere, old.top], [[], [], [], null, 20, [on(11, 3, 5)], 100])

    assert.equal(limitRange(data, week), week)
    assert.equal(periodOf(data, null).start, on(8, 1))
    assert.deepEqual(limitRange(data, periodOf(data, null)), { ...periodOf(data, null), start: on(10, 2) })
    assert.deepEqual(limitIn(five, limitRange(data, periodOf(data, null))).resets.length, 3)
  })

  inZone('calls are counted per tool and per server, for the chosen project and period', on => {
    const now = on(11, 4, 12)
    const data = boardData([
      {
        id: 's1', project: '/w/one', spans: [[on(11, 2, 8), on(11, 2, 12)]],
        tools: [
          [on(11, 2, 9), 'Bash', { calls: 6, errors: 5, elapsedMs: 9000, deniedByUser: 2, deniedByRule: 3 }],
          [on(11, 2, 9), 'mcp__a__b__c', { calls: 2, elapsedMs: 500, deniedOther: 1 }], [on(11, 2, 11), 'mcp__a__d', { calls: 3, errors: 1, elapsedMs: 100, deniedByAutoMode: 1 }],
          [on(10, 29, 1), 'Read'], [on(10, 28, 10), 'Read', { calls: 50 }], [on(10, 28, 22), 'Read', { calls: 700 }], // in the period, in the previous one, in neither
          [on(11, 2, 9), 'mcp__lonely'], [on(11, 2, 9), 'mcpx__a__b'],
        ],
        agents: [{ id: 'a1', spans: [[on(11, 2, 9), on(11, 2, 10)]], tools: [[on(11, 2, 9), 'Bash', { calls: 4, errors: 1, elapsedMs: 1000, deniedAutoModeUnavailable: 1 }]] }],
      },
      { id: 's2', project: '/w/two', spans: [[on(11, 3, 8), on(11, 3, 12)]], tools: [[on(11, 3, 9), 'Bash', { calls: 1, deniedByUser: 1 }], [on(11, 3, 9), 'mcp__z__q', { calls: 9 }]] },
      { id: 's3', project: '/w/three', spans: [[on(11, 3, 8), on(11, 3, 12)]] },
    ], now)
    const week = periodOf(data, 7)
    const shown = sums => sums.map(sum => [sum.name, sum.calls, sum.errors, countText(denialsOf(sum)), sum.elapsedMs])
    assert.deepEqual(shown(toolSums(data, null, week)), [
      ['Bash', 11, 6, '7: 3 by you, 3 by a permission rule, 1 auto mode unavailable', 10_000], ['mcp__z__q', 9, 0, '0', 0],
      ['mcp__a__d', 3, 1, '1: 1 by auto mode', 100], ['mcp__a__b__c', 2, 0, '1: 1 other', 500], ['Read', 1, 0, '0', 0], ['mcp__lonely', 1, 0, '0', 0], ['mcpx__a__b', 1, 0, '0', 0],
    ])
    assert.deepEqual(shown(serverSums(data, null, week)), [['z', 9, 0, '0', 0], ['a', 5, 1, '2: 1 by auto mode, 1 other', 600]])
    assert.deepEqual(shown(serverSums(data, 0, week)), [['a', 5, 1, '2: 1 by auto mode, 1 other', 600]])
    assert.deepEqual(toolSums(data, 1, week).map(sum => [sum.name, sum.calls]), [['mcp__z__q', 9], ['Bash', 1]])
    assert.equal(toolSums(data, 0, periodOf(data, null)).find(sum => sum.name === 'Read').calls, 751)
    assert.deepEqual([toolSums(data, 2, week), serverSums(data, 2, week), totalsOf(data, 2, week).calls], [[], [], 0])

    // The cards, the chart and the sidebar count the same calls.
    const totals = totalsOf(data, null, week)
    assert.deepEqual([totals.calls, totals.errors, totals.elapsedMs, countText(denialsOf(totals))], [28, 7, 10_600, '9: 3 by you, 3 by a permission rule, 1 by auto mode, 1 auto mode unavailable, 1 other'])
    assert.deepEqual(daysOf(data, null, week).map(day => day.calls), [1, 0, 0, 0, 17, 10, 0])
    assert.deepEqual(projectTotals(data, week).map(sum => sum.calls), [18, 10, 0])
    assert.equal(totals.sessions.size, 3)
    assert.equal(daysOf(data, null, week)[0].threads.size, 0)
    assert.equal(totalsOf(data, null, week.previous).calls, 50)
  })

  inZone('tokens and cost follow the labels, and one reply counts once in each kind', on => {
    const at = on(11, 3, 9)
    const reply = (time, more, server, skill, plugin) => ({ usage: [[time, more]], labels: [['mcpServer', server], ['skill', skill], ['plugin', plugin], ['agent', 'scout'], ['mcpTool', 'find']].filter(([, label]) => label).map(([kind, label]) => [time, kind, label, more]) })
    const data = boardData([
      { id: 's1', project: '/w/one', ...reply(at, { input: 1e6, cacheRead: 5 }, 'plugin:x:y', 'x:look', 'x'), tools: [[at, 'mcp__plugin_x_y__find', { calls: 2 }], [at, 'mcp__silent__find']] },
      { id: 's2', project: '/w/two', ...reply(at, { model: 'claude-nova-1', output: 70 }, 'plugin:x:y', 'x:look'), agents: [{ id: 'a1', ...reply(at, { output: 1e6 }, 'claude.ai My Drive', 'draw') }] },
      { id: 's3', project: '/w/two', ...reply(on(10, 1, 9), { input: 1e6 }, 'plugin:x:y', 'x:look', 'x') },
      { id: 's4', project: '/w/three', ...reply(at, { model: 'claude-nova-1', output: 9 }, null, 'odd') },
    ], on(11, 4, 12))
    const shown = sums => sums.map(sum => [sum.name, sum.calls, sum.tokens, costText(sum)])
    const servers = (project, days) => shown(serverSums(data, project, periodOf(data, days)))
    const labels = (project, days, kind) => shown(labelSums(data, project, periodOf(data, days), kind))
    assert.deepEqual(servers(null, 7), [['plugin:x:y', 2, 1_000_070, '$4.00 + unknown'], ['silent', 1, 0, '$0.00'], ['claude.ai My Drive', 0, 1e6, '$20.00']])
    assert.deepEqual(servers(1, 7), [['claude.ai My Drive', 0, 1e6, '$20.00'], ['plugin:x:y', 0, 70, 'unknown']])
    assert.equal(servers(1, null)[1][3], '$4.00 + unknown')
    assert.deepEqual(labels(null, 7, 'skill'), [['draw', 0, 1e6, '$20.00'], ['x:look', 0, 1_000_070, '$4.00 + unknown'], ['odd', 0, 9, 'unknown']])
    assert.deepEqual(labels(null, 7, 'plugin'), [['x', 0, 1e6, '$4.00']])
    assert.deepEqual([labels(1, 7, 'plugin'), labels(1, null, 'plugin')], [[], [['x', 0, 1e6, '$4.00']]])
    assert.equal(labelSums(data, 0, periodOf(data, 7), 'skill')[0].cacheRead, 5)
  })

  inZone('main sessions and subagents add up to the Overview', on => {
    const now = on(11, 4, 15, 30)
    const data = boardData([0, 1, 2, 3, 4, 5].map(i => {
      const at = on(11, 4 - 3 * i, 23) - i * 7 * MINUTE
      const usage = [[at, { input: 1e5 * (i + 1), cacheRead: 700 * i }], [at - 30 * HOUR, { model: 'claude-nova-1', output: 5 + i }]]
      const agent = j => ({ id: `a${i}${j}`, type: ['scout', 'maker'][j], spans: [[at - 40 * HOUR, at - 20 * HOUR], [at - HOUR, at]], usage: [[at, { output: 1000 * (j + 1), cacheRead: 9 }], [at - 30 * HOUR, { model: 'claude-nova-1', input: 3 }]] })
      return { id: `s${i}`, project: `/w/${i % 3}`, spans: [[at - 45 * HOUR, at]], usage, agents: i % 2 ? [agent(0), agent(1)] : [] }
    }), now)
    for (const project of [null, 0, 1, 2]) {
      for (const days of [7, 30, null]) {
        const range = periodOf(data, days)
        const [all, main, subagents] = [data, agentPart(data, false), agentPart(data, true)].map(part => totalsOf(part, project, range))
        const types = agentTypes(data, project, range)
        if (!days) assert.ok(main.unpriced && main.cost && main.agentTime && subagents.unpriced && subagents.cost && subagents.agentTime)
        for (const key of ['agentTime', 'tokens', 'cacheRead', 'cost', 'priced', 'unpriced']) {
          near(main[key] + subagents[key], all[key])
          near(types.reduce((sum, type) => sum + type[key], 0), subagents[key])
        }
        assert.equal(types.reduce((sum, type) => sum + type.launches, 0), subagents.launches)
        assert.equal(daysOf(agentPart(data, true), project, range).reduce((sum, day) => sum + day.launches, 0), subagents.launches)
      }
    }
    const { launches, agentTime } = totalsOf(agentPart(data, true), 1, periodOf(data, null))
    assert.deepEqual([launches, agentTime / HOUR], [2, 42])
  })

  inZone('the sessions of a project add up to it, each with its own rows only', on => {
    const [recent, old] = [on(11, 3, 9), on(10, 1, 9)]
    // Each session has its own amounts, n. The last one has nothing in the last 7 days.
    const data = boardData([1, 2, 4, 8].map((n, i) => {
      const times = i < 3 ? [old, recent] : [old]
      const rows = (input, name) => ({
        spans: times.map(at => [at, at + n * MINUTE]),
        usage: times.flatMap(at => [[at, { input, cacheRead: n }], [at, { model: 'claude-nova-1', output: n }]]),
        compactions: times.map(at => [at]), tools: times.map(at => [at, name, { calls: n }]),
        labels: times.map(at => [at, 'skill', name, { input }]),
      })
      const agent = (type, at) => ({ ...rows(1000 * n, 'Read'), id: `a${i}${type}${at}`, type, spans: [[at, at + n * MINUTE]] })
      const agents = i === 2 ? [] : times.flatMap(at => [agent('scout', at), ...(i ? [agent('maker', at)] : [])])
      return { id: `s${i}`, project: `/w/${i < 2 ? 'one' : 'two'}`, ...rows(1e5 * n, 'Bash'), agents }
    }), on(11, 4, 12))
    const keys = ['agentTime', 'tokens', 'cacheRead', 'cost', 'priced', 'unpriced', 'calls', 'launches', 'compactions']
    const parts = data.sessions.map((_, session) => sessionPart(data, session))
    for (const days of [7, null]) {
      const range = periodOf(data, days)
      for (const project of [0, 1]) {
        const all = totalsOf(data, project, range)
        const sums = parts.filter((_, i) => data.sessions[i].project === project).map(part => totalsOf(part, null, range))
        for (const key of keys) {
          if (project === 0 || !days) assert.ok(all[key], key)
          near(sums.reduce((sum, part) => sum + part[key], 0), all[key])
        }
      }
      parts.forEach((part, i) => {
        const { project } = data.sessions[i]
        const expected = totalsOf(data, project, range).sessions.get(i)
        assert.equal(expected === undefined, days === 7 && i === 3)
        for (const own of [null, project]) for (const key of keys) near(totalsOf(part, own, range)[key], expected?.[key] ?? 0)
      })
    }
    const week = periodOf(data, 7)
    const types = parts.map(part => agentTypes(part, null, week).map(sum => [sum.name, sum.launches, sum.tokens]).sort())
    // The agent launched before the week also has tokens in it.
    assert.deepEqual(types, [[['scout', 1, 2 * 1001]], [['maker', 1, 2 * 2002], ['scout', 1, 2 * 2002]], [], []])
    const named = sums => sums.map(sum => [sum.name, sum.calls || sum.tokens]).sort()
    assert.deepEqual(parts.map(part => named(toolSums(part, null, week))), [[['Bash', 1], ['Read', 2]], [['Bash', 2], ['Read', 8]], [['Bash', 4]], []])
    assert.deepEqual(parts.map(part => named(labelSums(part, null, week, 'skill'))), [
      [['Bash', 1e5], ['Read', 2000]], [['Bash', 2e5], ['Read', 8000]], [['Bash', 4e5]], [],
    ])
  })

  inZone('a launch counts in the period of its start, with its whole duration', on => {
    const agent = (id, type, outcome, spans, more) => ({ id, type, outcome, spans, ...more })
    const data = boardData([
      {
        id: 's1', project: '/w/one', spans: [[on(9, 1), on(9, 1, 1)]],
        agents: [
          agent('a1', 'scout', 'completed', [[on(10, 28, 22), on(10, 29, 2)]], { usage: [[on(10, 28, 22), { input: 5e6 }], [on(10, 29, 1), { input: 1e6 }]] }), // started before the week
          agent('a2', 'scout', 'failed', [[on(11, 2, 9), on(11, 2, 11)], [on(11, 3, 9), on(11, 3, 10)]]),
          agent('a3', 'scout', 'stopped', [[on(11, 2, 9), on(11, 2, 10)]]),
          agent('a4', 'scout', 'killed', [[on(11, 4, 0), on(11, 4, 2)]]), agent('a5', 'scout', 'unknown', [[on(10, 29), on(10, 29, 2)]]),
          agent('a6', 'scout', 'failed', [[on(11, 2, 9), on(11, 2, 11)]]), agent('a7', 'scout', 'completed', [[on(11, 2, 9), on(11, 2, 11)]]),
          agent('a8', null, 'completed', [[on(11, 2, 9), on(11, 2, 10)]], { usage: [[on(11, 2, 9), { model: 'claude-nova-1', input: 3 }]] }),
          agent('a9', 'old', 'failed', [[on(10, 28, 1), on(10, 29, 1)]]), agent('a10', 'never', 'unknown', []),
        ],
      },
      { id: 's2', project: '/w/two', agents: [agent('b1', 'unnamed type', 'completed', [[on(11, 3, 9), on(11, 3, 10)]])] },
    ], on(11, 4, 12))
    const shown = (project, range) => agentTypes(data, project, range).map(sum => [sum.name, sum.launches, countText(sum.outcomes), sum.agentTime / HOUR, sum.launches ? sum.duration / sum.launches / HOUR : null, sum.tokens, costText(sum)])
    const week = periodOf(data, 7)
    assert.deepEqual(shown(null, week), [
      ['scout', 6, '5: 2 failed, 1 stopped, 1 killed, 1 unknown', 14, 2, 1e6, '$4.00'],
      [null, 1, '0', 1, 1, 3, 'unknown'], ['old', 0, '0', 1, null, 0, '$0.00'], ['unnamed type', 1, '0', 1, 1, 0, '$0.00'],
    ])
    assert.deepEqual(shown(1, week), [['unnamed type', 1, '0', 1, 1, 0, '$0.00']])
    assert.deepEqual(shown(null, week.previous), [['old', 1, '1: 1 failed', 11, 24, 0, '$0.00']])
    assert.deepEqual(daysOf(data, null, week).map(day => day.launches), [1, 0, 0, 0, 5, 1, 1])
    assert.deepEqual(shown(null, periodOf(data, null)).map(([name, launches]) => [name, launches]), [['scout', 7], [null, 1], ['old', 1], ['unnamed type', 1]])
  })

  inZone('Claude Code\'s own cost is compared with the same whole sessions', on => {
    const at = on(11, 3, 9)
    const data = boardData([
      { id: 's1', costUsd: 10, spans: [[at, at]], usage: [[at, { input: 1e6 }], [on(9, 1, 9), { input: 1e6 }]] }, // half of it before the period
      { id: 's2', spans: [[at, at]], usage: [[at, { input: 1e6 }]] }, // no total of its own
      { id: 's3', costUsd: 99, spans: [[on(9, 1), on(9, 1)]], usage: [[on(9, 1), { input: 1e6 }]] }, // not in view
      { id: 's4', costUsd: 0, spans: [[at, at]], usage: [[at, { model: 'claude-nova-1', input: 1 }]] },
    ], on(11, 4, 12))
    const { sessions, own, estimate } = ownCostOf(data, totalsOf(data, null, periodOf(data, 7)))
    assert.deepEqual([sessions, own, costText(estimate)], [2, 10, '$8.00 + unknown'])
  })
}

test('an unknown cost is never shown as an amount', () => {
  const at = NOW - HOUR
  const spans = [[at, NOW]]
  const nova = [at, { model: 'claude-nova-1', input: 50, cacheRead: 9 }]
  const data = boardData([
    { id: 's1', spans, usage: [nova] },
    { id: 's2', spans, usage: [nova, [at, { input: 307_500 }]] },
    { id: 's3', spans, usage: [[at, { input: 307_500 }]] },
    { id: 's4', spans },
    { id: 's5', spans, usage: [[at, { model: 'claude-opus-4-8', speed: 'fast', output: 3 }]] },
  ])
  const totals = totalsOf(data, null, periodOf(data, 7))
  assert.deepEqual([...totals.sessions.values()].map(costText), ['unknown', '$1.23 + unknown', '$1.23', '$0.00', 'unknown'])
  assert.equal(costText(totals), '$2.46 + unknown')
  assert.deepEqual([...totals.unpricedModels], [['claude-nova-1', 100], ['claude-opus-4-8 (fast speed)', 3]])
  assert.equal(costText({ cost: 0.001, priced: 1, unpriced: 0 }), '<$0.01')
})

// Samples of one limit, as [minute, percentage, minute of the reset], and the minutes when something was active.
function linesOf(samples, active, { now = 100_000, agents = [] } = {}) {
  const at = minutes => NOW + minutes * MINUTE
  const spans = active.map(([start, end]) => [at(start), at(end)])
  const limits = samples.map(([time, percentage, reset]) => ['five_hour', at(time), percentage, reset === undefined ? null : at(reset)])
  const [limit] = limitsOf(boardData([{ id: 's1', spans, agents }], at(now), undefined, limits))
  return { joined: limit.samples.map(sample => sample.isJoined), resets: limit.resets.map(time => (time - NOW) / MINUTE) }
}

test('two samples are joined only when nothing could have changed unseen between them', () => {
  const joined = (...args) => linesOf(...args).joined
  assert.deepEqual(joined([[0, 5], [300, 6]], [[0, 300]]), [true, false]) // nothing after the last one
  assert.deepEqual(joined([[0, 5], [300, 6]], [[0, 100], [130, 200], [230, 270]]), [true, false]) // pauses of 30 minutes
  assert.deepEqual(joined([[0, 5], [300, 6]], [[0, 100], [130.1, 300]]), [false, false])
  assert.deepEqual(joined([[0, 5], [300, 6]], [[0, 269]]), [false, false]) // silent before the second
  assert.deepEqual(joined([[0, 5], [300, 6]], [[31, 300]]), [false, false]) // silent after the first
  assert.deepEqual(joined([[0, 5], [30, 6], [61, 7]], []), [true, false, false])
  assert.deepEqual(joined([[0, 5], [300, 6]], [[0, 300], [10, 20], [200, 201]]), [true, false]) // spans can overlap
  // Each pause counts for the samples around it only, also a pause that holds a sample.
  assert.deepEqual(joined([[0, 1], [50, 2], [91, 3], [120, 4], [160, 5], [200, 6]], [[0, 60], [100, 200]]), [true, false, true, true, true, false])
  assert.deepEqual(joined([[0, 1], [20, 2], [40, 3], [90, 4]], [[-50, 0], [41, 90]]), [true, true, true, false])
  assert.deepEqual(joined([[0, 5]], [[0, 300]]), [false])
})

test('activity in another project joins samples, and the project filter is not even asked for', () => {
  const at = minutes => NOW + minutes * MINUTE
  const limits = [['five_hour', at(0), 5], ['five_hour', at(120), 6]]
  const other = more => limitsOf(boardData([{ id: 's1', project: '/w/one', spans: [[at(0), at(10)]] }, { id: 's2', project: '/w/two', ...more }], at(200), undefined, limits))[0].samples[0].isJoined
  assert.equal(other({}), false)
  assert.equal(other({ spans: [[at(20), at(120)]] }), true)
  assert.equal(other({ agents: [{ id: 'a1', spans: [[at(20), at(120)]] }] }), true)
  assert.deepEqual([limitsOf.length, limitIn.length, limitRange.length], [1, 2, 2]) // no place for a project
})

test('a reset breaks the line, and is known once its time has passed', () => {
  const busy = [[0, 1000]]
  assert.deepEqual(linesOf([[0, 80, 60], [90, 2, 360]], busy, { now: 100 }), { joined: [false, false], resets: [60] })
  assert.deepEqual(linesOf([[0, 80, 60], [59, 81, 60], [60, 0, 360]], busy, { now: 100 }), { joined: [true, false, false], resets: [60] })
  assert.deepEqual(linesOf([[0, 80, 60]], busy, { now: 61 }).resets, [60]) // after the last sample
  assert.deepEqual(linesOf([[0, 80, 60]], busy, { now: 59 }).resets, []) // still to come
  // The time of one reset is not read the same every time: it counts once.
  assert.deepEqual(linesOf([[0, 80, 60], [60.5, 80, 60.8], [61, 0, 360]], busy, { now: 100 }).resets, [60])
  assert.deepEqual(linesOf([[0, 80, 60], [70, 1, 360], [400, 3, 700]], busy, { now: 1000 }).resets, [60, 360, 700])
  assert.deepEqual(linesOf([[0, 80], [90, 2]], busy), { joined: [true, false], resets: [] }) // no reset time known
})

test('a new window saved up to a minute before the reset time still comes after the reset', () => {
  const next = (seconds, reset) => linesOf([[0, 80, 60], [60 - seconds / 60, 2, reset]], [[0, 1000]], { now: 100 })
  assert.deepEqual(next(1, 360), { joined: [false, false], resets: [60] })
  assert.deepEqual(next(60, 360), { joined: [false, false], resets: [60] })
  assert.deepEqual(next(61, 360), { joined: [true, false], resets: [] })
  assert.deepEqual(next(60, 70.1), { joined: [false, false], resets: [60, 70.1] })
  // The same window, whose reset has not come yet when the page is built.
  for (const reset of [60, 60.5, 70]) {
    assert.deepEqual(linesOf([[0, 80, 60], [60 - 1 / 60, 81, reset]], [[0, 1000]], { now: 59.99 }), { joined: [true, false], resets: [] })
  }
  assert.deepEqual(next(1, undefined), { joined: [true, false], resets: [] }) // no reset time to compare
})

test('limits come in a fixed order, and may not exist at all', () => {
  const names = ['model:Zeta', 'seven_day', 'model:Alpha', 'five_hour']
  const data = boardData([{ id: 's1', spans: [[NOW - HOUR, NOW]] }], NOW, undefined, names.map(name => [name, NOW - HOUR, 1]))
  assert.deepEqual(limitsOf(data).map(limit => limit.name), ['five_hour', 'seven_day', 'model:Alpha', 'model:Zeta'])
  const none = boardData([{ id: 's1', spans: [[NOW - HOUR, NOW]] }])
  assert.deepEqual(limitsOf(none), [])
  assert.equal(limitRange(none, periodOf(none, null)).start, periodOf(none, null).start)
})

test('percentages and their changes are readable', () => {
  assert.deepEqual([0, 0.0004, 0.4, 0.98765, 1, 1.045].map(percentText), ['0%', '<0.1%', '40%', '98.8%', '100%', '104.5%'])
  assert.deepEqual([[0.95, 0.9], [0.9, 0.95], [0.9001, 0.9]].map(([now, before]) => pointsText(now, before)), ['+5 points', '−5 points', 'no change'])
})

test('changes have a sign, times and axis values are readable', () => {
  const format = value => `${value} h`
  assert.equal(changeText(15, 10, format), '+5 h (+50%)')
  assert.equal(changeText(5, 10, format), '−5 h (−50%)')
  assert.equal(changeText(5, 0, format), '+5 h')
  assert.equal(changeText(5, 5, format), 'no change')
  assert.deepEqual([0, 1000, 59.6 * MINUTE, 61 * MINUTE, 26.5 * HOUR, 1234.4 * HOUR].map(timeText), ['0m', '<1m', '1h 00m', '1h 01m', '26h 30m', '1,234h'])
  assert.deepEqual([0, 20, 1540, 59_990, MINUTE, 61 * MINUTE].map(shortTimeText), ['0s', '<0.1s', '1.5s', '59.9s', '1m', '1h 01m'])
  assert.deepEqual(ticksOf(0), [0, 1])
  assert.deepEqual(ticksOf(40), [0, 10, 20, 30, 40])
  assert.deepEqual(ticksOf(7), [0, 2, 4, 6, 8])
  assert.deepEqual(ticksOf(1.3e6), [0, 5e5, 1e6, 1.5e6])
})

test('a history without activity still gives a page', () => {
  const data = boardData([{ id: 's1' }])
  const range = periodOf(data, null)
  assert.equal(daysOf(data, null, range).length, 1)
  assert.equal(factsOf(daysOf(data, null, range), totalsOf(data, null, range)).busiestDay, null)
  assert.equal(periodOf(data, 7).previous.isComplete, false)
})

test('each system has its own way to open a file', () => {
  const file = '/a/board.html'
  const windowsPathOf = path => `W:${path}`
  const none = () => assert.fail('only WSL has a Windows path to ask for')
  const commands = system => openCommands({ kernel: '6.8.0-generic', file, windowsPathOf: none, ...system })
  assert.deepEqual(commands({ platform: 'darwin' }), [['open', file]])
  assert.deepEqual(commands({ platform: 'win32' }), [['explorer.exe', file]])
  assert.deepEqual(commands({ platform: 'linux' }), [['xdg-open', file]])
  for (const wsl of [{ distro: 'Ubuntu' }, { kernel: '6.6.87.2-microsoft-standard-WSL2' }, { kernel: '4.4.0-19041-Microsoft' }]) {
    assert.deepEqual(commands({ platform: 'linux', windowsPathOf, ...wsl }), [['explorer.exe', `W:${file}`], ['xdg-open', file]])
    assert.deepEqual(commands({ platform: 'linux', windowsPathOf: () => null, ...wsl }), [['xdg-open', file]])
  }
})

// The program itself. PATH holds a folder of fakes and nothing else: a missing fake must never start a real browser.
const POSIX = { skip: process.platform === 'win32' && 'the fakes are shell scripts' }
const LINUX = { skip: process.platform !== 'linux' && 'needs Linux' }
const OPENER = process.platform === 'darwin' ? 'open' : 'xdg-open'
const SECRET = 'SECRETMARK'
const REFRESH_FAILED = 'The usage history could not be refreshed, so the latest activity may be missing.\n'
const opened = file => `The board is open in your browser: ${file}\n`
const notOpened = file => `The browser could not be opened. Open this file yourself: ${file}\n`

const TRANSCRIPT = [
  { type: 'user', message: { role: 'user', content: SECRET } },
  {
    type: 'assistant',
    message: {
      id: 'm1', model: 'claude-opus-5-5', stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 20 },
      content: [{ type: 'text', text: SECRET }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: SECRET } }],
    },
  },
  { type: 'user', toolUseResult: { stdout: SECRET }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: SECRET }] } },
  { type: 'custom-title', customTitle: 'TITLEMARK' },
].map((entry, i) => `${JSON.stringify({ uuid: `u${i}`, timestamp: new Date(Date.UTC(2026, 10, 2, 10, i)).toISOString(), cwd: '/work/PROJECTMARK', ...entry })}\n`).join('')

function desk(t, name = 'a "b" $(c);&d') { // a shell would trip on this folder
  const root = folder(t)
  const config = join(root, name)
  const bin = join(root, 'bin')
  const log = join(root, 'opened')
  const history = join(config, 'consumption-history')
  mkdirSync(join(config, 'projects/p'), { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(config, 'projects/p/s1.jsonl'), TRANSCRIPT)
  const env = { PATH: bin, SYSTEMROOT: process.env.SYSTEMROOT, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config, LOG: log }
  return {
    root, config, history, log, page: join(history, 'board.html'),
    // A fake notes its name and arguments, one per line, then runs `body`.
    fake: (program, body = '') => writeFileSync(join(bin, program), `#!/bin/sh\nprintf '%s\\n' ${program} "$@" >> "$LOG"\n${body}\n`, { mode: 0o755 }),
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : []),
    // Resolves once the program's streams are closed, as Claude Code waits for them.
    run: (more, ...flags) => new Promise(done => {
      const child = spawn(process.execPath, [...flags, join(HERE, 'board.mjs')], { cwd: root, env: { ...env, ...more } })
      const run = { stdout: '', stderr: '' }
      for (const stream of ['stdout', 'stderr']) child[stream].setEncoding('utf8').on('data', text => { run[stream] += text })
      child.on('close', status => done({ ...run, status }))
    }),
    refresh: () => assert.equal(spawnSync(process.execPath, [join(HERE, '../history/scan.mjs')], { env }).status, 0),
  }
}

const isBoard = file => assert.equal(dataOf(readFileSync(file, 'utf8')).sessions[0].title, 'TITLEMARK')
const files = box => readdirSync(box.history).sort()

test('the program refreshes the history, builds the page and opens it', POSIX, async t => {
  const box = desk(t)
  box.fake(OPENER)
  const { status, stdout } = await box.run()
  assert.deepEqual([status, stdout], [0, opened(box.page)])
  assert.deepEqual(box.calls(), [OPENER, box.page])
  isBoard(box.page)
  assert.equal(statSync(box.page).mode & 0o777, 0o600)
  assert.deepEqual(files(box), ['board.html', 'history.db'])
})

test('nothing from a conversation is in the page or in the text', POSIX, async t => {
  const box = desk(t)
  box.fake(OPENER)
  const { stdout, stderr } = await box.run()
  const page = readFileSync(box.page, 'utf8')
  assert.doesNotMatch(page + stdout + stderr, new RegExp(SECRET))
  assert.match(page, /TITLEMARK[\s\S]*PROJECTMARK/)
  assert.doesNotMatch(stdout + stderr, /TITLEMARK|PROJECTMARK/)
})

test('the path is given without its control characters, and opened with them', POSIX, async t => {
  const box = desk(t, 'red \u001b[31m')
  box.fake(OPENER)
  assert.equal((await box.run()).stdout, opened(box.page.replace('\u001b', '')))
  assert.deepEqual(box.calls(), [OPENER, box.page])
})

test('without a working opener the page is there and its path given', POSIX, async t => {
  const box = desk(t)
  const missing = await box.run()
  assert.deepEqual([missing.status, missing.stdout], [0, notOpened(box.page)])
  isBoard(box.page)
  symlinkSync(OPENER, join(box.root, 'bin', OPENER)) // a link to itself: this start throws instead of reporting an error
  const broken = await box.run()
  assert.deepEqual([broken.status, broken.stdout], [0, notOpened(box.page)])
  rmSync(join(box.root, 'bin', OPENER))
  box.fake(OPENER, 'exit 3')
  const failing = await box.run()
  assert.deepEqual([failing.status, failing.stdout], [0, notOpened(box.page)])
  assert.deepEqual(box.calls(), [OPENER, box.page])
})

test('the program does not wait for an opener that lasts as long as the browser', POSIX, async t => {
  const box = desk(t)
  box.fake(OPENER, 'echo $$ >> "$LOG"\nexec /bin/sleep 60')
  const { status, stdout } = await box.run()
  const pid = Number(box.calls().at(-1))
  process.kill(-pid) // throws unless the opener is still running, in a process group of its own
  assert.deepEqual([status, stdout], [0, opened(box.page)])
})

test('WSL opens the Windows browser, and its own when Windows can\'t be reached', LINUX, async t => {
  const wsl = { WSL_DISTRO_NAME: 'Fake' }
  const box = desk(t)
  const windows = `\\\\wsl.localhost\\Fake${box.page}`
  const asked = ['wslpath', '-w', box.page]
  const inWindows = [...asked, 'explorer.exe', windows]
  const inLinux = ['xdg-open', box.page]
  const opens = async calls => {
    rmSync(box.log, { force: true })
    const { status, stdout } = await box.run(wsl)
    assert.deepEqual([status, stdout], [0, opened(box.page)])
    assert.deepEqual(box.calls(), calls)
  }
  box.fake('xdg-open')
  await opens(inLinux) // no wslpath
  box.fake('wslpath', `printf '%s\\n' '\\\\wsl.localhost\\Fake'"$2"`)
  await opens([...asked, ...inLinux]) // no explorer.exe
  box.fake('explorer.exe', 'exit 1')
  await opens(inWindows)
  box.fake('explorer.exe', 'exit 126') // what a shell answers for a program it can't run
  await opens([...inWindows, ...inLinux])
  box.fake('wslpath', 'echo unusable; exit 1')
  await opens([...asked, ...inLinux])
})

test('the page replaces an older one, or a link without touching its target', POSIX, async t => {
  const box = desk(t)
  box.fake(OPENER)
  const target = join(box.root, 'target')
  writeFileSync(target, 'mine', { mode: 0o644 })
  mkdirSync(box.history, { mode: 0o700 })
  for (const place of [() => writeFileSync(box.page, 'old', { mode: 0o644 }), () => symlinkSync(target, box.page)]) {
    rmSync(box.page, { force: true })
    place()
    assert.equal((await box.run()).status, 0)
    isBoard(box.page)
    assert.ok(lstatSync(box.page).isFile())
    assert.equal(lstatSync(box.page).mode & 0o777, 0o600)
    assert.deepEqual(files(box), ['board.html', 'history.db'])
  }
  assert.equal(readFileSync(target, 'utf8'), 'mine')
  assert.equal(statSync(target).mode & 0o777, 0o644)
})

test('a page that can\'t be put in place leaves no temporary file', POSIX, async t => {
  const box = desk(t)
  box.fake(OPENER)
  mkdirSync(box.page, { recursive: true })
  const { status, stdout } = await box.run()
  assert.equal(status, 1)
  assert.match(stdout, /^The board can't be made: E[A-Z]+\n$/)
  assert.deepEqual(files(box), ['board.html', 'history.db'])
  assert.deepEqual(box.calls(), [])
})

test('neither another run nor what a killed one left behind blocks the page', POSIX, async t => {
  const box = desk(t)
  box.fake(OPENER)
  const killed = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
    fs.renameSync = () => process.kill(process.pid, 'SIGKILL'); syncBuiltinESMExports()`
  assert.equal((await box.run({}, '--import', `data:text/javascript,${encodeURIComponent(killed)}`)).status, null)
  const left = files(box)
  assert.equal(left.filter(name => name.endsWith('.tmp')).length, 1)
  assert.ok(!left.includes('board.html'))
  for (const { status, stdout } of await Promise.all([box.run(), box.run(), box.run()])) assert.deepEqual([status, stdout], [0, opened(box.page)])
  isBoard(box.page)
  assert.deepEqual(files(box), [...left, 'board.html'].sort())
})

test('a history that can\'t be refreshed is shown as it was saved', POSIX, async t => {
  const box = desk(t)
  box.fake(OPENER)
  box.refresh()
  rmSync(join(box.config, 'projects'), { recursive: true })
  const { status, stdout, stderr } = await box.run()
  assert.deepEqual([status, stdout], [0, REFRESH_FAILED + opened(box.page)])
  assert.doesNotMatch(stderr, /projects/) // the scan names the folder, the program must not pass it on
  isBoard(box.page)
})

test('without a history to show there is one clear sentence and no page', POSIX, async t => {
  const EMPTY = 'There is nothing to show yet: no Claude Code activity is saved.\n'
  const refused = async (change, expected, env, ...flags) => {
    const box = desk(t)
    box.fake(OPENER)
    change(box)
    const { status, stdout } = await box.run(env, ...flags)
    assert.deepEqual([status, stdout], [1, expected])
    assert.ok(!existsSync(box.page))
    assert.deepEqual(box.calls(), [])
    return box
  }
  await refused(box => {
    box.refresh()
    writeFileSync(join(box.history, 'history.db'), 'x'.repeat(5000))
  }, 'The saved history is damaged. It was left as it is.\n')
  await refused(box => rmSync(join(box.config, 'projects/p'), { recursive: true }), EMPTY)
  await refused(box => rmSync(join(box.config, 'projects'), { recursive: true }), REFRESH_FAILED + EMPTY)
  const relative = await refused(() => {}, 'The board can\'t be made: CLAUDE_CONFIG_DIR is not an absolute path.\n', { CLAUDE_CONFIG_DIR: 'elsewhere' })
  assert.ok(!existsSync(join(relative.root, 'elsewhere')))
  const old = await refused(() => {}, 'The board needs Node 22.13 or newer.\n', {}, '--no-experimental-sqlite')
  assert.ok(!existsSync(old.history))
})
