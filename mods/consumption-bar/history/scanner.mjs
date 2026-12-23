// Finds Claude Code transcripts and turns one of them, with its meta file, into plain facts.
//   Named fields only: no line, message or tool result ever leaves this file.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'

const PARSER_VERSION = 1 // raise it to have every transcript still on disk read again
const CHUNK = 1024 * 1024
const MAX_LINE = 64 * 1024 * 1024
const MAX_TOKENS = 1e9
const MAX_USD = 1e6
const MAX_MS = 365 * 86400_000
const FIRST_TIME = Date.UTC(2020, 0, 1)
const DAY_MS = 86400_000

const ID = /^[A-Za-z0-9_.:-]{1,128}$/
const LABEL = /^[A-Za-z0-9_.:/@[\] -]{1,200}$/
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/
const SPEEDS = ['standard', 'fast']
const DENIALS = ['user-rejected', 'automode-blocked', 'automode-unavailable', 'permission-rule']
const TRIGGERS = ['auto', 'manual']
const FINAL_STATUSES = ['completed', 'failed', 'stopped', 'killed']
const NOTIFICATION = '<task-notification>'

// Every check returns null for a value that is missing or unusable.
const match = (value, pattern) => (typeof value === 'string' && pattern.test(value) ? value : null)
const oneOf = (value, known) => (value == null ? null : known.includes(value) ? value : 'other')
const between = (value, max) => (Number.isFinite(value) && value >= 0 && value <= max ? value : null)
const tokens = value => (Number.isSafeInteger(value) ? between(value, MAX_TOKENS) : null)
const isObject = value => typeof value === 'object' && value !== null && !Array.isArray(value)
const blocks = (content, type) => (Array.isArray(content) ? content.filter(b => b?.type === type) : [])

function text(value, max) {
  if (typeof value !== 'string') return null
  return value.replace(/\p{Cc}+/gu, ' ').trim().slice(0, max).toWellFormed() || null
}

function time(value) {
  const ms = match(value, ISO) ? Date.parse(value) : NaN
  return ms >= FIRST_TIME && ms <= Date.now() + DAY_MS ? ms : null
}

// Main transcripts first, then oldest first: the original of a continued session is saved before its copy.
// `skip(path, code)` is told about each entry that can't be used.
export function listTranscripts(projects, skip) {
  const found = []

  const entries = path => {
    try {
      const dir = join(projects, path)
      return lstatSync(dir).isDirectory() ? readdirSync(dir, { withFileTypes: true }) : []
    } catch (err) {
      if (err.code !== 'ENOENT') skip(path, err.code)
      return []
    }
  }

  const add = (path, sessionId, agentId) => {
    if (!ID.test(sessionId) || (agentId && !ID.test(agentId))) return skip(path, 'unusable name')
    try {
      const file = join(projects, path)
      const stat = lstatSync(file)
      const metaFile = agentId && file.replace(/\.jsonl$/, '.meta.json')
      const meta = metaFile ? lstatSync(metaFile, { throwIfNoEntry: false }) : undefined
      const hasMeta = meta?.isFile() ?? false
      found.push({
        path, file, sessionId, agentId,
        metaFile: hasMeta ? metaFile : null,
        born: stat.birthtimeMs,
        stamp: {
          size: stat.size, mtime: stat.mtimeMs,
          metaSize: hasMeta ? meta.size : null, metaMtime: hasMeta ? meta.mtimeMs : null,
          parser: PARSER_VERSION,
        },
      })
    } catch (err) {
      if (err.code !== 'ENOENT') skip(path, err.code)
    }
  }

  // Subagents can stand in folders of their own, such as subagents/workflows/<run>.
  const addAgents = (path, sessionId) => {
    for (const entry of entries(path)) {
      const agentId = entry.isFile() && /^agent-(.+)\.jsonl$/.exec(entry.name)?.[1]
      if (agentId) add(`${path}/${entry.name}`, sessionId, agentId)
      if (entry.isDirectory()) addAgents(`${path}/${entry.name}`, sessionId)
    }
  }

  for (const project of readdirSync(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    for (const entry of entries(project.name)) {
      const path = `${project.name}/${entry.name}`
      if (entry.isFile() && entry.name.endsWith('.jsonl')) add(path, entry.name.slice(0, -6), '')
      if (entry.isDirectory()) addAgents(`${path}/subagents`, entry.name)
    }
  }
  return found.sort((a, b) => !!a.agentId - !!b.agentId || a.born - b.born || (a.path < b.path ? -1 : 1))
}

// Runs `use` on a regular file only. O_NONBLOCK: a pipe put there must not hang the scan.
function withFile(path, use) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) throw Object.assign(new Error('not a regular file'), { code: 'ENOTREG' })
    return use(fd)
  } finally {
    closeSync(fd)
  }
}

