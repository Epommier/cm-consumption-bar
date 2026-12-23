// Draws the board in the browser. It follows stats.mjs in the same script, so it uses its functions directly.
//   Titles, names, descriptions and models are untrusted: they reach the page only through `named`.
const data = JSON.parse(document.getElementById('data').textContent)
const agentsOf = Map.groupBy(data.subagents, agent => agent.session)
const mainData = agentPart(data, false)
const subagentData = agentPart(data, true)

const PERIODS = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [null, 'All']]
const THEMES = ['system', 'dark', 'light']
const MEASURES = {
  agentTime: { name: 'Agent time', value: sum => sum.agentTime, tick: ms => `${Number((ms / 3600_000).toFixed(2))}h`, unit: 3600_000, text: sum => timeText(sum.agentTime) },
  cost: {
    name: 'Cost', value: sum => sum.cost, tick: usd => `$${tokenText(usd)}`, unit: 1, text: costText,
    note: totals => (totals.unpriced ? 'The bars show the known cost only.' : ''),
  },
  tokens: { name: 'Tokens', value: sum => sum.tokens, tick: tokenText, unit: 1, text: sum => tokenText(sum.tokens) },
}
const orNone = (value, format) => (value === null ? 'none' : format(value))
const rateText = sum => orNone(hitRateOf(sum), percentText)
const peakText = sum => orNone(peakOf(sum), tokenText)
const countMeasure = (name, key) => ({
  name, value: sum => sum[key], tick: count => (Number.isInteger(count) ? whole.format(count) : ''), unit: 1, text: sum => whole.format(sum[key]),
})
// `least` is the height in pixels of a bar for 0, to tell it from no value at all.
const CONTEXT_MEASURES = {
  hitRate: { name: 'Cache hit rate', value: hitRateOf, tick: percentText, unit: 0.01, text: rateText, least: 2, note: () => 'No bar means no usage, not 0%.' },
  peak: { name: 'Peak context', value: peakOf, tick: tokenText, unit: 1, text: peakText, note: () => 'No bar means no usage by a main session.' },
  compactions: countMeasure('Compactions', 'compactions'),
}
const waits = { note: () => 'Elapsed time includes approval waits. Calls that ran at the same time add up.' }
const TOOL_MEASURES = {
  calls: { ...countMeasure('Calls', 'calls'), ...waits },
  errors: { ...countMeasure('Errors', 'errors'), ...waits },
  elapsedMs: { ...MEASURES.agentTime, name: 'Elapsed time', value: sum => sum.elapsedMs, text: sum => timeText(sum.elapsedMs), ...waits },
}
const AGENT_MEASURES = { launches: countMeasure('Launches', 'launches'), ...MEASURES }
// Each tab is built once, then brought up to date on every change, so a control keeps the focus it has.
//   `measure` is what the sidebar counts, when it is not the Overview's, and `source` the data, when it is not all of it.
const TABS = [
  { name: 'Overview', build: overview },
  { name: 'Tools & MCP', build: toolsTab, measure: () => TOOL_MEASURES[state.toolMeasure] },
  { name: 'Agents', build: agentsTab, measure: () => AGENT_MEASURES[state.agentMeasure], source: subagentData },
  { name: 'Efficiency', build: efficiency, measure: () => CONTEXT_MEASURES[state.contextMeasure] },
  { name: 'Limits', build: limitsTab },
]

const state = { tab: TABS[0], project: null, days: 30, measure: 'agentTime', toolMeasure: 'calls', agentMeasure: 'launches', contextMeasure: 'hitRate' }

function make(node, attributes, children) {
  for (const [name, value] of Object.entries(attributes)) if (value !== null) node.setAttribute(name, value)
  node.append(...children)
  return node
}
const el = (tag, attributes = {}, ...children) => make(document.createElement(tag), attributes, children)
const svg = (tag, attributes = {}, ...children) => make(document.createElementNS('http://www.w3.org/2000/svg', tag), attributes, children)
// The one way to show a text of the history: alone in an element that contains its writing direction.
const named = text => el('bdi', { title: text }, text)

