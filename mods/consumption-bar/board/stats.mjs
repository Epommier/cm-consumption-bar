// Every calculation of the board, over the data embedded in the page. Its text is embedded there too,
// so it can't import anything. A project is its position in `data.projects`, or null for all of them.
const WEEKLY_AFTER = 120 // days
const HEATMAP_WEEKS = 12
const IDLE_MS = 30 * 60_000 // a longer silence can hide a change of a plan limit
const SAME_RESET_MS = 10 * 60_000 // two readings of one reset time differ by less than this, as in store.mjs
const CLOCK_SLACK_MS = 60_000 // this computer's clock can be behind the one that gives the reset times

// The start of the local day `offset` days away. Days are not always 24 hours long.
export function dayStart(ms, offset = 0) {
  const date = new Date(ms)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime()
}
const mondayOf = ms => dayStart(ms, -((new Date(ms).getDay() + 6) % 7))

// `days` is null for the whole history. The previous period stops at the same time of day as this one.
export function periodOf(data, days) {
  const now = data.builtAt
  const end = dayStart(now, 1)
  if (!days) return { start: dayStart(Math.min(now, data.firstActivity ?? now, data.usage[0]?.hour ?? now, data.tools[0]?.hour ?? now)), end, previous: null }
  const sameTime = new Date(now)
  sameTime.setDate(sameTime.getDate() - days)
  const previous = { start: dayStart(now, 1 - 2 * days), end: sameTime.getTime() }
  previous.isComplete = data.firstActivity !== null && previous.start >= data.firstActivity
  return { start: dayStart(now, 1 - days), end, previous }
}

// `priced` and `unpriced` count usage rows: a cost of 0 and an unknown cost are different things.
// `peak` is the one key that is not added up. 0 means that no main session sent a prompt.
const DENIALS = {
  deniedByUser: 'by you', deniedByAutoMode: 'by auto mode', deniedAutoModeUnavailable: 'auto mode unavailable',
  deniedByRule: 'by a permission rule', deniedOther: 'other',
}
export const TOOL_KEYS = ['calls', 'errors', 'elapsedMs', ...Object.keys(DENIALS)]
const KEYS = ['agentTime', 'tokens', 'cacheRead', 'prompt', 'cost', 'priced', 'unpriced', 'compactions', 'launches', 'duration', ...TOOL_KEYS]
const newSum = () => ({ ...Object.fromEntries(KEYS.map(key => [key, 0])), peak: 0 })
const add = (sum, part) => {
  for (const key of KEYS) sum[key] += part[key] ?? 0
  sum.peak = Math.max(sum.peak, part.peak ?? 0)
}
const usagePart = ({ tokens, cacheRead, prompt, peak, subagent, cost }) => ({
  tokens, cacheRead, prompt, peak: subagent === null ? peak : 0, cost, priced: Number(cost !== null), unpriced: Number(cost === null),
})

// Null when there is no usage: not the same thing as 0.
export const hitRateOf = ({ cacheRead, prompt }) => (prompt ? cacheRead / prompt : null)
export const peakOf = ({ peak }) => peak || null

const isInProject = (data, project) => row => project === null || data.sessions[row.session].project === project
// Both ends of a span are moments when something happened.
const spansIn = (data, project, { start, end }) => data.activity.filter(isInProject(data, project)).filter(s => s.start < end && s.end >= start)
const hoursIn = (rows, data, project, { start, end }) => rows.filter(isInProject(data, project)).filter(u => u.hour >= start && u.hour < end)
const usageIn = (data, project, range) => hoursIn(data.usage, data, project, range)
const toolsIn = (data, project, range) => hoursIn(data.tools, data, project, range)
// A subagent without any saved activity has no start, so it is never counted as launched.
const launchesIn = (data, project, { start, end }) => data.subagents.filter(isInProject(data, project)).filter(a => a.start !== null && a.start >= start && a.start < end)
export const compactionsIn = (data, project, { start, end }) => data.compactions.filter(isInProject(data, project)).filter(c => c.time >= start && c.time < end)