// Yields [text, finished]. The text is null when the line is too long; the last line may be unfinished.
function* readLines(fd) {
  let parts = []
  let length = 0
  const keep = part => {
    length += part.length
    if (length > MAX_LINE) parts = []
    else parts.push(part)
  }
  const take = () => {
    const line = length > MAX_LINE ? null : Buffer.concat(parts).toString()
    parts = []
    length = 0
    return line
  }
  for (;;) {
    const chunk = Buffer.allocUnsafe(CHUNK)
    const data = chunk.subarray(0, readSync(fd, chunk))
    if (!data.length) break
    let from = 0
    for (let to; (to = data.indexOf(10, from)) !== -1; from = to + 1) {
      keep(data.subarray(from, to))
      yield [take(), true]
    }
    keep(data.subarray(from))
  }
  if (length) yield [take(), false]
}

function parse(line) {
  try {
    return JSON.parse(line)
  } catch {
    return null
  }
}

// Throws when the transcript can't be read. A meta file that can't be read only sets `metaUnreadable`.
export function readTranscript({ file, metaFile }) {
  const facts = {
    session: {
      project: null, customTitle: null, generatedTitle: null, version: null, costUsd: null,
      agentType: null, description: null, toolCallId: null, depth: null,
    },
    replies: [], calls: [], results: [], outcomes: [], compactions: [], points: [],
    badLines: 0, metaUnreadable: false,
  }
  withFile(file, fd => {
    for (const [line, finished] of readLines(fd)) {
      if (line?.trim() === '') continue
      const entry = line === null ? null : parse(line)
      const good = isObject(entry) && addEntry(facts, entry)
      if (!good && finished) facts.badLines++
    }
  })
  if (metaFile) addMeta(facts, metaFile)
  return facts
}

function addMeta(facts, metaFile) {
  let meta
  try {
    meta = parse(withFile(metaFile, fd => (fstatSync(fd).size > MAX_LINE ? '' : readFileSync(fd, 'utf8'))))
  } catch (err) {
    facts.metaUnreadable = err.code !== 'ENOENT'
    return
  }
  facts.session.agentType = match(meta?.agentType, LABEL)
  facts.session.description = text(meta?.description, 500)
  facts.session.toolCallId = match(meta?.toolUseId, ID)
  facts.session.depth = tokens(meta?.spawnDepth)
}

// Adds what one line says. Returns false when a field it can't do without is unusable.
function addEntry(facts, entry) {
  const { session } = facts
  const at = time(entry.timestamp)
  if (at !== null && match(entry.uuid, ID)) facts.points.push(at)
  session.project ??= text(entry.cwd, 4096)
  session.version = match(entry.version, LABEL) ?? session.version

  switch (entry.type) {
    case 'assistant':
      return addAssistant(facts, entry, at)
    case 'user':
      addResults(facts, entry, at)
      addNotification(facts, entry.message?.content, at)
      return true
    case 'queue-operation':
      addNotification(facts, entry.content, at)
      return true
    case 'custom-title':
      session.customTitle = text(entry.customTitle, 500) ?? session.customTitle
      return true
    case 'ai-title':
      session.generatedTitle = text(entry.aiTitle, 500) ?? session.generatedTitle
      return true
    case 'cost-state': {
      const cost = between(entry.totalCostUSD, MAX_USD)
      if (cost !== null) session.costUsd = Math.max(session.costUsd, cost)
      return true
    }
    case 'system': {
      if (entry.subtype !== 'compact_boundary') return true
      const id = match(entry.uuid, ID)
      if (!id || at === null) return false
      const about = entry.compactMetadata
      facts.compactions.push({
        id, time: at, trigger: oneOf(about?.trigger, TRIGGERS),
        tokensBefore: tokens(about?.preTokens), tokensAfter: tokens(about?.postTokens),
      })
      return true
    }
    default:
      return true
  }
}

