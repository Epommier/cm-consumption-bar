// Saves the plan limits given as JSON on standard input. Prints nothing: an error message could quote them.
import { isAbsolute } from 'node:path'
import { json } from 'node:stream/consumers'

try {
  const folder = process.env.CLAUDE_CONFIG_DIR
  if (folder && !isAbsolute(folder)) throw new Error() // it would mean a folder inside the plugin, where this runs
  const { saveLimits } = await import('./store.mjs') // here, so a Node without node:sqlite fails quietly too
  saveLimits(await json(process.stdin))
} catch {
  process.exitCode = 1
}