// The sums of a period, also per session and per model and, for usage without a price, tokens per model.
export function totalsOf(data, project, range) {
  const total = { ...newSum(), sessions: new Map(), models: new Map(), unpricedModels: new Map() }
  const count = (row, part, last) => {
    if (!total.sessions.has(row.session)) total.sessions.set(row.session, { session: row.session, last, ...newSum() })
    const session = total.sessions.get(row.session)
    session.last = Math.max(session.last, last)
    add(session, part)
    add(total, part)
  }
  for (const span of spansIn(data, project, range)) {
    const end = Math.min(span.end, range.end)
    count(span, { agentTime: end - Math.max(span.start, range.start) }, end)
  }
  for (const row of usageIn(data, project, range)) {
    count(row, usagePart(row), row.hour)
    const name = data.models[row.model]
    if (!total.models.has(name)) total.models.set(name, { model: name, ...newSum() })
    add(total.models.get(name), usagePart(row))
    if (row.cost !== null) continue
    total.unpricedModels.set(name, (total.unpricedModels.get(name) ?? 0) + row.tokens)
  }
  // These are themselves saved activity, so their session is already there. They never add a thread.
  const addKnown = (session, part) => {
    add(total, part)
    if (total.sessions.has(session)) add(total.sessions.get(session), part)
  }
  for (const { session } of compactionsIn(data, project, range)) addKnown(session, { compactions: 1 })
  for (const row of toolsIn(data, project, range)) addKnown(row.session, row)
  for (const { session } of launchesIn(data, project, range)) addKnown(session, { launches: 1 })
  return total
}

export function projectTotals(data, range) {
  const totals = data.projects.map(newSum)
  for (const sum of totalsOf(data, null, range).sessions.values()) add(totals[data.sessions[sum.session].project], sum)
  return totals
}

// One entry per local day of a range that starts at midnight. A span is split at each midnight.
export function daysOf(data, project, range) {
  const days = new Map()
  for (let at = range.start; at < range.end; at = dayStart(at, 1)) days.set(at, { start: at, threads: new Set(), ...newSum() })
  for (const span of spansIn(data, project, range)) {
    const end = Math.min(span.end, range.end)
    for (let at = Math.max(span.start, range.start); at <= end && at < range.end; at = dayStart(at, 1)) {
      const day = days.get(dayStart(at))
      day.threads.add(span.session)
      add(day, { agentTime: Math.min(end, dayStart(at, 1)) - at })
    }
  }
  for (const row of usageIn(data, project, range)) {
    const day = days.get(dayStart(row.hour))
    day.threads.add(row.session)
    add(day, usagePart(row))
  }
  for (const { time } of compactionsIn(data, project, range)) add(days.get(dayStart(time)), { compactions: 1 })
  for (const row of toolsIn(data, project, range)) add(days.get(dayStart(row.hour)), row)
  for (const { start } of launchesIn(data, project, range)) add(days.get(dayStart(start)), { launches: 1 })
  return [...days.values()]
}

export const isWeekly = days => days.length > WEEKLY_AFTER

// The bars of the trend chart: the days themselves, or weeks from Monday when there are too many.
export function barsOf(days) {
  if (!isWeekly(days)) return days
  const weeks = new Map()
  for (const day of days) {
    const start = mondayOf(day.start)
    if (!weeks.has(start)) weeks.set(start, { start, threads: new Set(), ...newSum() })
    const week = weeks.get(start)
    for (const session of day.threads) week.threads.add(session)
    add(week, day)
  }
  return [...weeks.values()]
}

// Twelve weeks from Monday to Sunday, the last one up to today.
export function heatmapOf(data, project, period) {
  const start = dayStart(mondayOf(data.builtAt), -7 * (HEATMAP_WEEKS - 1))
  const days = daysOf(data, project, { start, end: dayStart(data.builtAt, 1) })
  const most = Math.max(...days.map(day => day.agentTime))
  return days.map(day => ({
    ...day, isInPeriod: day.start >= period.start, level: day.agentTime ? Math.ceil(4 * day.agentTime / most) : 0,
  }))
}

const largest = (rows, key) => rows.reduce((best, row) => (row[key] > (best?.[key] ?? 0) ? row : best), null)

export function factsOf(days, totals) {
  const streaks = []
  for (const day of days) streaks.push(day.threads.size ? (streaks.at(-1) ?? 0) + 1 : 0)
  const threads = [...totals.sessions.values()]
  return {
    activeDays: streaks.filter(Boolean).length,
    currentStreak: streaks.at(-1) || streaks.at(-2) || 0, // today may only not have started yet
    longestStreak: Math.max(...streaks),
    busiestDay: largest(days, 'agentTime'),
    longestThread: largest(threads, 'agentTime'),
    costliestThread: largest(threads, 'cost'),
  }
}

// Claude Code's own cost covers a whole session, so it is compared with whole sessions, whatever the period.
export function ownCostOf(data, totals) {
  const whole = totalsOf(data, null, { start: -Infinity, end: Infinity }).sessions
  const result = { sessions: 0, own: 0, estimate: newSum() }
  for (const session of totals.sessions.keys()) {
    const { ownCost } = data.sessions[session]
    if (ownCost === null) continue
    result.sessions++
    result.own += ownCost
    add(result.estimate, whole.get(session))
  }
  return result
}

// The most expensive first, those without a price last.
const byCost = (a, b) => Math.sign(b.priced) - Math.sign(a.priced) || b.cost - a.cost || b.tokens - a.tokens

