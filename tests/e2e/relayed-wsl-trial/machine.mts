/** The computer with the distro: real wsl.exe on Windows, or the app's own e2e fake on Linux (server = one local `orca serve`). */
import { execFile, spawn } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
export const FAKE = process.platform !== 'win32'
export const DISTRO = 'Ubuntu',
  DATA = process.env.TRIAL_DATA!
export const HOME = FAKE ? `${DATA}/distro` : '/home/tester'
export const now = () => new Date().toISOString().slice(11, 23)
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
export async function until<T>(
  what: string,
  fn: () => Promise<T> | T,
  ms = 30_000,
  every = 250
): Promise<NonNullable<T>> {
  const end = Date.now() + ms
  let last: unknown
  for (;;) {
    try {
      const v = await fn()
      if (v) {
        return v as NonNullable<T>
      }
      last = v
    } catch (e) {
      last = e
    }
    if (Date.now() > end) {
      throw new Error(
        `timeout ${ms}ms: ${what}; last=${last instanceof Error ? last.message.slice(0, 400) : JSON.stringify(last)?.slice(0, 600)}`
      )
    }
    await sleep(every)
  }
}
const run = (cmd: string, args: string[], ms = 60_000) =>
  new Promise<{ code: number; out: string }>((done) =>
    execFile(
      cmd,
      args,
      {
        timeout: ms,
        env: { ...process.env, WSL_UTF8: '1', ...(FAKE ? { HOME } : {}) },
        windowsHide: true,
        maxBuffer: 1e8
      },
      (e: { code?: unknown } | null, out, err) =>
        done({
          code: e ? (typeof e.code === 'number' ? e.code : 1) : 0,
          out: (out + err).replace(/\0|\r/g, '')
        })
    )
  )
export type State = 'Running' | 'Stopped' | 'Stopping' | string
const distros = () => `${DATA}/distros.json`
const setFake = (state: string) => {
  writeFileSync(`${distros()}.t`, JSON.stringify([{ name: DISTRO, state, version: 2 }]))
  renameSync(`${distros()}.t`, distros())
}
/** Only the list: it never starts a distro. */
export async function state(): Promise<State> {
  if (FAKE) {
    const s = JSON.parse(readFileSync(distros(), 'utf8'))[0].state
    return s === 'running' ? 'Running' : 'Stopped'
  }
  const { out } = await run('wsl.exe', ['-l', '-v'])
  const m = out.match(new RegExp(`^[ *]*${DISTRO}\\s+(\\S+)\\s+(\\d)`, 'm'))
  if (!m) {
    return `unreadable: ${out.slice(0, 200)}`
  }
  if (m[2] !== '2') {
    throw new Error('not WSL 2')
  }
  return m[1]
}
/** Runs in the distro. This starts it, so it refuses unless it already runs (or `boot` says so). */
export async function sh(cmd: string, boot = false): Promise<string> {
  if (!boot && (await state()) !== 'Running') {
    throw new Error(`the distro is stopped, not reading: ${cmd.slice(0, 60)}`)
  }
  if (FAKE) {
    return (await run('bash', ['-c', cmd])).out
  }
  return (await run('wsl.exe', ['-d', DISTRO, '-u', 'tester', '--exec', 'bash', '-c', cmd])).out
}
export async function terminate(): Promise<void> {
  if ((await state()) !== 'Running') {
    throw new Error('nothing to stop: the distro was not running')
  }
  if (FAKE) {
    setFake('stopped')
    await killServe(true)
  } else {
    const r = await run('wsl.exe', ['--terminate', DISTRO])
    if (r.code) {
      throw new Error(`terminate: ${r.out}`)
    }
  }
  await until('the distro to be Stopped', async () => (await state()) === 'Stopped', 15_000)
}
/** Kills Orca's server in the running distro, never its terminals. */
export async function killServer(): Promise<string> {
  const list = FAKE
    ? await servePids()
    : (
        await sh(
          `ps -eo pid=,args= | grep -E 'orcad\\.js|orcad-server|/orcad ' | grep -vE 'daemon|terminal-host|holder|grep' | awk '{print $1}'`
        )
      )
        .split('\n')
        .filter(Boolean)
  if (!list.length) {
    throw new Error(`no server to kill: ${(await sh('ps -eo pid=,args=')).slice(0, 3000)}`)
  }
  await sh(`kill -9 ${list.join(' ')}`)
  return list.join(' ')
}
// ---- fake only: the server that stands for the distro ----
const servePids = async () =>
  (
    await run('bash', [
      '-c',
      `for p in /proc/[0-9]*; do tr '\\0' '\\n' < $p/environ 2>/dev/null | grep -qx 'TRIAL_SERVE=1' && echo "\${p#/proc/} $(tr '\\0' ' ' < $p/cmdline)"; done`
    ])
  ).out
    .split('\n')
    .filter((l) => l && !/daemon-entry|terminal-host|bash|rec\.py|zygote/.test(l))
    .map((l) => l.split(' ')[0])