const dateText = (ms, style = { month: 'short', day: 'numeric' }) => new Intl.DateTimeFormat('en', style).format(ms)
const LONG_DATE = { month: 'short', day: 'numeric', year: 'numeric' }
const dayText = ms => dateText(ms, { weekday: 'short', ...LONG_DATE })
const timeOfDay = ms => dateText(ms, { ...LONG_DATE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const plural = (count, word) => `${whole.format(count)} ${word}${count === 1 ? '' : 's'}`

function sessionName(session) {
  if (session.title) return [named(session.title)]
  const date = session.firstActivity === null ? '' : `, ${dateText(session.firstActivity, LONG_DATE)}`
  return [named(data.projects[session.project]), date]
}

function button(label, onClick, attributes) {
  const node = el('button', { type: 'button', ...attributes }, label)
  node.addEventListener('click', onClick)
  return node
}

// A group of buttons of which one is chosen. Returns the group and the function that marks the choice.
function choices(label, options, choose) {
  const buttons = options.map(([value, name]) => [value, button(name, () => choose(value))])
  const mark = chosen => {
    for (const [value, node] of buttons) node.setAttribute('aria-pressed', value === chosen)
  }
  return [el('div', { class: 'choices', role: 'group', 'aria-label': label }, ...buttons.map(([, node]) => node)), mark]
}

const table = (caption, heads, rows) => el('table', {},
  el('caption', {}, caption),
  el('thead', {}, el('tr', {}, ...heads.map(head => el('th', { scope: 'col' }, head)))),
  el('tbody', {}, ...rows))

const scrollBox = (label, kind = 'scroll') => el('div', { class: kind, tabindex: 0, role: 'region', 'aria-label': label })
const definitions = (title, rows) => [el('h3', {}, title), el('dl', {}, ...rows.map(([name, ...value]) => el('div', {}, el('dt', {}, name), el('dd', {}, ...value))))]
const section = (title, ...children) => el('section', { class: 'card wide' }, el('h3', {}, title), ...children)
const none = () => el('p', {}, 'None in this period.')

const tooltip = el('div', { class: 'tooltip', role: 'status', hidden: '' })
function showTooltip(target, title, lines) {
  tooltip.replaceChildren(el('div', {}, title), ...lines.map(([name, value], i) => el('div', {}, el(i ? 'span' : 'strong', {}, value), ` ${name}`)))
  tooltip.hidden = false
  const mark = target.getBoundingClientRect()
  const box = tooltip.getBoundingClientRect()
  const left = Math.min(Math.max(8, mark.x + mark.width / 2 - box.width / 2), document.documentElement.clientWidth - box.width - 8)
  tooltip.style.left = `${left}px`
  tooltip.style.top = `${Math.max(8, mark.y - box.height - 8)}px`
}
const hideTooltip = () => { tooltip.hidden = true }

// Lets the arrow keys read a chart value by value. Returns the function that shows one of them.
function readable(node, count, show, hide) {
  let current = null
  const move = index => {
    if (current !== null) hide(current)
    current = index
    if (index === null) hideTooltip()
    else show(index)
  }
  node.addEventListener('pointerleave', () => move(null))
  node.addEventListener('blur', () => move(null))
  node.addEventListener('keydown', event => {
    if (event.key === 'Escape') move(null)
    const last = count - 1
    const next = {
      ArrowLeft: Math.max(0, (current ?? last + 1) - 1), ArrowRight: Math.min(last, (current ?? last - 1) + 1), Home: 0, End: last,
    }[event.key]
    if (next === undefined || !count) return
    event.preventDefault()
    move(next)
  })
  return move
}

// What the cards and the chart of a tab show, from all the data or a part of it.
const viewOf = (source, range) => ({ source, range, totals: totalsOf(source, state.project, range), days: daysOf(source, state.project, range) })

// ---- Sidebar ----

// Its content is built when first opened: years of history hold thousands of sessions and subagents.
function lazyDetails(summary, content) {
  const node = el('details', {}, el('summary', {}, ...summary))
  node.addEventListener('toggle', () => node.append(...content()), { once: true })
  return node
}

function agentItem(agent) {
  const facts = [agent.duration === null ? 'unknown duration' : timeText(agent.duration), agent.outcome === 'unknown' ? 'unknown outcome' : agent.outcome]
  return el('li', {},
    el('div', { class: 'line' }, agent.type ? named(agent.type) : 'Subagent'),
    ...(agent.description ? [el('div', { class: 'line quiet' }, named(agent.description))] : []),
    el('div', { class: 'quiet' }, facts.join(', ')))
}

function sessionItem([index, session]) {
  const agents = [...(agentsOf.get(index) ?? [])].sort((a, b) => a.start - b.start)
  const about = [
    session.lastActivity === null ? 'no activity' : dateText(session.lastActivity, LONG_DATE),
    ...(agents.length ? [plural(agents.length, 'subagent')] : []),
  ]
  const head = [el('div', { class: 'line' }, ...sessionName(session)), el('div', { class: 'quiet' }, about.join(', '))]
  if (!agents.length) return el('li', {}, ...head)
  return el('li', {}, lazyDetails([el('div', { class: 'head' }, ...head)], () => [el('ul', {}, ...agents.map(agentItem))]))
}

function sidebar() {
  const groups = [...Map.groupBy(data.sessions.entries(), ([, session]) => session.project)]
    .map(([project, sessions]) => [project, sessions.sort(([, a], [, b]) => b.lastActivity - a.lastActivity)])
    .sort(([, [[, a]]], [, [[, b]]]) => b.lastActivity - a.lastActivity)
  const filters = new Map()
  const filter = (project, name) => {
    const total = el('span', { class: 'total' })
    const node = button(name, () => change({ project }), { class: 'filter' })
    node.append(total)
    filters.set(project, { node, total })
    return node
  }
  const list = el('ul', {},
    el('li', {}, filter(null, 'All projects')),
    ...groups.map(([project, sessions]) => el('li', {},
      filter(project, named(data.projects[project])),
      lazyDetails([plural(sessions.length, 'session')], () => [el('ul', {}, ...sessions.map(sessionItem))]))))
  const node = el('details', { class: 'projects' }, el('summary', {}, el('h2', {}, 'Projects')), list)
  const isWide = matchMedia('(min-width: 900px)')
  const fit = () => { node.open = isWide.matches }
  isWide.addEventListener('change', fit)
  fit()

  const update = ({ range }) => {
    const { source = data, measure } = state.tab
    const sums = projectTotals(source, range)
    const { text } = measure?.() ?? MEASURES[state.measure]
    for (const [project, { node: choice, total }] of filters) {
      choice.setAttribute('aria-pressed', project === state.project)
      total.textContent = text(project === null ? totalsOf(source, null, range) : sums[project])
    }
  }
  return { node: el('aside', {}, el('h1', {}, 'Consumption board'), node), update }
}

// ---- Overview ----

function trendLine(name, values, format) {
  const points = values.length > 1 ? values : [...values, ...values]
  const known = points.filter(value => value !== null)
  const most = Math.max(...known, 0) || 1
  const last = points.length - 1
  const runs = [] // the line stops where there is no value
  points.forEach((value, i) => {
    if (value === null) return
    if (!i || points[i - 1] === null) runs.push([])
    runs.at(-1).push([i, (1 - value / most).toFixed(4)])
  })
  const label = `${name} per day: ${known.length ? `highest ${format(Math.max(...known))}, latest ${format(known.at(-1))}` : 'no value'}`
  return svg('svg', { class: 'trend', viewBox: `0 0 ${last} 1`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label },
    ...runs.flatMap(run => {
      const [[first, y]] = run
      const ends = run.length > 1 ? run : [[first - 0.3, y], [first + 0.3, y]] // a day alone is a dash
      const line = ends.join(' ')
      return [svg('polygon', { points: `${ends[0][0]},1 ${line} ${ends.at(-1)[0]},1` }), svg('polyline', { points: line })]
    }))
}

const unpricedNote = ({ unpricedModels }) => {
  const tokens = [...unpricedModels.values()].reduce((sum, count) => sum + count, 0)
  return el('p', {}, `Leaves out ${tokenText(tokens)} tokens from models without a price: `,
    ...[...unpricedModels.keys()].flatMap((model, i) => (i ? [', ', named(model)] : [named(model)])), '.')
}

// Returns the function that makes one card. `compare` words the change from the previous period.
function cardMaker({ source, range, totals, days }) {
  const before = range.previous?.isComplete ? totalsOf(source, state.project, range.previous) : null
  return (name, count, format, text, notes = [], compare = changeText) => {
    const [now, then] = [count(totals), before && count(before)]
    const change = !before ? 'No earlier data'
      : now === null || then === null ? 'No usage to compare'
        : `${compare(now, then, format)} vs the previous ${state.days} days`
    return el('section', { class: 'card' },
      el('h3', {}, name),
      el('div', { class: 'value' }, text),
      ...(range.previous ? [el('p', { class: 'change' }, change)] : []),
      trendLine(name, days.map(day => count({ ...day, sessions: day.threads })), format),
      ...notes.map(note => (typeof note === 'string' ? el('p', {}, note) : note)))
  }
}

function cards(view) {
  const { totals } = view
  const card = cardMaker(view)
  return [
    card('Threads', sum => sum.sessions.size, whole.format, whole.format(totals.sessions.size)),
    card('Agent time', sum => sum.agentTime, timeText, timeText(totals.agentTime), ['Every agent added up, so a day can exceed 24 hours']),
    card('Estimated cost', sum => sum.cost, moneyText, costText(totals),
      ['Estimated at list price, not your bill', ...(totals.unpriced ? [unpricedNote(totals)] : [])]),
    card('Tokens', sum => sum.tokens, tokenText, tokenText(totals.tokens), [`Cache reads, not included: ${tokenText(totals.cacheRead)}`]),
  ]
}

const [HEIGHT, TOP, LEFT] = [240, 8, 48] // of a chart and its margins, in pixels
const gridLines = (ticks, y, width, tick) => ticks.flatMap(value => [
  svg('line', { class: value ? 'grid' : 'base', x1: LEFT, x2: width, y1: y(value), y2: y(value) }),
  svg('text', { x: LEFT - 8, y: y(value) + 4, 'text-anchor': 'end' }, tick(value)),
])

// `key` is where the state keeps the chosen one of the measures.
function trendChart(measures, key, about = '') {
  const BOTTOM = 24
  const plot = el('div', { class: 'plot' })
  const [buttons, mark] = choices('Measure', Object.entries(measures).map(([id, { name }]) => [id, name]), id => change({ [key]: id }))
  const title = el('h3')
  const note = el('p')
  const values = scrollBox('Values of the chart')
  let bars = []
  let name = dayText
  let isLong = false

  const draw = () => {
    const width = plot.clientWidth
    if (!width) return
    const { name: measure, value: valueOf, tick, unit, text, least = 0 } = measures[state[key]]
    const most = Math.max(...bars.map(valueOf)) // no value counts as 0 here
    const ticks = ticksOf(most / unit).map(value => value * unit)
    const y = value => HEIGHT - BOTTOM - (HEIGHT - BOTTOM - TOP) * value / ticks.at(-1)
    const band = (width - LEFT) / bars.length
    const thick = Math.max(1, Math.min(24, band - 2))
    const dates = isLong ? LONG_DATE : undefined // weeks can cover several years
    const space = isLong ? 96 : 64
    const every = Math.ceil(space / band)
    const highest = bars.find(bar => valueOf(bar) === most)
    const label = `${measure}, ${plural(bars.length, 'bar')}. ${highest ? `Highest: ${text(highest)}, ${name(highest.start)}` : 'No value'}. The arrow keys read each bar.`

    const marks = bars.map((bar, i) => {
      const x = LEFT + band * i + (band - thick) / 2
      const value = valueOf(bar)
      const height = value === null ? 0 : Math.max(least, y(0) - y(value))
      const round = Math.min(4, thick / 2, height)
      const shape = `M${x},${y(0)}v${round - height}q0,${-round} ${round},${-round}h${thick - 2 * round}q${round},0 ${round},${round}V${y(0)}z`
      const node = svg('g', { class: 'bar' }, svg('rect', { x: LEFT + band * i, y: TOP, width: band, height: y(0) - TOP }))
      if (height) node.append(svg('path', { d: shape }))
      return node
    })
    const show = index => {
      marks[index].classList.add('current')
      const others = Object.keys(measures).filter(id => id !== state[key])
      showTooltip(marks[index], name(bars[index].start), [state[key], ...others].map(id => [measures[id].name.toLowerCase(), measures[id].text(bars[index])]))
    }
    const node = svg('svg', { width, height: HEIGHT, role: 'img', 'aria-label': label, tabindex: 0 },
      ...gridLines(ticks, y, width, tick),
      ...marks,
      ...bars.flatMap((bar, i) => {
        const x = LEFT + band * (i + 0.5)
        return i % every || x > width - space / 2 + 8 ? [] : [svg('text', { x, y: HEIGHT - 6, 'text-anchor': 'middle' }, dateText(bar.start, dates))]
      }))
    const move = readable(node, marks.length, show, index => marks[index].classList.remove('current'))
    marks.forEach((bar, i) => bar.addEventListener('pointerenter', () => move(i)))
    hideTooltip()
    plot.replaceChildren(node)
  }
  new ResizeObserver(draw).observe(plot)

  const update = ({ days, totals }) => {
    bars = barsOf(days)
    isLong = isWeekly(days)
    name = isLong ? ms => `week of ${dateText(ms, LONG_DATE)}` : dayText
    const measure = measures[state[key]]
    mark(state[key])
    title.textContent = `${measure.name} per ${isLong ? 'week' : 'day'}${about}`
    note.textContent = measure.note?.(totals) ?? ''
    values.replaceChildren(table(title.textContent, [isLong ? 'Week' : 'Day', 'Threads', ...Object.values(measures).map(({ name: head }) => head)],
      bars.toReversed().map(bar => el('tr', {},
        el('th', { scope: 'row' }, name(bar.start)),
        ...[whole.format(bar.threads.size), ...Object.values(measures).map(({ text }) => text(bar))].map(value => el('td', { class: 'number' }, value))))))
    draw()
  }
  const node = el('section', { class: 'card wide' }, el('div', { class: 'top' }, title, buttons), plot, note,
    el('details', {}, el('summary', {}, 'Show the values as a table'), values))
  return { node, update }
}

// A cell that carries its own label, for narrow screens where the table has no head.
const cell = (label, ...value) => el('td', { class: 'number', 'data-label': label }, ...value)

function threadTable() {
  const search = el('input', { type: 'search', placeholder: 'Search title or project', 'aria-label': 'Search threads by title or project' })
  const count = el('p', { role: 'status' })
  const scroll = scrollBox('Threads', 'scroll threads')
  let threads = []

  const draw = () => {
    const wanted = search.value.trim().toLowerCase()
    const found = threads.filter(({ session }) => {
      const { title, project } = data.sessions[session]
      return [title ?? '', data.projects[project]].some(text => text.toLowerCase().includes(wanted))
    })
    count.textContent = wanted ? `${whole.format(found.length)} of ${plural(threads.length, 'thread')}` : plural(threads.length, 'thread')
    scroll.replaceChildren(table('Threads active in the period, most recent first', ['Title', 'Project', 'Last activity', 'Agent time', 'Cost', 'Tokens'],
      found.map(sum => {
        const session = data.sessions[sum.session]
        return el('tr', {},
          el('th', { scope: 'row' }, ...sessionName(session)), el('td', {}, named(data.projects[session.project])),
          el('td', {}, timeOfDay(sum.last)), cell('Agent time', timeText(sum.agentTime)), cell('Cost', costText(sum)), cell('Tokens', tokenText(sum.tokens)))
      })))
  }
  search.addEventListener('input', draw)

  const update = ({ totals }) => {
    threads = [...totals.sessions.values()].sort((a, b) => b.last - a.last)
    draw()
  }
  return { node: el('section', { class: 'card wide' }, el('div', { class: 'top' }, el('h3', {}, 'Threads'), search), count, scroll), update }
}

function heatmap({ range }) {
  const days = heatmapOf(data, state.project, range)
  const hours = ({ agentTime }) => {
    const value = agentTime / 3600_000
    return value && value < 0.1 ? '<.1' : value < 9.95 ? String(Number(value.toFixed(1))) : whole.format(value)
  }
  const cell = day => {
    if (!day) return el('td')
    const node = el('td', { class: `day level${day.level}${day.isInPeriod ? '' : ' outside'}` }, hours(day))
    node.addEventListener('pointerenter', () => showTooltip(node, dayText(day.start), [['agent time', timeText(day.agentTime)]]))
    node.addEventListener('pointerleave', hideTooltip)
    return node
  }
  const mondays = days.filter((_, i) => i % 7 === 0)
  const rows = [0, 1, 2, 3, 4, 5, 6].map(weekday => el('tr', {},
    el('th', { scope: 'row' }, dateText(days[weekday].start, { weekday: 'short' })),
    ...mondays.map((_, week) => cell(days[7 * week + weekday]))))
  const heads = mondays.map(({ start }, i) => (i % 3 ? el('span', { class: 'hidden' }, dateText(start)) : dateText(start)))
  return [
    el('h3', {}, 'Agent hours per day, last 12 weeks'),
    el('div', { class: 'heatmap' }, table('Agent hours per day, one column per week from Monday', [el('span', { class: 'hidden' }, 'Day'), ...heads], rows)),
    el('p', {}, el('span', { class: 'day outside key' }), ' Dashed border: outside the chosen period'),
  ]
}

function facts({ days, totals }) {
  const found = factsOf(days, totals)
  const none = 'none'
  const thread = (sum, text) => (sum ? [text(sum), el('div', { class: 'line quiet' }, ...sessionName(data.sessions[sum.session]))] : [none])
  const rows = [
    ['Active days', `${whole.format(found.activeDays)} of ${whole.format(days.length)}`],
    ['Current streak', plural(found.currentStreak, 'day')],
    ['Longest streak', plural(found.longestStreak, 'day')],
    ['Busiest day', ...(found.busiestDay ? [timeText(found.busiestDay.agentTime), el('div', { class: 'quiet' }, dayText(found.busiestDay.start))] : [none])],
    ['Longest thread', ...thread(found.longestThread, sum => timeText(sum.agentTime))],
    ['Most expensive thread', ...(!found.costliestThread && totals.unpriced ? ['unknown'] : thread(found.costliestThread, costText))],
  ]
  return definitions('Streaks and facts', rows)
}

function about({ totals }) {
  const { lines, files } = data.unreadable
  const { sessions, own, estimate } = ownCostOf(data, totals)
  const gap = own - estimate.cost
  const comparison = sessions
    ? `Claude Code keeps its own cost total for ${plural(sessions, 'thread')} in view: ${moneyText(own)}. This board's estimate for the same whole threads, whatever the period: ${costText(estimate)}. `
      + (estimate.priced ? `Gap: Claude Code's total is ${moneyText(Math.abs(gap))} ${gap < 0 ? 'lower' : 'higher'}${estimate.unpriced ? ', before the unknown part' : ''}. ` : 'Gap: unknown. ')
      + 'Its totals skip runs that ended without saving their cost, count the beginning of a forked session twice, and include a few requests missing from the transcripts.'
    : 'Claude Code saved no cost total of its own for the threads in view.'
  const rows = [
    ['History', data.firstActivity === null ? 'No activity saved yet.' : `Starts on ${dateText(data.firstActivity, LONG_DATE)}, the oldest activity found.`],
    ['Not readable', `${plural(lines, 'line')} and ${plural(files, 'file')} could not be read, so what they held is missing here.`],
    ['Agent time', 'Adds every agent, main sessions and subagents, even when they work at the same time. A day can exceed 24 hours. Pauses over 30 minutes are left out.'],
    ['Tokens', 'Input, output and cache writes. Cache reads are shown apart.'],
    ['Cost', "Estimated at list price, not your bill. Today's prices apply to the whole history."],
    ["Claude Code's own total", comparison],
  ]
  return definitions('About these numbers', rows)
}

function overview() {
  const cardRow = el('div', { class: 'cards' })
  const chart = trendChart(MEASURES, 'measure')
  const heat = el('section', { class: 'card' })
  const factList = el('section', { class: 'card facts' })
  const threads = threadTable()
  const aboutList = el('section', { class: 'card wide about' })
  const update = view => {
    cardRow.replaceChildren(...cards(view))
    chart.update(view)
    heat.replaceChildren(...heatmap(view))
    factList.replaceChildren(...facts(view))
    threads.update(view)
    aboutList.replaceChildren(...about(view))
  }
  return { node: el('div', { class: 'sections' }, cardRow, chart.node, heat, factList, threads.node, aboutList), update }
}

// ---- Tools & MCP ----

const ELAPSED = 'Elapsed, incl. approval waits'
const COST_NOTE = 'Estimated at list price, not your bill'
const OVERLAP = `${COST_NOTE}. Servers, skills and plugins overlap, because one reply can carry a label of each: never add them together.`
const perCall = sum => orNone(sum.calls ? sum.elapsedMs / sum.calls : null, shortTimeText)

// Each column is [head, text of a row].
function namedTable(caption, heads, rows, nameOf = row => named(row.name)) {
  const [first, ...columns] = heads
  return table(caption, [first, ...columns.map(([head]) => head)], rows.map(row => el('tr', {},
    el('th', { scope: 'row' }, nameOf(row)), ...columns.map(([head, text]) => cell(head, text(row))))))
}
const CALL_COLUMNS = [
  ['Calls', sum => whole.format(sum.calls)], ['Errors', sum => whole.format(sum.errors)], ['Denials', sum => countText(denialsOf(sum))],
  [ELAPSED, sum => timeText(sum.elapsedMs)], ['Per call', perCall],
]
const LABEL_COLUMNS = [['Tokens', sum => tokenText(sum.tokens)], ['Cache reads', sum => tokenText(sum.cacheRead)], ['Cost', costText]]
const [TOKENS, , COST] = LABEL_COLUMNS
// A server can be known from its calls only, or from its labels only.
const noneUnless = (isKnown, columns) => columns.map(([head, text]) => [head, sum => (isKnown(sum) ? text(sum) : 'none')])
const SERVER_COLUMNS = [...noneUnless(sum => sum.calls, CALL_COLUMNS), ...noneUnless(sum => sum.priced + sum.unpriced, [TOKENS, COST])]

function toolCards(view) {
  const { totals } = view
  const card = cardMaker(view)
  const denials = denialsOf(totals)
  return [
    card('Calls', sum => sum.calls, whole.format, whole.format(totals.calls), ['By main sessions and subagents']),
    card('Errors', sum => sum.errors, whole.format, whole.format(totals.errors),
      [totals.calls ? `${percentText(totals.errors / totals.calls)} of the calls` : 'No calls']),
    card('Denials', sum => countOf(denialsOf(sum)), whole.format, whole.format(countOf(denials)), [kindsText(denials) || 'No call was denied']),
    card('Elapsed time', sum => sum.elapsedMs, timeText, timeText(totals.elapsedMs), ['Includes approval waits']),
  ]
}

function toolsTab() {
  const cardRow = el('div', { class: 'cards four' })
  const chart = trendChart(TOOL_MEASURES, 'toolMeasure')
  const tools = scrollBox('Tools', 'scroll threads models calls')
  const servers = scrollBox('MCP servers', 'scroll threads models calls servers')
  const labels = [['skill', 'Skills', 'Skill'], ['plugin', 'Plugins', 'Plugin']]
    .map(([kind, title, head]) => ({ kind, title, head, box: scrollBox(title, 'scroll threads models') }))
  const update = view => {
    const chosen = [data, state.project, view.range]
    const fill = (box, caption, heads, rows) => box.replaceChildren(rows.length ? namedTable(caption, heads, rows) : none())
    cardRow.replaceChildren(...toolCards(view))
    chart.update(view)
    fill(tools, 'Tools, most calls first', ['Tool', ...CALL_COLUMNS], toolSums(...chosen))
    fill(servers, 'MCP servers, most calls first', ['Server', ...SERVER_COLUMNS], serverSums(...chosen))
    for (const { kind, title, head, box } of labels) fill(box, `${title}, most expensive first`, [head, ...LABEL_COLUMNS], labelSums(...chosen, kind))
  }
  const node = el('div', { class: 'sections' }, cardRow, chart.node,
    section('Tools', el('p', {}, 'A denied call usually also counts as an error.'), tools),
    section('MCP servers', el('p', {}, OVERLAP), servers),
    ...labels.map(({ title, box }) => section(title, el('p', {}, OVERLAP), box)),
    el('section', { class: 'card wide about' }, ...definitions('About these numbers', [
      ['Elapsed time', 'Runs from the call to its result, so it includes the wait for an approval. Calls that ran at the same time add up.'],
      ['Errors and denials', 'A denied call usually also counts as an error, so the two are not added together.'],
      ['MCP servers', 'Calls are found by the name of the tool, tokens and cost by the label of the reply. "none" means that only the other of the two was found.'],
      ['Tokens and cost', "Follow Claude Code's own labels: the whole reply counts for each label it carries. Tokens are input, output and cache writes. Cache reads are shown apart."],
      ['Prices', "Today's prices apply to the whole history. A model without a price shows \"unknown\"."],
    ])))
  return { node, update }
}

// ---- Agents ----

function agentCards(view, all) {
  const { totals } = view
  const card = cardMaker(view)
  const share = (key, name) => (all[key] ? `${percentText(totals[key] / all[key])} of ${name}` : 'Nothing to share')
  return [
    card('Launches', sum => sum.launches, whole.format, whole.format(totals.launches), ['Subagents started in the period']),
    card('Subagent time', sum => sum.agentTime, timeText, timeText(totals.agentTime), [share('agentTime', 'all agent time')]),
    card('Subagent cost', sum => sum.cost, moneyText, costText(totals),
      [share('cost', 'the known cost'), COST_NOTE, ...(totals.unpriced ? [unpricedNote(totals)] : [])]),
    card('Subagent tokens', sum => sum.tokens, tokenText, tokenText(totals.tokens),
      [share('tokens', 'all tokens'), `Cache reads, not included: ${tokenText(totals.cacheRead)}`]),
  ]
}

function splitTable(main, subagents, all) {
  const share = sum => (sum.priced ? orNone(all.cost ? sum.cost / all.cost : null, percentText) : sum.unpriced ? 'unknown' : 'none')
  const columns = [['Agent time', sum => timeText(sum.agentTime)], ...LABEL_COLUMNS, ['Share of the known cost', share]]
  const result = namedTable('Main sessions and subagents', ['Agents', ...columns],
    [{ ...main, name: 'Main sessions' }, { ...subagents, name: 'Subagents' }, { ...all, name: 'Total' }], row => row.name)
  result.querySelector('tbody').lastChild.className = 'sum'
  return result
}

const TYPE_COLUMNS = [
  ['Launches', sum => whole.format(sum.launches)], ['Other than completed', sum => countText(sum.outcomes)],
  ['Agent time', sum => timeText(sum.agentTime)], ['Average duration', sum => orNone(sum.launches ? sum.duration / sum.launches : null, timeText)],
  TOKENS, COST,
]

function agentsTab() {
  const split = scrollBox('Main sessions and subagents', 'scroll threads models')
  const cardRow = el('div', { class: 'cards' })
  const chart = trendChart(AGENT_MEASURES, 'agentMeasure', ', subagents only')
  const types = scrollBox('Agent types', 'scroll threads models types')
  const update = ({ range, totals }) => {
    const view = viewOf(subagentData, range)
    const rows = agentTypes(data, state.project, range)
    split.replaceChildren(splitTable(totalsOf(mainData, state.project, range), view.totals, totals))
    cardRow.replaceChildren(...agentCards(view, totals))
    chart.update(view)
    types.replaceChildren(rows.length
      ? namedTable('Agent types, most expensive first', ['Type', ...TYPE_COLUMNS], rows, ({ name }) => (name === null ? 'unnamed type' : named(name)))
      : none())
  }
  const node = el('div', { class: 'sections' },
    section('Main sessions and subagents', el('p', {}, `${COST_NOTE}. The total is the one of the Overview.`), split),
    cardRow, chart.node,
    section('Agent types', types),
    el('section', { class: 'card wide about' }, ...definitions('About these numbers', [
      ['Launches', 'A launch counts in the period in which the subagent started. Its average duration covers those launches, whole, without pauses over 30 minutes.'],
      ['Agent time, tokens, cost', 'What happened inside the period, whenever the subagent started. So a type can have tokens and no launch.'],
      ['Other than completed', 'The launches that failed or were stopped or killed, and those whose outcome is unknown, which are not counted as failures.'],
      ['Failed starts', 'An Agent call that never started a subagent is not here: it is an error of the Agent tool, on the Tools & MCP tab.'],
      ['Tokens', 'Input, output and cache writes. Cache reads are shown apart.'],
      ['Cost', "Today's prices apply to the whole history. A model without a price shows \"unknown\"."],
    ])))
  return { node, update }
}

// ---- Efficiency ----

function contextCards(view) {
  const { totals } = view
  const card = cardMaker(view)
  return [
    card('Cache hit rate', hitRateOf, percentText, rateText(totals), ['Cache reads divided by the whole prompt'], pointsText),
    card('Highest peak context', peakOf, tokenText, peakText(totals), ['Largest prompt of a main session, in tokens']),
    card('Compactions', sum => sum.compactions, whole.format, whole.format(totals.compactions), ['In main sessions and subagents']),
  ]
}

function modelTable(totals) {
  const line = (name, sum, share, attributes) => el('tr', attributes,
    el('th', { scope: 'row' }, name), cell('Tokens', tokenText(sum.tokens)), cell('Cache reads', tokenText(sum.cacheRead)),
    cell('Cache hit rate', rateText(sum)), cell('Cost', costText(sum)), cell('Share', share))
  return table('Cost per model, most expensive first', ['Model', 'Tokens', 'Cache reads', 'Cache hit rate', 'Cost', 'Share'], [
    ...modelsOf(totals).map(sum => line(named(sum.model), sum, sum.priced ? orNone(sum.share, percentText) : 'unknown')),
    line('Total', totals, totals.cost ? percentText(1) : totals.unpriced ? 'unknown' : 'none', { class: 'sum' }),
  ])
}

const contextTable = totals => table('Threads by peak context, largest first', ['Title', 'Project', 'Peak context', 'Cache hit rate', 'Compactions', 'Cost'],
  contextsOf(totals).map(sum => {
    const session = data.sessions[sum.session]
    return el('tr', {},
      el('th', { scope: 'row' }, ...sessionName(session)), el('td', {}, named(data.projects[session.project])),
      cell('Peak context', peakText(sum)), cell('Cache hit rate', rateText(sum)), cell('Compactions', whole.format(sum.compactions)), cell('Cost', costText(sum)))
  }))

function compactionTable(compactions) {
  const size = tokens => (tokens === null ? 'unknown' : tokenText(tokens))
  return table('Compactions, most recent first', ['Time', 'Thread', 'Trigger', 'Size before', 'Size after'], compactions.toReversed().map(row => el('tr', {},
    el('th', { scope: 'row' }, timeOfDay(row.time)), el('td', {}, ...sessionName(data.sessions[row.session])),
    el('td', { 'data-label': 'Trigger' }, row.trigger ? named(row.trigger) : 'unknown'),
    cell('Size before', size(row.before)), cell('Size after', size(row.after)))))
}

function efficiency() {
  const cardRow = el('div', { class: 'cards three' })
  const chart = trendChart(CONTEXT_MEASURES, 'contextMeasure')
  const models = scrollBox('Cost per model', 'scroll threads models')
  const contexts = scrollBox('Threads by peak context', 'scroll threads contexts')
  const compactions = scrollBox('Compactions', 'scroll threads compactions')
  const update = view => {
    const { range, totals } = view
    const found = compactionsIn(data, state.project, range)
    cardRow.replaceChildren(...contextCards(view))
    chart.update(view)
    models.replaceChildren(totals.models.size ? modelTable(totals) : none())
    contexts.replaceChildren(totals.sessions.size ? contextTable(totals) : none())
    compactions.replaceChildren(found.length ? compactionTable(found) : none())
  }
  const node = el('div', { class: 'sections' }, cardRow, chart.node,
    section('Cost per model', el('p', {}, 'Estimated at list price, not your bill. The share is of the known cost.'), models),
    section('Threads by peak context', contexts),
    section('Compactions', compactions),
    el('section', { class: 'card wide about' }, ...definitions('About these numbers', [
      ['Cache hit rate', 'Cache reads divided by the whole prompt: input, cache reads and cache writes. Main sessions and subagents both count.'],
      ['Peak context', 'The largest prompt sent by a main session. Subagents have contexts of their own and are left out of it.'],
      ['Compactions', 'A compaction inside a subagent is listed under its thread.'],
      ['Tokens', 'Input, output and cache writes. Cache reads are shown apart.'],
      ['Cost', "Today's prices apply to the whole history. A model without a price shows \"unknown\"."],
    ])))
  return { node, update }
}

// ---- Limits ----

const limitName = name => (name === 'five_hour' ? ['5-hour limit'] : name === 'seven_day' ? ['7-day limit'] : [named(name.replace(/^model:/, '')), ' limit'])
const usedText = ({ percentage }) => percentText(percentage / 100)

function limitChart(limit) {
  const BASE = HEIGHT - 40 // the resets come below, as short marks because a period can hold hundreds, then the dates
  const plot = el('div', { class: 'plot' })
  const figures = el('dl', { class: 'figures' })
  const values = scrollBox('Values per day')
  const elsewhere = el('p')
  let range
  let view

  const draw = () => {
    const width = plot.clientWidth
    if (!width) return
    const { samples, line, resets, highest, top } = view
    const ticks = ticksOf(top)
    const x = time => Number((LEFT + (width - LEFT) * (time - range.start) / (range.end - range.start)).toFixed(1))
    const y = percentage => Number((BASE - (BASE - TOP) * percentage / ticks.at(-1)).toFixed(1))
    const steps = line.map((sample, i) => (sample.isJoined && line[i + 1]
      ? `M${x(sample.time)},${y(sample.percentage)}H${x(line[i + 1].time)}V${y(line[i + 1].percentage)}` : '')).join('')

    const days = Math.round((range.end - range.start) / 86400_000)
    const isLong = days > 120
    const every = Math.ceil((isLong ? 96 : 64) * days / (width - LEFT))
    const starts = Array.from({ length: Math.ceil(days / every) }, (_, i) => dayStart(range.start, i * every))

    // One path for all points and one for all resets: thousands of elements would be slow.
    const cursor = svg('g', { class: 'cursor', hidden: '' }, svg('line', { y1: TOP, y2: BASE + 16 }), svg('circle', { r: 5 }))
    const stops = [...samples, ...resets.map(time => ({ time, isReset: true }))].sort((a, b) => a.time - b.time)
    const label = `${plural(samples.length, 'sample')}, ${plural(resets.length, 'reset')}. ${highest ? `Highest: ${usedText(highest)}, ${timeOfDay(highest.time)}. ` : ''}The arrow keys read each of them.`
    const node = svg('svg', { width, height: HEIGHT, role: 'img', 'aria-label': label, tabindex: 0 },
      ...gridLines(ticks, y, width, value => `${value}%`),
      ...starts.map(time => [x(time), time]).filter(([at]) => at <= width - (isLong ? 40 : 24))
        .map(([at, time]) => svg('text', { x: at, y: HEIGHT - 6, 'text-anchor': 'middle' }, dateText(time, isLong ? LONG_DATE : undefined))),
      svg('path', { class: 'reset', d: resets.map(time => `M${x(time)},${BASE + 4}v12`).join('') }),
      svg('path', { class: 'steps', d: steps }),
      svg('path', { class: 'points', d: samples.map(sample => `M${x(sample.time)},${y(sample.percentage)}h0`).join('') }),
      cursor)
    const show = index => {
      const { time, isReset, resetTime } = stops[index]
      const [mark, dot] = cursor.children
      mark.setAttribute('x1', x(time))
      mark.setAttribute('x2', x(time))
      dot.setAttribute('cx', x(time))
      dot.setAttribute('cy', isReset ? BASE + 10 : y(stops[index].percentage))
      cursor.removeAttribute('hidden')
      showTooltip(cursor, timeOfDay(time), isReset
        ? [['of this limit', 'Reset']]
        : [['used', usedText(stops[index])], ...(resetTime === null ? [] : [['next reset', timeOfDay(resetTime)]])])
    }
    const move = readable(node, stops.length, show, () => cursor.setAttribute('hidden', ''))
    // The nearest reset when pointing at their marks, the nearest sample anywhere else.
    node.addEventListener('pointermove', event => {
      const box = node.getBoundingClientRect()
      const isLow = event.clientY - box.y > BASE + 2
      let nearest = null
      let least = Infinity
      stops.forEach(({ time, isReset = false }, i) => {
        const distance = Math.abs(x(time) - (event.clientX - box.x))
        if (isReset !== isLow || distance >= least) return
        nearest = i
        least = distance
      })
      move(nearest)
    })
    hideTooltip()
    plot.replaceChildren(node)
  }
  new ResizeObserver(draw).observe(plot)

  const update = next => {
    range = next
    view = limitIn(limit, range)
    const { highest, last, resets, resetsElsewhere, days } = view
    const at = sample => [usedText(sample), el('div', { class: 'quiet' }, timeOfDay(sample.time))]
    const rows = [['Highest in the period', ...(highest ? at(highest) : ['No sample'])], ['Last recorded', ...at(last)], ['Resets in the period', whole.format(resets.length)]]
    figures.replaceChildren(...rows.map(([name, ...value]) => el('div', {}, el('dt', {}, name), el('dd', {}, ...value))))
    const clock = time => dateText(time, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    values.replaceChildren(table('Values per day', ['Day', 'Highest', 'Last', 'Resets'], days.toReversed().map(day => el('tr', {},
      el('th', { scope: 'row' }, dayText(day.start)),
      ...[percentText(day.highest / 100), percentText(day.last / 100), day.resets.length ? `${day.resets.length} (${day.resets.map(clock).join(', ')})` : '0']
        .map(value => el('td', { class: 'number' }, value))))))
    elsewhere.textContent = resetsElsewhere.length ? `Resets on days without a sample: ${resetsElsewhere.map(timeOfDay).join('; ')}.` : ''
    draw()
  }
  const node = el('section', { class: 'card wide limit' }, el('h3', {}, ...limitName(limit.name)), figures, plot,
    el('details', {}, el('summary', {}, 'Show the values as a table'), values, elsewhere))
  return { node, update }
}

function limitsTab() {
  const charts = limitsOf(data).map(limitChart)
  const key = (name, d, text) => el('li', {}, svg('svg', { width: 28, height: 12, 'aria-hidden': 'true' }, svg('path', { class: name, d })), text)
  const intro = el('section', { class: 'card wide' }, el('h3', {}, 'Plan limits over time'),
    el('p', {}, 'Plan limits belong to the whole account, so the project filter does not apply here.'),
    ...(charts.length ? [
      el('p', {}, `Recording began on ${dateText(data.limits[0].time, LONG_DATE)}.`),
      el('ul', { class: 'legend' },
        key('points', 'M14,6h0', 'Saved value: one is saved each time it changes'),
        key('steps', 'M2,6h24', 'Value unchanged while Claude Code was in use'),
        key('reset', 'M14,0v12', 'Reset'),
        el('li', {}, 'No line: a reset, or over 30 minutes without activity')),
    ] : [el('p', {}, 'Nothing is recorded yet. Recording happens while Claude Code runs with this plugin.')]))
  const update = ({ range }) => {
    for (const chart of charts) chart.update(limitRange(data, range))
  }
  return { node: el('div', { class: 'sections' }, intro, ...charts.map(chart => chart.node)), update }
}

// ---- Frame ----

const side = sidebar()
const heading = el('h2')
const dates = el('p', { role: 'status' })
const [tabs, markTab] = choices('Tabs', TABS.map(tab => [tab, tab.name]), tab => change({ tab }))
const [periods, markPeriod] = choices('Period', PERIODS, days => change({ days }))
const theme = button('Theme: system', () => {
  const next = THEMES[(THEMES.findIndex(name => theme.textContent.endsWith(name)) + 1) % THEMES.length]
  theme.textContent = `Theme: ${next}`
  document.documentElement.style.colorScheme = next === 'system' ? '' : next
}, { class: 'theme' })
const content = el('div')
const built = new Map()

function change(next) {
  Object.assign(state, next)
  hideTooltip()
  const range = periodOf(data, state.days)
  const view = viewOf(data, range)
  heading.replaceChildren(state.project === null ? 'All projects' : named(data.projects[state.project]))
  dates.textContent = `${dateText(range.start, LONG_DATE)} to ${dateText(data.builtAt, LONG_DATE)}. Built on ${timeOfDay(data.builtAt)}.`
  markTab(state.tab)
  markPeriod(state.days)
  side.update(view)
  if (!built.has(state.tab)) built.set(state.tab, state.tab.build())
  const { node, update } = built.get(state.tab)
  if (content.firstChild !== node) content.replaceChildren(node)
  update(view)
}

document.body.append(
  side.node,
  el('main', {}, el('header', {}, el('div', {}, heading, dates), theme), el('div', { class: 'filters' }, tabs, periods), content),
  tooltip)
change({})