// `share` is of the known cost.
export function modelsOf({ models, cost }) {
  return [...models.values()]
    .map(sum => ({ ...sum, share: sum.priced && cost ? sum.cost / cost : null }))
    .sort(byCost)
}

export const contextsOf = totals => [...totals.sessions.values()].sort((a, b) => b.peak - a.peak || b.last - a.last)

const addTo = (sums, name, part) => {
  if (!sums.has(name)) sums.set(name, { name, ...newSum() })
  add(sums.get(name), part)
}
const byCalls = (a, b) => b.calls - a.calls || b.elapsedMs - a.elapsedMs || byCost(a, b)

export function toolSums(data, project, range) {
  const sums = new Map()
  for (const row of toolsIn(data, project, range)) addTo(sums, data.names[row.tool], row)
  return [...sums.values()].sort(byCalls)
}

export function labelSums(data, project, range, kind) {
  const sums = new Map()
  for (const row of hoursIn(data.labels, data, project, range)) if (row.kind === kind) addTo(sums, data.names[row.label], usagePart(row))
  return [...sums.values()].sort(byCost)
}

// Calls come from tool names (`mcp__<server>__<tool>`), tokens and cost from labels, which can write the same server
// differently: `plugin:x:y` for `plugin_x_y`. The label is the name shown, when there is one.
export function serverSums(data, project, range) {
  const sums = new Map()
  for (const { name, ...sum } of toolSums(data, project, range)) {
    const server = /^mcp__(.+?)__/.exec(name)?.[1]
    if (server) addTo(sums, server, sum)
  }
  for (const { name, ...sum } of labelSums(data, project, range, 'mcpServer')) {
    const server = name.replace(/[^\w-]/g, '_')
    addTo(sums, server, sum)
    sums.get(server).name = name
  }
  return [...sums.values()].sort(byCalls)
}

export const denialsOf = sum => Object.entries(DENIALS).map(([key, name]) => [name, sum[key]])

// The same data with the main sessions only, or the subagents only, for the sums above.
export function agentPart(data, isSubagent) {
  const isWanted = row => (row.subagent !== null) === isSubagent
  return { ...data, usage: data.usage.filter(isWanted), activity: data.activity.filter(isWanted) }
}

// The same data with the rows of one session only. Rows point to sessions and subagents by position, so both lists stay
// whole, and the subagents of other sessions lose their start, so that their launches are not counted.
export function sessionPart(data, session) {
  const isWanted = row => row.session === session
  return {
    ...data, usage: data.usage.filter(isWanted), activity: data.activity.filter(isWanted), tools: data.tools.filter(isWanted),
    labels: data.labels.filter(isWanted), compactions: data.compactions.filter(isWanted),
    subagents: data.subagents.map(agent => (isWanted(agent) ? agent : { ...agent, start: null })),
  }
}

// Launches and their whole duration belong to the period of the start, the rest to the moment it happened.
// The name is null for a subagent without a type.
export function agentTypes(data, project, range) {
  const sums = new Map()
  const outcomes = new Map()
  const typeOf = agent => agent.type || null
  const part = agentPart(data, true)
  for (const span of spansIn(part, project, range)) {
    addTo(sums, typeOf(data.subagents[span.subagent]), { agentTime: Math.min(span.end, range.end) - Math.max(span.start, range.start) })
  }
  for (const row of usageIn(part, project, range)) addTo(sums, typeOf(data.subagents[row.subagent]), usagePart(row))
  for (const agent of launchesIn(data, project, range)) {
    const type = typeOf(agent)
    addTo(sums, type, { launches: 1, duration: agent.duration })
    if (!outcomes.has(type)) outcomes.set(type, new Map())
    if (agent.outcome !== 'completed') outcomes.get(type).set(agent.outcome, (outcomes.get(type).get(agent.outcome) ?? 0) + 1)
  }
  return [...sums.values()].map(sum => ({ ...sum, outcomes: [...(outcomes.get(sum.name) ?? [])] })).sort(byCost)
}

// The stretches without activity in any project, in order. The activity comes sorted by start.
function idleStretches(activity) {
  const idle = []
  let end = -Infinity
  for (const span of activity) {
    if (span.start > end) idle.push({ start: end, end: span.start })
    end = Math.max(end, span.end)
  }
  return [...idle, { start: end, end: Infinity }]
}

