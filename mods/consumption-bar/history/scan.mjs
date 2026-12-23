// Saves the usage in every Claude Code transcript: node mods/consumption-bar/history/scan.mjs
//   Prints counts, error codes and paths only. An error message can quote a transcript, so none is shown.
import { join } from 'node:path'

import { listTranscripts, readTranscript } from './scanner.mjs'

const printable = path => path.replace(/\p{Cc}/gu, '')
const codeOf = err => [err?.code ?? 'unexpected error', err?.errcode].filter(Boolean).join(' ')

function list(projects, skip) {
  try {
    return listTranscripts(projects, skip)
  } catch (err) {
    console.error(`No transcripts to read (${codeOf(err)}): ${printable(projects)}`)
    return null
  }
}

function scan({ configDir, openStore }) {
  let unreadable = 0
  const skip = (path, code) => {
    unreadable++
    console.error(`Not readable (${code}): ${printable(path)}`)
  }
  const transcripts = list(join(configDir(), 'projects'), skip)
  if (!transcripts) return false

  let found = transcripts.length + unreadable
  let read = 0
  let unchanged = 0
  let badLines = 0
  const store = openStore()
  try {
    for (const transcript of transcripts) {
      if (store.isUnchanged(transcript)) {
        unchanged++
        continue
      }
      let facts
      try {
        facts = readTranscript(transcript)
      } catch (err) {
        if (err.code === 'ENOENT') { // deleted since it was listed
          found--
          continue
        }
        skip(transcript.path, codeOf(err))
        store.flagUnreadable(transcript)
        continue
      }
      store.save(transcript, facts) // outside the try: a database error is not an unreadable transcript
      read++
      badLines += facts.badLines
      if (facts.metaUnreadable) skip(transcript.path, 'meta file')
    }
  } finally {
    store.close()
  }
  console.log(`Read ${read} of ${found} transcripts: ${unchanged} unchanged, ${unreadable} unreadable, ${badLines} unreadable lines.`)
  return true
}

try {
  // Loaded here, not above, so a Node without node:sqlite gets a clear message.
  if (!scan(await import('./store.mjs'))) process.exitCode = 1
} catch (err) {
  if (err?.code === 'ERR_UNKNOWN_BUILTIN_MODULE') console.error('The usage history needs Node 22.13 or newer.')
  else console.error(err?.reason ?? `The scan stopped: ${codeOf(err)}`)
  process.exitCode = 1
}
