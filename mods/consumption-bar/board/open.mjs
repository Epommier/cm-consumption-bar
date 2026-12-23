// Opens a file in the user's browser: never through a shell, and without waiting for the browser to close.
import { execFileSync, spawn } from 'node:child_process'
import { release } from 'node:os'

const STARTED_MS = 3000 // xdg-open can last as long as the browser: still running after this means opened

// The commands to try, in order. `windowsPathOf` gives null when Windows can't be reached; only WSL asks for it.
export function openCommands({ platform, distro, kernel, file, windowsPathOf }) {
  if (platform === 'darwin') return [['open', file]]
  // shortcut: explorer.exe splits a path at commas, use another opener if a config folder has one
  if (platform === 'win32') return [['explorer.exe', file]]
  const isWsl = platform === 'linux' && (distro || /microsoft/i.test(kernel))
  const windowsPath = isWsl && windowsPathOf(file)
  return [...(windowsPath ? [['explorer.exe', windowsPath]] : []), ['xdg-open', file]]
}

function windowsPathOf(file) {
  try {
    const path = execFileSync('wslpath', ['-w', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
    return path.replace(/\r?\n$/, '') || null
  } catch {
    return null
  }
}

// explorer.exe exits with 1 even when it worked. Any other code comes from a system that could not run it.
const isOpened = (program, code) => code === 0 || (program === 'explorer.exe' && code === 1)

function start([program, ...args]) {
  return new Promise(done => {
    // No stream is shared, or whoever reads this program's output would wait for the browser too.
    const child = spawn(program, args, { detached: true, stdio: 'ignore' })
    const timer = setTimeout(done, STARTED_MS, true)
    const end = isOpen => {
      clearTimeout(timer)
      done(isOpen)
    }
    child.on('error', () => end(false))
    child.on('exit', code => end(isOpened(program, code)))
    child.unref()
  })
}

export async function openInBrowser(file) {
  const system = { platform: process.platform, distro: process.env.WSL_DISTRO_NAME, kernel: release() }
  for (const command of openCommands({ ...system, file, windowsPathOf })) {
    if (await start(command).catch(() => false)) return true // some failed starts throw at once
  }
  return false
}
