// Draws the board in the browser. It follows stats.mjs in the same script, so it uses its functions directly.
//   Titles, names, descriptions and models are untrusted: they reach the page only through `named`.
const data = JSON.parse(document.getElementById('data').textContent)
const limits = limitsOf(data)

const PERIODS = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [null, 'All']]
const THEMES = ['system', 'dark', 'light']
const MEASURES = {
  agentTime: {
    name: 'Agent time', value: sum => sum.agentTime, tick: ms => `${Number((ms / 3600_000).toFixed(2))}h`, unit: 3600_000, text: sum => timeText(sum.agentTime),
    note: () => 'Agents that work at the same time add up, so a day can exceed 24 hours.',
  },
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
// `least` is the height in pixels of a bar for 0, to tell it from no value at all. `isEven` leaves the highest bar unmarked.
const CONTEXT_MEASURES = {
  hitRate: { name: 'Cache hit rate', value: hitRateOf, tick: percentText, unit: 0.01, text: rateText, least: 2, isEven: true, note: () => 'No bar means no usage, not 0%.' },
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
// Each view is built once, then brought up to date on every change, so a control keeps the focus it has.
//   `figure` is its key number in the menu.
const VIEWS = [
  { name: 'Overview', build: overview, figure: ({ totals }) => timeText(totals.agentTime) },
  { name: 'Tools & MCP', build: toolsView, figure: ({ totals }) => plural(totals.calls, 'call') },
  { name: 'Agents', build: agentsView, figure: ({ totals }) => plural(totals.launches, 'launch', 'launches') },
  { name: 'Efficiency', build: efficiency, figure: ({ totals }) => orNone(hitRateOf(totals), rate => `${percentText(rate)} cached`) },
  { name: 'Limits', title: 'Plan limits', build: limitsView, figure: limitFigure },
]
const [OVERVIEW] = VIEWS
const LIMITS = VIEWS.at(-1)

// A project and a thread are positions in the data, or null for all of them.
const state = { view: OVERVIEW, project: null, thread: null, days: 30, measure: 'agentTime', toolMeasure: 'calls', agentMeasure: 'launches', contextMeasure: 'hitRate' }
const pickProject = project => change({ project, thread: null })
const pickThread = thread => change({ view: OVERVIEW, project: data.sessions[thread].project, thread })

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
// The year only when it is not the one of the build.
const nearDate = (ms, style) => dateText(ms, {
  month: 'short', day: 'numeric', year: new Date(ms).getFullYear() === new Date(data.builtAt).getFullYear() ? undefined : 'numeric', ...style,
})
const timeOfDay = ms => nearDate(ms, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const plural = (count, word, words = `${word}s`) => `${whole.format(count)} ${count === 1 ? word : words}`

function sessionName(session) {
  if (session.title) return [named(session.title)]
  const date = session.firstActivity === null ? '' : `, ${dateText(session.firstActivity, LONG_DATE)}`
  return [named(data.projects[session.project]), date]
}

function button(label, onClick, attributes) {
  const node = el('button', { type: 'button', ...attributes }, ...[label].flat())
  node.addEventListener('click', onClick)
  return node
}
const threadLink = session => button(sessionName(data.sessions[session]), () => pickThread(session), { class: 'link' })
const projectLink = session => {
  const { project } = data.sessions[session]
  return button(named(data.projects[project]), () => pickProject(project), { class: 'link' })
}

// A group of buttons of which one is chosen. Returns the group and the function that marks the choice.
function choices(label, options, choose) {
  const buttons = options.map(([value, name]) => [value, button(name, () => choose(value))])
  const mark = chosen => {
    for (const [value, node] of buttons) node.setAttribute('aria-pressed', value === chosen)
  }
  return [el('div', { class: 'choices', role: 'group', 'aria-label': label }, ...buttons.map(([, node]) => node)), mark]
}

const columnHead = (content, kind = 'number') => el('th', { scope: 'col', class: kind }, content)
const table = (caption, heads, rows, foot = []) => el('table', {},
  el('caption', {}, caption),
  el('thead', {}, el('tr', {}, ...heads)),
  el('tbody', {}, ...rows),
  ...(foot.length ? [el('tfoot', {}, ...foot)] : []))

// Each column is [head, content for a row, kind]. The first one names the row. The others hold numbers, unless their kind is 'text'.
function listTable(caption, columns, rows, foot = []) {
  const [[firstHead, nameOf], ...others] = columns
  const line = row => el('tr', {},
    el('th', { scope: 'row' }, ...[nameOf(row)].flat()),
    ...others.map(([, content, kind = 'number']) => el('td', { class: kind }, ...[content(row)].flat())))
  return table(caption, [columnHead(firstHead, 'text'), ...others.map(([head, , kind]) => columnHead(head, kind))], rows.map(line), foot.map(line))
}

const scrollBox = (label, kind = '') => el('div', { class: `scroll ${kind}`, tabindex: 0, role: 'region', 'aria-label': label })
const fill = (box, caption, columns, rows, foot) => box.replaceChildren(rows.length ? listTable(caption, columns, rows, foot) : none())
const definitions = rows => el('dl', {}, ...rows.map(([name, ...value]) => el('div', {}, el('dt', {}, name), el('dd', {}, ...value))))
const about = rows => [el('h2', {}, 'About these numbers'), definitions(rows)]
const aboutSection = rows => el('section', { class: 'about' }, ...about(rows))
const section = (title, ...children) => el('section', {}, el('h2', {}, title), ...children)
const none = () => el('p', {}, 'None in this period.')

// A bar of which `part` is filled. The page's policy blocks style attributes, not the style object.
function meter(part, kind = '') {
  const node = el('div', { class: `meter ${kind}`, 'aria-hidden': 'true' })
  if (!part) return node
  const filled = el('div')
  filled.style.width = `${100 * part}%`
  node.append(filled)
  return node
}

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

// What the key numbers and the chart of a view show, from all the data or a part of it.
const viewOf = (source, range) => ({ source, range, totals: totalsOf(source, state.project, range), days: daysOf(source, state.project, range) })

// The part of the known cost.
const costShare = (sum, all) => (sum.priced ? orNone(all.cost ? sum.cost / all.cost : null, percentText) : sum.unpriced ? 'unknown' : 'none')

const limitName = name => (name === 'five_hour' ? '5-hour' : name === 'seven_day' ? '7-day' : named(name.replace(/^model:/, '')))
const usedText = ({ percentage }) => percentText(percentage / 100)
// The window of the last value is over, so its percentage no longer holds.
const isReset = ({ resetTime }) => resetTime !== null && resetTime <= data.builtAt

function limitFigure() {
  const limit = limits.find(({ name }) => name === 'seven_day') ?? limits[0]
  if (!limit) return 'none'
  const last = limit.samples.at(-1)
  return isReset(last) ? [limitName(limit.name), ' reset'] : [`${usedText(last)} of `, limitName(limit.name)]
}

// ---- Menu ----

const twoLines = (first, second) => el('span', { class: 'lines' }, el('span', { class: 'line' }, ...first), el('span', { class: 'line quiet' }, ...second))

// The list of projects under the button of the menu. The browser closes it on Escape or a click outside, and gives the focus back.
function picker() {
  const HITS = 6
  const search = el('input', { type: 'text', placeholder: 'Search projects and threads', 'aria-label': 'Search projects and threads', autofocus: '' })
  const list = el('div', { class: 'list' })
  const note = el('p', { role: 'status' })
  const node = el('div', { id: 'picker', class: 'picker', popover: 'auto', role: 'dialog', 'aria-label': 'Choose a project or a thread' }, search, list, note)
  let projects = []
  let all

  const row = (choose, isCurrent, ...content) => button(content, () => {
    node.hidePopover()
    choose()
  }, { 'aria-current': isCurrent })
  const heads = (...names) => el('div', { class: 'heads' }, ...names.map(name => el('span', {}, name)))
  const draw = () => {
    const wanted = search.value.trim().toLowerCase()
    const isFound = text => text.toLowerCase().includes(wanted)
    const found = projects.filter(({ project }) => isFound(data.projects[project]))
    const threads = wanted ? [...data.sessions.entries()].filter(([, { title }]) => isFound(title ?? '')).sort(([, a], [, b]) => b.lastActivity - a.lastActivity) : []
    list.replaceChildren(
      ...(found.length ? [heads('Project', 'Agent time')] : []),
      ...(wanted ? [] : [row(() => pickProject(null), state.project === null, el('strong', {}, 'All projects'), el('span', {}, timeText(all.agentTime)))]),
      ...found.map(({ project, count, agentTime }) => row(() => pickProject(project), project === state.project,
        el('span', { class: 'line' }, named(data.projects[project])), el('span', { class: 'quiet' }, plural(count, 'session')), el('span', {}, timeText(agentTime)))),
      ...(threads.length ? [heads('Thread', 'Cost')] : []),
      ...threads.slice(0, HITS).map(([index, session]) => {
        const sum = all.sessions.get(index)
        return row(() => pickThread(index), index === state.thread,
          twoLines([named(session.title)], [named(data.projects[session.project])]), el('span', { class: sum ? null : 'quiet' }, sum ? costText(sum) : 'not in this period'))
      }))
    list.scrollTop = 0
    const more = threads.length - HITS
    note.textContent = more > 0 ? `${plural(more, 'more thread matches', 'more threads match')}.` : found.length + threads.length ? '' : 'No project or thread matches.'
  }
  search.addEventListener('input', draw)

  const update = (totals, groups, sums) => {
    all = totals
    projects = sums.map(({ agentTime }, project) => ({ project, agentTime, count: groups.get(project)?.length ?? 0 })).sort((a, b) => b.agentTime - a.agentTime)
  }
  const open = anchor => {
    const { left, bottom } = anchor.getBoundingClientRect()
    node.style.setProperty('--left', `${left}px`)
    node.style.setProperty('--top', `${bottom + 12}px`)
    search.value = ''
    draw()
  }
  return { node, update, open }
}

function menu() {
  const [LATEST, COSTLIEST] = [5, 6]
  const choice = picker()
  const arrows = svg('svg', { width: 14, height: 14, viewBox: '0 0 14 14', 'aria-hidden': 'true' }, svg('path', { d: 'M4 5.5L7 2.5l3 3M4 8.5l3 3 3-3' }))
  const scope = el('span', { class: 'lines' })
  const opener = el('button', { type: 'button', class: 'opener', popovertarget: 'picker', 'aria-haspopup': 'dialog' }, scope, arrows)
  choice.node.addEventListener('beforetoggle', event => { if (event.newState === 'open') choice.open(opener) })

  const views = VIEWS.map(view => {
    const figure = el('span', { class: 'figure' })
    return { view, figure, node: button([el('span', {}, view.name), figure], () => change({ view })) }
  })
  const bars = limits.map(({ name, samples }) => {
    const last = samples.at(-1)
    return el('div', { class: 'limitLine' }, el('span', {}, limitName(name)), el('span', {}, isReset(last) ? 'reset' : usedText(last)), meter(isReset(last) ? 0 : last.percentage / 100))
  })
  const title = el('h2')
  const threads = el('div', { class: 'threadList' })

  const update = view => {
    const { all, range } = view
    const { project } = state
    const groups = Map.groupBy(all.sessions.values(), sum => data.sessions[sum.session].project)
    const sums = projectTotals(data, range)
    choice.update(all, groups, sums)
    scope.replaceChildren(
      el('strong', { class: 'line' }, project === null ? 'All projects' : named(data.projects[project])),
      el('span', { class: 'line' }, project === null
        ? `${plural(groups.size, 'project')}, ${timeText(all.agentTime)}`
        : `${plural(groups.get(project)?.length ?? 0, 'session')}, ${timeText(sums[project].agentTime)}`))
    for (const { view: each, figure, node } of views) {
      node.setAttribute('aria-current', each === state.view)
      figure.replaceChildren(...[each.figure(view)].flat())
    }
    title.textContent = project === null ? 'Latest threads' : 'Costliest threads'
    const shown = project === null
      ? [...all.sessions.values()].sort((a, b) => b.last - a.last).slice(0, LATEST)
      : (groups.get(project) ?? []).sort(byCost).slice(0, COSTLIEST)
    threads.replaceChildren(...shown.map(sum => button(
      twoLines(sessionName(data.sessions[sum.session]), [project === null ? timeOfDay(sum.last) : `${costText(sum)}, ${timeOfDay(sum.last)}`]),
      () => pickThread(sum.session), { 'aria-current': sum.session === state.thread })), ...(shown.length ? [] : [el('p', {}, 'No thread to show')]))
  }
  const node = el('aside', {}, el('div', { class: 'menu' },
    el('div', { class: 'scope' }, el('p', { class: 'brand' }, 'Consumption board'), opener, choice.node),
    el('nav', { 'aria-label': 'Views' }, ...views.map(view => view.node)),
    el('section', { class: 'limitLines' }, el('h2', {}, 'Plan limits, whole account'), ...(bars.length ? bars : [el('p', {}, 'No limit recorded yet')])),
    el('section', {}, title, threads)))
  return { node, threads, update }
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
    ...runs.map(run => {
      const [[first, y]] = run
      return svg('polyline', { points: (run.length > 1 ? run : [[first - 0.3, y], [first + 0.3, y]]).join(' ') }) // a day alone is a dash
    }))
}

const unpricedNote = ({ unpricedModels }) => {
  const tokens = [...unpricedModels.values()].reduce((sum, count) => sum + count, 0)
  return el('p', {}, `Leaves out ${tokenText(tokens)} tokens from models without a price: `,
    ...[...unpricedModels.keys()].flatMap((model, i) => (i ? [', ', named(model)] : [named(model)])), '.')
}

// Returns the function that makes one key number. `compare` words the change from the previous period.
function cardMaker({ source, range, totals, days }) {
  const before = range.previous?.isComplete ? totalsOf(source, state.project, range.previous) : null
  return (name, count, format, text, notes = [], compare = changeText) => {
    const [now, then] = [count(totals), before && count(before)]
    const change = now === null || then === null ? 'No usage to compare' : `${compare(now, then, format)} vs the previous ${state.days} days`
    const [known, unknown] = text.split(' + ') // of a cost that is only partly known
    return el('div', { class: 'card' },
      el('h2', {}, name),
      el('strong', {}, known, ...(unknown ? [' ', el('span', {}, `+ ${unknown}`)] : [])),
      ...notes.map(note => (typeof note === 'string' ? el('p', {}, note) : note)),
      ...(before ? [el('p', {}, change)] : []),
      trendLine(name, days.map(day => count({ ...day, sessions: day.threads })), format))
  }
}

function overviewCards(view) {
  const { totals, days } = view
  const card = cardMaker(view)
  const cost = card('Estimated cost', sum => sum.cost, moneyText, costText(totals), ['At list price, not your bill', ...(totals.unpriced ? [unpricedNote(totals)] : [])])
  const time = card('Agent time', sum => sum.agentTime, timeText, timeText(totals.agentTime), ['Every agent added up'])
  const tokens = card('Tokens', sum => sum.tokens, tokenText, tokenText(totals.tokens), [`Cache reads apart: ${tokenText(totals.cacheRead)}`])
  if (state.thread === null) {
    return [cost, time, card('Threads', sum => sum.sessions.size, whole.format, whole.format(totals.sessions.size), [plural(factsOf(days, totals).activeDays, 'active day')]), tokens]
  }
  const [hitRate, peak, compactions] = contextCards(view)
  return [cost, time, tokens, peak, hitRate, compactions]
}

const TOP = 8 // the margin above every chart, in pixels
const gridLines = (ticks, y, left, width, tick) => ticks.flatMap(value => [
  svg('line', { class: value ? 'grid' : 'base', x1: left, x2: width, y1: y(value), y2: y(value) }),
  svg('text', { x: left - 10, y: y(value) + 4, 'text-anchor': 'end' }, tick(value)),
])

// `key` is where the state keeps the chosen one of the measures.
function trendChart(measures, key, about) {
  const [HEIGHT, BOTTOM, LEFT] = [TOP + 220 + 26, 26, 58]
  const plot = el('div', { class: 'plot' })
  const [buttons, mark] = choices('Chart measure', Object.entries(measures).map(([id, { name }]) => [id, name]), id => change({ [key]: id }))
  const title = el('h2')
  const note = el('p')
  const values = scrollBox('Values of the chart', 'small')
  let bars = []
  let name = dayText
  let isLong = false

  const draw = () => {
    const width = plot.clientWidth
    if (!width) return
    const { name: measure, value: valueOf, tick, unit, text, least = 0, isEven } = measures[state[key]]
    const most = Math.max(...bars.map(valueOf)) // no value counts as 0 here
    const ticks = ticksOf(most / unit).map(value => value * unit)
    const y = value => HEIGHT - BOTTOM - (HEIGHT - BOTTOM - TOP) * value / ticks.at(-1)
    const band = (width - LEFT) / bars.length
    const thick = band - Math.min(4, band / 4)
    const dates = isLong ? LONG_DATE : undefined // weeks can cover several years
    const space = isLong ? 96 : 64
    const every = Math.ceil(space / band)
    const highest = bars.find(bar => valueOf(bar) === most)
    const label = `${measure}, ${plural(bars.length, 'bar')}. ${highest ? `Highest: ${text(highest)}, ${name(highest.start)}` : 'No value'}. The arrow keys read each bar.`

    const marks = bars.map((bar, i) => {
      const x = LEFT + band * i + (band - thick) / 2
      const value = valueOf(bar)
      const height = value === null ? 0 : Math.max(least, y(0) - y(value))
      const round = Math.min(3, thick / 2, height)
      const shape = `M${x},${y(0)}v${round - height}q0,${-round} ${round},${-round}h${thick - 2 * round}q${round},0 ${round},${round}V${y(0)}z`
      const node = svg('g', { class: bar === highest && !isEven ? 'bar highest' : 'bar' }, svg('rect', { x: LEFT + band * i, y: TOP, width: band, height: y(0) - TOP }))
      if (height) node.append(svg('path', { d: shape }))
      return node
    })
    const show = index => {
      marks[index].classList.add('current')
      const others = Object.keys(measures).filter(id => id !== state[key])
      showTooltip(marks[index], name(bars[index].start), [state[key], ...others].map(id => [measures[id].name.toLowerCase(), measures[id].text(bars[index])]))
    }
    const node = svg('svg', { width, height: HEIGHT, role: 'img', 'aria-label': label, tabindex: 0 },
      ...gridLines(ticks, y, LEFT, width, tick),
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
    title.textContent = `${measure.name} per ${isLong ? 'week' : 'day'}`
    note.textContent = [about, measure.note?.(totals)].filter(Boolean).join(' ')
    values.replaceChildren(listTable(title.textContent, [
      [isLong ? 'Week' : 'Day', bar => name(bar.start)], ['Threads', bar => whole.format(bar.threads.size)],
      ...Object.values(measures).map(({ name: head, text }) => [head, text]),
    ], bars.toReversed()))
    draw()
  }
  const node = el('section', {}, el('div', { class: 'top' }, title, buttons), plot, note,
    el('details', {}, el('summary', {}, 'Show the values as a table'), values))
  return { node, update }
}

// What a project is of all projects, or a thread of the total cost, in the period.
function shares({ totals, all }) {
  const part = key => [all[key] ? totals[key] / all[key] : 0, orNone(all[key] ? totals[key] / all[key] : null, percentText)]
  const isThread = state.thread !== null
  const rows = isThread
    ? [['Cost', part('cost')[0], costShare(totals, all)]]
    : [['Agent time', ...part('agentTime')], ['Tool calls', ...part('calls')], ['Launches', ...part('launches')]]
  return [
    el('h2', {}, isThread ? 'Share of the total cost' : 'Share of all projects'),
    ...rows.map(([name, size, text]) => el('div', { class: 'share' }, el('span', {}, name), meter(size), el('strong', {}, text))),
    ...(isThread && all.unpriced ? [el('p', {}, 'Of the known cost only.')] : []),
  ]
}

// The key numbers, the chart and the shares, with which every view but Limits begins. `view` can be a part of `scope`.
function firstPart(cards, measures, key, about = '') {
  const cardRow = el('div', { class: 'cards' })
  const chart = trendChart(measures, key, about)
  const shareList = el('section')
  const update = (scope, view = scope) => {
    cardRow.replaceChildren(...cards(view, scope.totals))
    chart.update(view)
    shareList.hidden = state.project === null
    if (!shareList.hidden) shareList.replaceChildren(...shares(scope))
  }
  return { nodes: [cardRow, chart.node, shareList], update }
}

const THREAD_COLUMNS = [['Title', sum => threadLink(sum.session)], ['Project', sum => projectLink(sum.session), 'text']]

function threadTable() {
  const search = el('input', { type: 'search', placeholder: 'Search title or project', 'aria-label': 'Search threads by title or project' })
  const count = el('span', { role: 'status' })
  const scroll = scrollBox('Threads', 'threads')
  const columns = [
    ...THREAD_COLUMNS, ['Last activity', sum => timeOfDay(sum.last), 'text'],
    ['Agent time', sum => timeText(sum.agentTime)], ['Cost', costText], ['Tokens', sum => tokenText(sum.tokens)],
  ]
  let threads = []
  let project = null

  const draw = () => {
    const wanted = search.value.trim().toLowerCase()
    const found = threads.filter(({ session }) => {
      const { title, project: index } = data.sessions[session]
      return [title ?? '', data.projects[index]].some(text => text.toLowerCase().includes(wanted))
    })
    count.textContent = wanted ? `${whole.format(found.length)} of ${whole.format(threads.length)}` : whole.format(threads.length)
    if (found.length || !threads.length) fill(scroll, 'Threads active in the period, most recent first', columns, found)
    else scroll.replaceChildren(el('p', {}, 'No thread matches.'))
  }
  search.addEventListener('input', draw)

  const node = el('section', {}, el('div', { class: 'top' }, el('h2', {}, 'Threads ', count), search), scroll)
  const update = ({ totals }) => {
    node.hidden = state.thread !== null
    if (state.project !== project) search.value = ''
    project = state.project
    threads = [...totals.sessions.values()].sort((a, b) => b.last - a.last)
    draw()
  }
  return { node, update }
}

function heatmap({ source, range }) {
  const days = heatmapOf(source, state.project, range)
  const busiest = largest(days, 'agentTime')
  const hours = ({ agentTime }) => {
    const value = agentTime / 3600_000
    return value && value < 0.1 ? '<.1' : value < 9.95 ? String(Number(value.toFixed(1))) : whole.format(value)
  }
  const cell = day => {
    if (!day) return el('td')
    const node = el('td', { class: `day ${day === busiest ? 'busiest' : `level${Math.min(3, day.level)}`}${day.isInPeriod ? '' : ' outside'}` }, hours(day))
    node.addEventListener('pointerenter', () => showTooltip(node, dayText(day.start), [['agent time', timeText(day.agentTime)]]))
    node.addEventListener('pointerleave', hideTooltip)
    return node
  }
  const mondays = days.filter((_, i) => i % 7 === 0)
  const rows = [0, 1, 2, 3, 4, 5, 6].map(weekday => el('tr', {},
    el('th', { scope: 'row' }, dateText(days[weekday].start, { weekday: 'short' })),
    ...mondays.map((_, week) => cell(days[7 * week + weekday]))))
  const heads = mondays.map(({ start }, i) => columnHead(i % 3 ? el('span', { class: 'hidden' }, dateText(start)) : dateText(start), 'text'))
  return [
    el('h2', {}, 'Agent hours per day, last 12 weeks'),
    el('div', { class: 'heatmap' }, table('Agent hours per day, one column per week from Monday', [columnHead(el('span', { class: 'hidden' }, 'Day'), 'text'), ...heads], rows)),
    el('p', {}, 'Dashed border: outside the chosen period'),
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
    ...(state.thread === null ? [
      ['Longest thread', ...thread(found.longestThread, sum => timeText(sum.agentTime))],
      ['Most expensive thread', ...(!found.costliestThread && totals.unpriced ? ['unknown'] : thread(found.costliestThread, costText))],
    ] : []),
  ]
  return [el('h2', {}, 'Streaks and facts'), definitions(rows)]
}

const TOKENS_ABOUT = ['Tokens', 'Input, output and cache writes. Cache reads are shown apart.']
const COST_ABOUT = ['Cost', 'Estimated at list price, not your bill. Today\'s prices apply to the whole history. A model without a price shows "unknown".']

function aboutOverview({ range, totals }) {
  const { lines, files } = data.unreadable
  const { sessions, own, estimate } = ownCostOf(data, totals)
  const gap = own - estimate.cost
  const comparison = sessions
    ? `Claude Code keeps its own cost total for ${plural(sessions, 'thread')} in view: ${moneyText(own)}. This board's estimate for the same whole threads, whatever the period: ${costText(estimate)}. `
      + (estimate.priced ? `Gap: Claude Code's total is ${moneyText(Math.abs(gap))} ${gap < 0 ? 'lower' : 'higher'}${estimate.unpriced ? ', before the unknown part' : ''}. ` : 'Gap: unknown. ')
      + 'Its totals skip runs that ended without saving their cost, count the beginning of a forked session twice, and include a few requests missing from the transcripts.'
    : 'Claude Code saved no cost total of its own for the threads in view.'
  const rows = [
    ['History', data.firstActivity === null ? 'No activity saved yet.' : `Starts on ${dateText(data.firstActivity, LONG_DATE)}, the oldest activity found.${range.previous?.isComplete ? '' : ' There is no earlier period to compare with.'}`],
    ['Not readable', `${plural(lines, 'line')} and ${plural(files, 'file')} could not be read, so what they held is missing here.`],
    ['Agent time', 'Adds every agent, main sessions and subagents, even when they work at the same time. A day can exceed 24 hours. Pauses over 30 minutes are left out.'],
    TOKENS_ABOUT, COST_ABOUT,
    ["Claude Code's own total", comparison],
  ]
  return about(rows)
}

function overview() {
  const first = firstPart(overviewCards, MEASURES, 'measure')
  const heat = el('section', { class: 'heat' })
  const factList = el('section', { class: 'facts' })
  const threads = threadTable()
  const aboutList = el('section', { class: 'about' })
  const update = view => {
    first.update(view)
    heat.replaceChildren(...heatmap(view))
    factList.replaceChildren(...facts(view))
    threads.update(view)
    aboutList.replaceChildren(...aboutOverview(view))
  }
  return { nodes: [...first.nodes, el('div', { class: 'pair' }, heat, factList), threads.node, aboutList], update }
}

// ---- Tools & MCP ----

const perCall = sum => orNone(sum.calls ? sum.elapsedMs / sum.calls : null, shortTimeText)

function denialCell(sum) {
  const kinds = denialsOf(sum).filter(([, count]) => count)
  if (!kinds.length) return '0'
  const [[only]] = kinds
  return [whole.format(countOf(kinds)), el('div', { class: 'quiet' }, kinds.length > 1 ? kindsText(kinds) : only[0].toUpperCase() + only.slice(1))]
}

const CALL_COLUMNS = [
  ['Calls', sum => whole.format(sum.calls)], ['Errors', sum => whole.format(sum.errors)], ['Denials', denialCell, 'text'],
  ['Elapsed', sum => timeText(sum.elapsedMs)], ['Per call', perCall],
]
const TOKENS = ['Tokens', sum => tokenText(sum.tokens)]
const CACHE_READS = ['Cache reads', sum => tokenText(sum.cacheRead)]
const COST = ['Cost', costText]
// A server can be known from its calls only, or from its labels only.
const noneUnless = (isKnown, columns) => columns.map(([head, content, kind]) => [head, sum => (isKnown(sum) ? content(sum) : 'none'), kind])
const SERVER_COLUMNS = [...noneUnless(sum => sum.calls, CALL_COLUMNS), ...noneUnless(sum => sum.priced + sum.unpriced, [TOKENS, COST])]

// The cost with a bar that compares it with the highest one of the rows.
function costBars(rows) {
  const most = Math.max(...rows.map(sum => sum.cost))
  return ['Cost', sum => el('div', { class: 'cost' }, ...(sum.priced && !sum.isTotal ? [meter(most && sum.cost / most)] : []), el('span', {}, costText(sum)))]
}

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

function toolsView() {
  const first = firstPart(toolCards, TOOL_MEASURES, 'toolMeasure')
  const tools = scrollBox('Tools', 'tools')
  const servers = scrollBox('MCP servers', 'servers')
  const labels = [['skill', 'Skills', 'Skill'], ['plugin', 'Plugins', 'Plugin']]
    .map(([kind, title, head]) => ({ kind, title, head, box: scrollBox(title, 'small labels') }))
  const nameColumn = head => [head, sum => named(sum.name)]
  const update = view => {
    const chosen = [view.source, state.project, view.range]
    first.update(view)
    fill(tools, 'Tools, most calls first', [nameColumn('Tool'), ...CALL_COLUMNS], toolSums(...chosen))
    fill(servers, 'MCP servers, most calls first', [nameColumn('Server'), ...SERVER_COLUMNS], serverSums(...chosen))
    for (const { kind, title, head, box } of labels) {
      const rows = labelSums(...chosen, kind)
      fill(box, `${title}, most expensive first`, [nameColumn(head), TOKENS, CACHE_READS, costBars(rows)], rows)
    }
  }
  const nodes = [...first.nodes,
    section('Tools', el('p', {}, 'A denied call usually also counts as an error. Elapsed time includes approval waits.'), tools),
    section('MCP servers', el('p', {}, 'Servers, skills and plugins overlap, because one reply can carry a label of each: never add them together.'), servers),
    el('div', { class: 'pair' }, ...labels.map(({ title, box }) => section(title, box))),
    aboutSection([
      ['Elapsed time', 'Runs from the call to its result, so it includes the wait for an approval. Calls that ran at the same time add up.'],
      ['Errors and denials', 'A denied call usually also counts as an error, so the two are not added together.'],
      ['MCP servers', 'Calls are found by the name of the tool, tokens and cost by the label of the reply. "none" means that only the other of the two was found.'],
      ['Tokens and cost', "Follow Claude Code's own labels: the whole reply counts for each label it carries. Tokens are input, output and cache writes. Cache reads are shown apart."],
      COST_ABOUT,
    ])]
  return { nodes, update }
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
      [share('cost', 'the known cost'), ...(totals.unpriced ? [unpricedNote(totals)] : [])]),
    card('Subagent tokens', sum => sum.tokens, tokenText, tokenText(totals.tokens),
      [share('tokens', 'all tokens'), `Cache reads apart: ${tokenText(totals.cacheRead)}`]),
  ]
}

// The bar of the known cost, without the side that has none.
function splitBar(rows, all) {
  const parts = rows.filter(sum => sum.cost).map(sum => {
    const part = el('div', { class: sum.kind }, `${sum.name} ${costShare(sum, all)}`)
    part.style.flexGrow = sum.cost / all.cost
    return part
  })
  const label = `${parts.map(part => part.textContent).join(', ')} of the ${all.unpriced ? 'known ' : ''}cost`
  return parts.length ? [el('div', { class: 'split', role: 'img', 'aria-label': label }, ...parts)] : []
}

const typeName = type => (type ? named(type) : 'unnamed type')
const TYPE_COLUMNS = [
  ['Type', sum => typeName(sum.name)], ['Launches', sum => whole.format(sum.launches)], ['Not completed', sum => kindsText(sum.outcomes) || '0'],
  ['Agent time', sum => timeText(sum.agentTime)], ['Average', sum => orNone(sum.launches ? sum.duration / sum.launches : null, timeText)], TOKENS,
]
const SUBAGENT_COLUMNS = [
  ['Type', agent => typeName(agent.type)], ['Description', agent => (agent.description ? named(agent.description) : 'none'), 'text'],
  ['Start', agent => (agent.start === null ? 'unknown' : timeOfDay(agent.start)), 'text'],
  ['Duration', agent => (agent.duration === null ? 'unknown' : timeText(agent.duration))], ['Outcome', agent => agent.outcome, 'text'],
]

function agentsView() {
  const first = firstPart(agentCards, AGENT_MEASURES, 'agentMeasure', 'Subagents only.')
  const splitPart = el('div')
  const split = scrollBox('Main sessions and subagents', 'splitTable')
  const types = scrollBox('Agent types', 'types')
  const agents = scrollBox('Subagents', 'subagents')
  const agentSection = section('Subagents', agents)
  const update = scope => {
    const { source, range, totals } = scope
    const view = viewOf(agentPart(source, true), range)
    first.update(scope, view)
    const sides = [
      { ...totalsOf(agentPart(source, false), state.project, range), name: 'Main sessions', kind: 'main' }, { ...view.totals, name: 'Subagents', kind: 'sub' },
    ]
    splitPart.replaceChildren(...splitBar(sides, totals))
    fill(split, 'Main sessions and subagents',
      [['Agents', sum => sum.name], ['Agent time', sum => timeText(sum.agentTime)], TOKENS, CACHE_READS, COST, ['Share of cost', sum => costShare(sum, totals)]],
      sides, [{ ...totals, name: 'Total' }])
    const rows = agentTypes(source, state.project, range)
    fill(types, 'Agent types, most expensive first', [...TYPE_COLUMNS, costBars(rows)], rows)
    agentSection.hidden = state.thread === null
    // One without any saved activity has no start, so no period can leave it out.
    fill(agents, 'Subagents started in the period, oldest first', SUBAGENT_COLUMNS, source.subagents
      .filter(({ session, start }) => session === state.thread && (start === null || (start >= range.start && start < range.end)))
      .sort((a, b) => a.start - b.start))
  }
  const nodes = [...first.nodes,
    section('Main sessions and subagents', el('p', {}, 'Estimated at list price, not your bill. The shares are of the known cost.'), splitPart, split),
    section('Agent types', types),
    agentSection,
    aboutSection([
      ['Launches', 'A launch counts in the period in which the subagent started. Its average duration covers those launches, whole, without pauses over 30 minutes.'],
      ['Agent time, tokens, cost', 'What happened inside the period, whenever the subagent started. So a type can have tokens and no launch.'],
      ['Not completed', 'The launches that failed or were stopped or killed, and those whose outcome is unknown, which are not counted as failures.'],
      ['Failed starts', 'An Agent call that never started a subagent is not here: it is an error of the Agent tool, in Tools & MCP.'],
      TOKENS_ABOUT, COST_ABOUT,
    ])]
  return { nodes, update }
}

// ---- Efficiency ----

function contextCards(view) {
  const { totals } = view
  const card = cardMaker(view)
  return [
    card('Cache hit rate', hitRateOf, percentText, rateText(totals), ['Cache reads divided by the whole prompt'], pointsText),
    card(state.thread === null ? 'Highest peak context' : 'Peak context', peakOf, tokenText, peakText(totals), ['Largest prompt of a main session']),
    card('Compactions', sum => sum.compactions, whole.format, whole.format(totals.compactions), ['In main sessions and subagents']),
  ]
}

const MODEL_COLUMNS = [['Model', sum => (sum.isTotal ? 'Total' : named(sum.model))], TOKENS, CACHE_READS, ['Cache hit rate', rateText]]
const CONTEXT_COLUMNS = [...THREAD_COLUMNS, ['Peak context', peakText], ['Cache hit rate', rateText], ['Compactions', sum => whole.format(sum.compactions)], COST]
const sizeText = tokens => (tokens === null ? 'unknown' : tokenText(tokens))
const COMPACTION_COLUMNS = [
  ['Time', row => timeOfDay(row.time)], ['Thread', row => sessionName(data.sessions[row.session]), 'text'],
  ['Trigger', row => (row.trigger ? named(row.trigger) : 'unknown'), 'text'], ['Before', row => sizeText(row.before)], ['After', row => sizeText(row.after)],
  ['Freed', ({ before, after }) => (before && after !== null ? `${Math.round(100 * (1 - after / before))}%` : 'unknown')],
]

function efficiency() {
  const first = firstPart(contextCards, CONTEXT_MEASURES, 'contextMeasure')
  const models = scrollBox('Cost per model', 'models')
  const contexts = scrollBox('Threads by peak context', 'threads')
  const contextSection = section('Threads by peak context', contexts)
  const compactions = scrollBox('Compactions', 'compactions')
  const update = view => {
    const { source, range, totals } = view
    const rows = modelsOf(totals)
    first.update(view)
    fill(models, 'Cost per model, most expensive first', [...MODEL_COLUMNS, costBars(rows), ['Share', sum => costShare(sum, totals)]], rows, [{ ...totals, isTotal: true }])
    contextSection.hidden = state.thread !== null
    fill(contexts, 'Threads by peak context, largest first', CONTEXT_COLUMNS, contextsOf(totals))
    fill(compactions, 'Compactions, most recent first', COMPACTION_COLUMNS, compactionsIn(source, state.project, range).toReversed())
  }
  const nodes = [...first.nodes,
    section('Cost per model', el('p', {}, 'Estimated at list price, not your bill. The share is of the known cost.'), models),
    contextSection,
    section('Compactions', compactions),
    aboutSection([
      ['Cache hit rate', 'Cache reads divided by the whole prompt: input, cache reads and cache writes. Main sessions and subagents both count.'],
      ['Peak context', 'The largest prompt sent by a main session. Subagents have contexts of their own and are left out of it.'],
      ['Compactions', 'A compaction inside a subagent is listed under its thread.'],
      TOKENS_ABOUT, COST_ABOUT,
    ])]
  return { nodes, update }
}

// ---- Limits ----

function limitChart(limit) {
  const BASE = TOP + 150
  const HEIGHT = BASE + 40 // the resets come below, as short marks because a period can hold hundreds, then the dates
  const LEFT = 44
  const last = limit.samples.at(-1)
  const isOver = isReset(last)
  const plot = el('div', { class: 'plot' })
  const figures = el('div')
  const values = scrollBox('Values per day', 'small')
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
    const stops = [...samples, ...resets.map(time => ({ time, isMark: true }))].sort((a, b) => a.time - b.time)
    const label = `${plural(samples.length, 'sample')}, ${plural(resets.length, 'reset')}. ${highest ? `Highest: ${usedText(highest)}, ${timeOfDay(highest.time)}. ` : ''}The arrow keys read each of them.`
    const node = svg('svg', { width, height: HEIGHT, role: 'img', 'aria-label': label, tabindex: 0 },
      ...gridLines(ticks, y, LEFT, width, value => `${value}%`),
      ...starts.map(time => [x(time), time]).filter(([at]) => at <= width - (isLong ? 40 : 24))
        .map(([at, time]) => svg('text', { x: at, y: HEIGHT - 6, 'text-anchor': 'middle' }, dateText(time, isLong ? LONG_DATE : undefined))),
      svg('path', { class: 'reset', d: resets.map(time => `M${x(time)},${BASE + 4}v12`).join('') }),
      svg('path', { class: 'steps', d: steps }),
      svg('path', { class: 'points', d: samples.map(sample => `M${x(sample.time)},${y(sample.percentage)}h0`).join('') }),
      cursor)
    const show = index => {
      const { time, isMark, resetTime } = stops[index]
      const [mark, dot] = cursor.children
      mark.setAttribute('x1', x(time))
      mark.setAttribute('x2', x(time))
      dot.setAttribute('cx', x(time))
      dot.setAttribute('cy', isMark ? BASE + 10 : y(stops[index].percentage))
      cursor.removeAttribute('hidden')
      showTooltip(cursor, timeOfDay(time), isMark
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
      stops.forEach(({ time, isMark = false }, i) => {
        const distance = Math.abs(x(time) - (event.clientX - box.x))
        if (isMark !== isLow || distance >= least) return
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
    const { highest, resets, resetsElsewhere, days } = view
    figures.replaceChildren(definitions([
      ['Highest in the period', highest ? usedText(highest) : 'no sample'],
      ['Last recorded', `${isOver ? `${usedText(last)}, ` : ''}${timeOfDay(last.time)}`],
      ['Resets in the period', whole.format(resets.length)],
    ]))
    const clock = time => dateText(time, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    fill(values, 'Values per day', [
      ['Day', day => dayText(day.start)], ['Highest', day => percentText(day.highest / 100)], ['Last', day => percentText(day.last / 100)],
      ['Resets', day => (day.resets.length ? `${day.resets.length} (${day.resets.map(clock).join(', ')})` : '0')],
    ], days.toReversed())
    elsewhere.textContent = resetsElsewhere.length ? `Resets on days without a sample: ${resetsElsewhere.map(timeOfDay).join('; ')}.` : ''
    draw()
  }
  const node = el('section', { class: 'limit' }, el('h2', {}, limitName(limit.name), ' limit'),
    el('div', { class: 'used' }, el('strong', {}, isOver ? 'reset' : usedText(last)), el('span', {}, isOver ? timeOfDay(last.resetTime) : 'used')),
    meter(isOver ? 0 : last.percentage / 100, 'thick'), figures, plot,
    el('details', {}, el('summary', {}, 'Show the values as a table'), values, elsewhere))
  return { node, update }
}

function limitsView() {
  const charts = limits.map(limitChart)
  const nodes = [
    charts.length ? el('div', { class: 'limits' }, ...charts.map(chart => chart.node))
      : el('p', {}, 'Nothing is recorded yet. Recording happens while Claude Code runs with this plugin.'),
    aboutSection([
      ['Whole account', 'Plan limits belong to the whole account, so the project choice does not apply here.'],
      ...(charts.length ? [
        ['Recording', `Began on ${dateText(data.limits[0].time, LONG_DATE)}. A value is saved each time it changes.`],
        ['Reading the charts', 'A line joins values that stayed unchanged while Claude Code was in use. It breaks at a reset, or after 30 minutes without activity. The small marks under a chart are the resets.'],
        ['Reset', '"reset" in place of a percentage means that the limit was reset after its last recorded value, so that value no longer holds.'],
      ] : []),
    ])]
  const update = ({ range }) => {
    for (const chart of charts) chart.update(limitRange(data, range))
  }
  return { nodes, update }
}

// ---- Frame ----

function pageHead() {
  const project = button('', () => change({ thread: null }), { class: 'link' })
  const path = el('nav', { class: 'path', 'aria-label': 'Breadcrumb' },
    button('All projects', () => pickProject(null), { class: 'link' }), el('span', { 'aria-hidden': 'true' }, '/'), project)
  const heading = el('h1', { tabindex: -1 }) // takes the focus when a choice removes the button that had it
  const dates = el('p', { role: 'status' })
  const [periods, mark] = choices('Period', PERIODS, days => change({ days }))
  const theme = button('Theme: system', () => {
    const next = THEMES[(THEMES.findIndex(name => theme.textContent.endsWith(name)) + 1) % THEMES.length]
    theme.textContent = `Theme: ${next}`
    document.documentElement.style.colorScheme = next === 'system' ? '' : next
  }, { class: 'theme' })
  const update = ({ range }) => {
    const { view, thread } = state
    const isAccount = view === LIMITS
    const name = () => (state.project === null ? 'All projects' : named(data.projects[state.project]))
    path.hidden = isAccount || state.project === null
    project.replaceChildren(name())
    heading.replaceChildren(...(isAccount || thread === null ? [view.title ?? view.name] : sessionName(data.sessions[thread])))
    dates.replaceChildren(isAccount ? 'Whole account' : name(), `, ${nearDate(range.start)} to ${dateText(data.builtAt, LONG_DATE)}. Built on ${timeOfDay(data.builtAt)}.`)
    mark(state.days)
  }
  return { node: el('header', {}, el('div', {}, path, heading, dates), el('div', { class: 'controls' }, periods, theme)), heading, update }
}

const side = menu()
const head = pageHead()
const quietThread = el('p')
const content = el('div', { class: 'view' })
const built = new Map()

function change(next) {
  const focused = document.activeElement
  const isInMenu = side.threads.contains(focused)
  Object.assign(state, next)
  hideTooltip()
  const { view, thread } = state
  const range = periodOf(data, state.days)
  const scope = { ...viewOf(thread === null ? data : sessionPart(data, thread), range), all: totalsOf(data, null, range) }
  head.update(scope)
  side.update(scope)
  quietThread.hidden = view === LIMITS || thread === null || scope.totals.sessions.size > 0
  if (!quietThread.hidden) {
    const { lastActivity } = data.sessions[thread]
    quietThread.textContent = `No activity in this period. ${lastActivity === null ? 'No activity of this thread is saved.' : `This thread was last active on ${dateText(lastActivity, LONG_DATE)}.`}`
  }
  if (!built.has(view)) built.set(view, view.build())
  const { nodes, update } = built.get(view)
  if (content.firstChild !== nodes[0]) content.replaceChildren(...nodes)
  update(scope)
  if (!focused.checkVisibility()) ((isInMenu && side.threads.querySelector('[aria-current=true]')) || head.heading).focus()
}

document.body.append(side.node, el('main', {}, head.node, quietThread, content), tooltip)
change({})