async function killServe(all: boolean) {
  const p = all
    ? (
        await run('bash', [
          '-c',
          `for p in /proc/[0-9]*; do [ $p = /proc/$$ ] || [ "$(cut -d' ' -f4 $p/stat 2>/dev/null)" = $$ ] || { tr '\\0' '\\n' < $p/environ 2>/dev/null | grep -qxE 'TRIAL_SERVE=1|HOME=${DATA}/distro' && echo "\${p#/proc/}"; }; done`
        ])
      ).out
        .split('\n')
        .filter(Boolean)
    : await servePids()
  if (p.length) {
    await run('kill', ['-9', ...p])
  }
}
export let pairing = ''
export async function startServe(): Promise<void> {
  mkdirSync(`${DATA}/activation`, { recursive: true })
  const out = `${DATA}/serve.out`
  rmSync(out, { force: true })
  spawn(
    'node',
    ['out/cli/index.js', 'serve', '--json', '--port', '6768', '--pairing-address', '127.0.0.1'],
    {
      cwd: process.env.TRIAL_PC!,
      detached: true,
      stdio: ['ignore', openSync(out, 'a'), openSync(`${DATA}/serve.err`, 'a')],
      env: {
        ...process.env,
        HOME,
        SHELL: '/bin/bash',
        TRIAL_SERVE: '1',
        ORCA_WSL_ORCAD_HOST: '1',
        WSL_DISTRO_NAME: DISTRO,
        ORCA_USER_DATA_PATH: `${DATA}/serve`,
        ORCA_BACKGROUND_LAUNCH: '1',
        ORCA_ORCAD_MANAGED_ACTIVATION_ROOT: `${DATA}/activation`,
        ORCA_E2E_ORCAD_IDLE_TIMEOUT_MS: process.env.TRIAL_IDLE_MS!,
        ORCA_APP_EXECUTABLE: `${process.env.TRIAL_PC}/node_modules/electron/dist/electron`,
        ORCA_APP_EXECUTABLE_NEEDS_APP_ROOT: '1'
      }
    }
  ).unref()
  const p = await until(
    'server ready',
    () =>
      JSON.parse(
        readFileSync(out, 'utf8')
          .split('\n')
          .find((l) => l.includes('orca_server_ready')) ?? 'null'
      )?.pairing,
    120_000,
    500
  )
  pairing = p.url
}
export async function prepareFake(): Promise<void> {
  mkdirSync(HOME, { recursive: true })
  setFake('running')
  await startServe()
  const log = `${DATA}/connects.log`
  writeFileSync(log, '')
  let seen = 0
  setInterval(async () => {
    // a booting connect of the fake only edits a file: bring the "distro" up for it
    const n = existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0
    if (n <= seen) {
      return
    }
    seen = n
    if (!(await servePids()).length) {
      appendFileSync(`${DATA}/fake.log`, `${now()} boot\n`)
      await startServe()
    }
  }, 300)
}
export const serverRuns = async () => (await servePids()).length > 0
/** Fake only: WSL stops an idle distro by itself. */
export async function fakeIdleShutdown() {
  if (FAKE && !(await servePids()).length) {
    await killServe(true)
    setFake('stopped')
  }
}
export const fakeConfig = () =>
  JSON.stringify({
    distros: [{ name: DISTRO, state: 'running', version: 2 }],
    distrosFile: distros(),
    pairingCode: pairing,
    connectLogFile: `${DATA}/connects.log`
  })