// Every plan limit with its samples and resets. A sample is saved only when a value changes, so `isJoined`
// says whether the value is known to have stayed the same until the next one.
export function limitsOf(data) {
  const idle = idleStretches(data.activity)
  const order = ['seven_day', 'five_hour']
  return [...Map.groupBy(data.limits, sample => sample.name)]
    .sort(([a], [b]) => order.indexOf(b) - order.indexOf(a) || (a < b ? -1 : 1))
    .map(([name, rows]) => {
      const resets = []
      let from = 0
      const samples = rows.map(({ time, percentage, resetTime }, i) => {
        const next = rows[i + 1]?.time
        const isNewWindow = rows[i + 1]?.resetTime - resetTime > SAME_RESET_MS
        const isPast = resetTime !== null && resetTime <= (next ?? data.builtAt) + (isNewWindow ? CLOCK_SLACK_MS : 0)
        if (isPast && !(Math.abs(resetTime - resets.at(-1)) <= SAME_RESET_MS)) resets.push(resetTime)
        while (idle[from].end <= time) from++
        let isJoined = next !== undefined && !(isPast && resetTime >= time)
        for (let at = from; isJoined && idle[at]?.start < next; at++) {
          isJoined = Math.min(idle[at].end, next) - Math.max(idle[at].start, time) <= IDLE_MS
        }
        return { time, percentage, resetTime, isJoined }
      })
      return { name, samples, resets }
    })
}

// With All, the axis starts when the recording did, not at the oldest transcript.
export const limitRange = (data, range) => (range.previous || !data.limits.length ? range : { ...range, start: dayStart(data.limits[0].time) })

// One limit in a period. `line` also holds the value that was still true when the period began.
export function limitIn(limit, { start, end }) {
  const isIn = time => time >= start && time < end
  const first = limit.samples.findIndex(sample => isIn(sample.time))
  const samples = limit.samples.filter(sample => isIn(sample.time))
  const before = limit.samples[first - 1]
  const line = before?.isJoined ? [{ ...before, time: start }, ...samples] : samples
  const resets = limit.resets.filter(isIn)
  const higher = (best, sample) => (best && best.percentage >= sample.percentage ? best : sample)
  const days = new Map()
  for (const sample of samples) {
    const day = dayStart(sample.time)
    if (!days.has(day)) days.set(day, { start: day, highest: 0, resets: [] })
    Object.assign(days.get(day), { highest: Math.max(days.get(day).highest, sample.percentage), last: sample.percentage })
  }
  const resetsElsewhere = [] // on days without a sample, which have no row
  for (const reset of resets) (days.get(dayStart(reset))?.resets ?? resetsElsewhere).push(reset)
  return {
    samples, line, resets, resetsElsewhere, days: [...days.values()],
    highest: samples.reduce(higher, null), last: limit.samples.at(-1), top: Math.max(100, line.reduce(higher, null)?.percentage ?? 0),
  }
}

// Round values from 0 to at least `max`, five at most.
export function ticksOf(max) {
  if (!max) return [0, 1]
  const size = 10 ** Math.floor(Math.log10(max / 4))
  const step = size * [1, 2, 5, 10].find(n => max / (n * size) <= 4)
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step)
}

const dollars = new Intl.NumberFormat('en', { style: 'currency', currency: 'USD' })
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })
export const whole = new Intl.NumberFormat('en', { maximumFractionDigits: 0 })

const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 })

export const percentText = part => (part > 0 && part < 0.001 ? '<0.1%' : percent.format(part))
export const tokenText = tokens => compact.format(tokens)
export const moneyText = usd => (usd > 0 && usd < 0.01 ? '<$0.01' : dollars.format(usd))

export function timeText(ms) {
  const minutes = Math.round(ms / 60_000)
  if (!minutes) return ms ? '<1m' : '0m'
  const hours = Math.floor(minutes / 60)
  if (hours >= 100) return `${whole.format(minutes / 60)}h`
  return hours ? `${hours}h ${String(minutes % 60).padStart(2, '0')}m` : `${minutes}m`
}

export const shortTimeText = ms => (ms >= 60_000 ? timeText(ms) : ms && ms < 100 ? '<0.1s' : `${Math.floor(ms / 100) / 10}s`)

export function costText({ cost, priced, unpriced }) {
  if (!unpriced) return moneyText(cost)
  return priced ? `${moneyText(cost)} + unknown` : 'unknown'
}

// A count with its kinds, given as [name, count]: "5: 3 by a permission rule, 2 by you".
export const countOf = kinds => kinds.reduce((sum, [, count]) => sum + count, 0)
export const kindsText = kinds => kinds.filter(([, count]) => count).sort(([, a], [, b]) => b - a)
  .map(([name, count]) => `${whole.format(count)} ${name}`).join(', ')
export const countText = kinds => whole.format(countOf(kinds)) + (countOf(kinds) ? `: ${kindsText(kinds)}` : '')

export function changeText(now, before, format) {
  if (now === before) return 'no change'
  const sign = now > before ? '+' : '−'
  const percent = before ? ` (${sign}${whole.format(100 * Math.abs(now - before) / before)}%)` : ''
  return `${sign}${format(Math.abs(now - before))}${percent}`
}

export function pointsText(now, before) {
  const points = Math.round(1000 * (now - before)) / 10
  return points ? `${points > 0 ? '+' : '−'}${Math.abs(points)} points` : 'no change'
}