function addAssistant(facts, entry, at) {
  const message = entry.message
  let good = true
  if (message?.model !== '<synthetic>') {
    const usage = message?.usage
    // Without the split by duration, the total counts as 5 minutes, the default duration.
    const cacheWrites = isObject(usage?.cache_creation)
      ? usage.cache_creation
      : { ephemeral_5m_input_tokens: usage?.cache_creation_input_tokens }
    const reply = {
      id: match(message?.id, ID),
      time: at,
      model: match(message?.model, LABEL),
      speed: oneOf(usage?.speed, SPEEDS),
      input: tokens(usage?.input_tokens),
      output: tokens(usage?.output_tokens),
      cacheRead: tokens(usage?.cache_read_input_tokens),
      cacheWrite5m: tokens(cacheWrites.ephemeral_5m_input_tokens),
      cacheWrite1h: tokens(cacheWrites.ephemeral_1h_input_tokens),
      webSearches: tokens(usage?.server_tool_use?.web_search_requests),
      hasStop: typeof message?.stop_reason === 'string' ? 1 : 0,
      skill: match(entry.attributionSkill, LABEL),
      plugin: match(entry.attributionPlugin, LABEL),
      agent: match(entry.attributionAgent, LABEL),
      mcpServer: match(entry.attributionMcpServer, LABEL),
      mcpTool: match(entry.attributionMcpTool, LABEL),
    }
    good = reply.id !== null && at !== null && reply.input !== null && reply.output !== null
    if (good) facts.replies.push(reply)
  }
  for (const block of blocks(message?.content, 'tool_use')) {
    const id = match(block.id, ID)
    if (id && at !== null) facts.calls.push({ id, time: at, name: match(block.name, ID) ?? 'other' })
    else good = false
  }
  return good
}

function addResults(facts, entry, at) {
  const results = blocks(entry.message?.content, 'tool_result')
  // Denial, duration and agent status belong to the line, so to a result only when it is alone there.
  const about = results.length === 1 ? entry.toolUseResult : null
  const denial = results.length === 1 ? oneOf(entry.toolDenialKind, DENIALS) : null
  const seconds = between(about?.durationSeconds, MAX_MS / 1000)
  const ms = between(about?.durationMs, MAX_MS) ?? (seconds === null ? null : seconds * 1000)
  for (const block of results) {
    const id = match(block.tool_use_id, ID)
    if (!id) continue
    const isError = block.is_error ?? false
    facts.results.push({
      id, time: at, denial,
      error: typeof isError === 'boolean' ? Number(isError) : null,
      elapsedMs: ms === null ? null : Math.round(ms),
      // Only the store knows which tool was called, so whether this may be believed.
      agentId: match(about?.agentId, ID),
      status: FINAL_STATUSES.includes(about?.status) ? about.status : null,
    })
  }
}

// Only the header is Claude Code's own: what follows can quote anything, tags included.
function addNotification(facts, content, at) {
  if (at === null || typeof content !== 'string' || !content.startsWith(NOTIFICATION)) return
  const header = content.slice(0, 2000).split(/<(?:summary|result|event|note)>/, 1)[0]
  const taskId = match(/<task-id>([^<]*)<\/task-id>/.exec(header)?.[1], ID)
  const status = /<status>([^<]*)<\/status>/.exec(header)?.[1]
  if (taskId && FINAL_STATUSES.includes(status)) facts.outcomes.push({ taskId, time: at, status })
}
