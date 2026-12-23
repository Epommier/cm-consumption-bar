// Refreshes the saved history, turns it into a page and opens it: node mods/consumption-bar/board/board.mjs
//   The user reads standard output only. An error message could quote the history, so none is shown.
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { openInBrowser } from './open.mjs'
import { boardPage } from './page.mjs'
import { PRICES } from './prices.mjs'

const SCAN = fileURLToPath(new URL('../history/scan.mjs', import.meta.url))

const printable = path => path.replace(/\p{Cc}/gu, '')
const codeOf = err => [err?.code ?? 'unexpected error', err?.errcode].filter(Boolean).join(' ')

// Renamed into place, so the page is never half-written and a link there is replaced, not followed.
function save(folder, page) {
  const file = join(folder, 'board.html')
  const draft = join(folder, `board-${randomUUID()}.tmp`)
  try {
    writeFileSync(draft, page, { flag: 'wx', mode: 0o600 })
    renameSync(draft, file)
  } catch (err) {
    rmSync(draft, { force: true })
    throw err
  }
  return file
}

// Its own class is in store.mjs, which may not load. As there, a `reason` is safe to show.
const stop = reason => { throw Object.assign(new Error(reason), { reason }) }

try {
  const configured = process.env.CLAUDE_CONFIG_DIR
  // A relative folder would be inside the plugin, where this runs.
  if (configured && !isAbsolute(configured)) stop('The board can\'t be made: CLAUDE_CONFIG_DIR is not an absolute path.')
  // Loaded here, not above, so a Node without node:sqlite gets a clear message.
  const { configDir, readHistory } = await import('../history/store.mjs')
  // The scan's output is ignored: it can name transcripts.
  const isRefreshed = spawnSync(process.execPath, [SCAN], { stdio: 'ignore' }).status === 0
  const history = readHistory()
  if (!isRefreshed) console.log('The usage history could not be refreshed, so the latest activity may be missing.')
  if (history.activity.length === 0) stop('There is nothing to show yet: no Claude Code activity is saved.')
  const file = save(join(configDir(), 'consumption-history'), boardPage(history, PRICES, Date.now()))
  const isOpen = await openInBrowser(file)
  console.log(`${isOpen ? 'The board is open in your browser' : 'The browser could not be opened. Open this file yourself'}: ${printable(file)}`)
} catch (err) {
  if (err?.code === 'ERR_UNKNOWN_BUILTIN_MODULE') console.log('The board needs Node 22.13 or newer.')
  else console.log(err?.reason ?? `The board can't be made: ${codeOf(err)}`)
  process.exitCode = 1
}
