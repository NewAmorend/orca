/**
 * A terminal on a WSL host reached through a paired computer. "pc" is the computer with the distro, "client" the second one.
 * Every key is read back from a file in the distro; every request of the client is noted with its tags, by wrapping Electron's
 * own IPC table and JSON.stringify in the client's main process (no product code is changed).
 */
import {
  _electron as electron,
  type ElectronApplication,
  type Page
} from '@stablyai/playwright-test'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { getE2ECompletedOnboardingProfile } from '../desktop/electron-fixtures/e2e-completed-onboarding-profile'
import { getOrcaElectronLaunchArgs } from '../desktop/electron-fixtures/electron-launch-args'
import {
  assertElectronResolvedIsolatedHome,
  createElectronHomeIsolation
} from '../desktop/electron-fixtures/electron-home-isolation'
import { compare, isExact, keySource, say } from './ledger.mts'
import * as m from './machine.mts'
import { DATA, FAKE, now, sh, sleep, state, until } from './machine.mts'

// oxlint-disable-next-line typescript/no-explicit-any -- in-page and IPC objects of a throwaway driver, checked at run time
export type Loose = any
export const ONLY = process.env.TRIAL_ONLY?.split(',').filter(Boolean) ?? [],
  TIMES = Number(process.env.TRIAL_TIMES || 3)
export const QUIET = Number(process.env.TRIAL_QUIET || 130_000),
  IDLE = Number((process.env.TRIAL_IDLE_MS ||= '40000'))
mkdirSync(`${DATA}/shots`, { recursive: true })
export const log = (...a: unknown[]) => {
  const l = [now(), ...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))].join(' ')
  console.log(l)
  appendFileSync(`${DATA}/trial.log`, `${l}\n`)
}
export type Seat = { app: ElectronApplication; page: Page }
export async function launch(
  name: string,
  root: string,
  extraEnv: Record<string, string>
): Promise<Seat> {
  const userDataDir = path.join(DATA, `profile-${name}`)
  mkdirSync(userDataDir, { recursive: true })
  const p = getE2ECompletedOnboardingProfile()
  writeFileSync(
    path.join(userDataDir, 'orca-data.json'),
    JSON.stringify({ ...p, settings: { ...p.settings, sidebarSectionsIntro: 'dismissed' } })
  )
  const { ELECTRON_RUN_AS_NODE: _u, ...env } = process.env
  const iso = createElectronHomeIsolation({
    inheritedEnv: env,
    launchEnv: {},
    extraEnv,
    userDataDir
  })
  const app = await electron.launch({
    cwd: root,
    args: getOrcaElectronLaunchArgs(path.join(root, 'out/main/index.js'), false),
    env: {
      ...iso.env,
      NODE_ENV: 'development',
      ORCA_E2E_HEADLESS: '1',
      ORCA_BACKGROUND_LAUNCH: '1'
    },
    timeout: 120_000
  })
  for (const s of [app.process().stdout, app.process().stderr]) {
    s?.on('data', (c) => appendFileSync(`${DATA}/app-${name}.log`, c))
  }
  assertElectronResolvedIsolatedHome(await app.evaluate(({ app }) => app.getPath('home')), iso)
  const page = await app.firstWindow({ timeout: 120_000 })
  page.on('console', (x) => {
    if (x.type() === 'error' || x.type() === 'warning') {
      appendFileSync(`${DATA}/renderer-${name}.log`, `${now()} [${x.type()}] ${x.text()}\n`)
    }
  })
  await page.waitForFunction(
    () => (window as Loose).__store?.getState().workspaceSessionReady === true,
    null,
    { timeout: 120_000 }
  )
  await page.evaluate('window.__name = (f) => f')
  return { app, page }
}
export let pc: Seat,
  client: Seat,
  page: Page,
  wslId = '',
  env = '',
  repo: Loose,
  work = '',
  other = ''

// ---------- what the client asks for ----------
export type Ask = {
  at: number
  from: 'ipc' | 'wire'
  method: string
  wake?: boolean
  personAsked?: boolean
  background?: boolean
  idlePassive?: boolean
  ok?: string
}
export const noteRequests = () =>
  client.app.evaluate(({ ipcMain }) => {
    const g = globalThis as Loose
    g.__asks = []
    const table: Map<string, Loose> = (ipcMain as Loose)._invokeHandlers
    if (!table?.size) {
      throw new Error('no ipc table')
    }
    for (const [channel, fn] of table) {
      if (/^runtimeEnvironments:(call|subscribe|connect)/.test(channel)) {
        table.set(channel, async (event: Loose, ...args: Loose[]) => {
          const a = args[0] ?? {}
          if (!String(a.selector ?? '').startsWith('relayed-wsl:')) {
            return fn(event, ...args)
          }
          const row: Loose = {
            at: Date.now(),
            from: 'ipc',
            method: `${channel.split(':')[1]} ${a.method ?? ''}`,
            wake: a.wake,
            personAsked: a.personAsked,
            background: a.background
          }
          g.__asks.push(row)
          try {
            const r = await fn(event, ...args)
            row.ok = r?.ok === false ? r.error?.code : 'ok'
            return r
          } catch (e: Loose) {
            row.ok = `threw ${e?.message?.slice(0, 80)}`
            throw e
          }
        })
      }
    }
    const plain = JSON.stringify
    JSON.stringify = function (this: unknown, v: Loose, ...rest: Loose[]) {
      if (v && typeof v === 'object' && v.executionHost && v.method && v.id) {
        g.__asks.push({
          at: Date.now(),
          from: 'wire',
          method: v.method,
          idlePassive: v.idlePassive === true,
          personAsked: v.personAsked === true
        })
      }
      return (plain as Loose)(v, ...rest)
    } as Loose
  })
export const asks = async (since: number): Promise<Ask[]> =>
  client.app.evaluate(
    (_e, since) => (globalThis as Loose).__asks.filter((a: Loose) => a.at >= since),
    since
  )
export function summary(rows: Ask[]) {
  const out: Record<string, number> = {}
  for (const r of rows) {
    const tags =
      r.from === 'wire'
        ? [r.idlePassive ? 'idlePassive' : 'NOT-passive', r.personAsked && 'personAsked']
        : [
            r.wake && 'wake',
            r.personAsked && 'personAsked',
            r.background && 'background',
            !r.wake && !r.background && 'untagged',
            r.ok && r.ok !== 'ok' && `-> ${r.ok}`
          ]
    const k = `${r.from} ${r.method} [${tags.filter(Boolean).join(' ')}]`
    out[k] = (out[k] ?? 0) + 1
  }
  return Object.fromEntries(Object.entries(out).sort())
}
/** Only what the pane itself asks: the pane's lookups, streams and creates. */
export const paneAsks = (rows: Ask[]) =>
  rows.filter((r) => /terminal\.|session\.tabs/.test(r.method))

// ---------- the distro's state, all the time ----------
export const samples: { at: number; s: string }[] = []
export let watching = true
export const watcher = async () => {
  let last = ''
  while (watching) {
    const s = await state().catch((e) => `error ${e.message}`)
    samples.push({ at: Date.now(), s })
    if (s !== last) {
      log('DISTRO', s)
      last = s
    }
    await sleep(1500)
  }
}
export const pcStates = async () =>
  (await pc.page.evaluate(() =>
    (window as Loose).api.runtimeEnvironments.wslHosts.getStatuses()
  )) as Loose[]
export const pcState = async () =>
  (await pcStates()).find((s) => s.environmentId === wslId)?.state ?? 'none'
export const since = (t: number) => [...new Set(samples.filter((x) => x.at >= t).map((x) => x.s))]
export const count = (t: number) => samples.filter((x) => x.at >= t).length

// ---------- the client's panes ----------
export const panes = (tab: string | null) =>
  page.evaluate((id) => {
    const mgr = id ? (window as Loose).__paneManagers?.get(id) : undefined
    return (mgr?.getPanes() ?? []).map((p: Loose) => {
      const b = p.terminal.buffer.active
      let text = ''
      for (let i = 0; i < b.length; i++) {
        const l = b.getLine(i)
        if (l) {
          text += (l.isWrapped || !i ? '' : '\n') + l.translateToString(true)
        }
      }
      return { ptyId: p.container.dataset.ptyId ?? null, text: text.replace(/\n+$/, '') }
    })
  }, tab) as Promise<{ ptyId: string | null; text: string }[]>
export const activeTab = () =>
  page.evaluate(() => {
    const s = (window as Loose).__store.getState(),
      w = s.activeWorktreeId,
      tabs = w ? (s.tabsByWorktree[w] ?? []) : []
    const pref = s.activeTabType === 'terminal' ? s.activeTabId : s.activeTabIdByWorktree?.[w]
    return (tabs.some((t: Loose) => t.id === pref) ? pref : (tabs[0]?.id ?? null)) as string | null
  })
export const text = async () => (await panes(await activeTab()))[0]?.text ?? ''
export const atPrompt = (ms = 60_000) =>
  until('a prompt', async () => /[$#%]\s*$/.test(await text()), ms)
export const focus = () =>
  until(
    'focus in the terminal',
    () =>
      page
        .evaluate((id) => {
          const p = (window as Loose).__paneManagers?.get(id)?.getPanes()[0]
          if (!p) {
            return false
          }
          p.terminal.focus()
          return p.container.contains(document.activeElement)
        }, null as Loose)
        .catch(() => false)
        .then(
          async (ok) =>
            ok ||
            page.evaluate(
              (id) => {
                const p = (window as Loose).__paneManagers?.get(id)?.getPanes()[0]
                p?.terminal.focus()
                return !!p?.container.contains(document.activeElement)
              },
              await activeTab()
            )
        ),
    30_000,
    60
  )
export const row = (w: string) =>
  page
    .locator(`[data-worktree-sidebar] [role="option"][data-worktree-id=${JSON.stringify(w)}]`)
    .first()
export async function openWorkspace(w: string, bound = true) {
  await until('workspace row', () => row(w).count(), 60_000)
  await row(w).click({ timeout: 15_000 })
  await until('workspace active', () =>
    page.evaluate((w) => (window as Loose).__store.getState().activeWorktreeId === w, w)
  )
  if (bound) {
    await until('a bound pane', async () => (await panes(await activeTab()))[0]?.ptyId, 90_000)
  }
}
export async function newTab() {
  const before = await activeTab()
  await page.getByRole('button', { name: 'New tab' }).first().click({ timeout: 10_000 })
  await page
    .getByRole('menu')
    .getByRole('button', { name: /New Terminal/i })
    .first()
    .click({ timeout: 5_000 })
  await until('new tab', async () => {
    const t = await activeTab()
    return t !== before && t
  })
  await until('tab bound', async () => (await panes(await activeTab()))[0]?.ptyId, 60_000)
  await atPrompt()
}
export const reconnect = () => page.getByRole('button', { name: 'Reconnect', exact: true }).first()
/** What the person sees over the terminal. */
export const seen = async () => {
  const told = await page
    .locator('[role=status],[role=alert],[data-sonner-toast]')
    .allInnerTexts()
    .catch(() => [] as string[])
  return {
    told: [...new Set(told.map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean))]
      .join(' | ')
      .slice(0, 300),
    reconnect: await reconnect()
      .isVisible()
      .catch(() => false),
    tail: (await text().catch(() => '')).slice(-160)
  }
}
export const next = keySource()
export let n = 0
export class Rec {
  sent = ''
  constructor(readonly name: string) {}
  file = (x: string) => sh(`cat ~/rec/${this.name}.${x} 2>/dev/null`)
  static async start(what: string) {
    const r = new Rec(`${what}${++n}`)
    await atPrompt()
    await focus()
    await page.keyboard.type(`python3 ~/rec.py ${r.name}`, { delay: 4 })
    await page.keyboard.press('Enter')
    await r.up()
    return r
  }
  /** The next shell the distro opens becomes this recorder, so keys kept for it are seen. */
  static async inNextShell(what: string) {
    const r = new Rec(`${what}${++n}`)
    await sh(`echo ${r.name} > ~/rec/next; sync`)
    return r
  }
  async up(ms = 40_000) {
    await until(
      `recorder ${this.name}`,
      async () => (await state()) === 'Running' && (await this.file('pid')),
      ms,
      500
    )
    await sleep(400)
  }
  async keys(s: string, delay = 15) {
    await focus()
    for (const k of s) {
      await page.keyboard.type(k)
      await sleep(delay)
    }
    this.sent += s
  }
  async verdict(calm = 5000, ms = 40_000) {
    const end = Date.now() + ms
    while (Date.now() < end && (await this.file('log')).length < this.sent.length) {
      await sleep(500)
    }
    await sleep(calm)
    const got = await this.file('log'),
      v = compare(this.sent, got)
    return {
      exact: isExact(v),
      says: say(v),
      sent: this.sent,
      got,
      shells: (await sh(`grep -c "^${this.name} " ~/rec/shells 2>/dev/null`)).trim()
    }
  }
  async stop() {
    await sh(`kill -TERM $(cat ~/rec/${this.name}.pid)`)
    await sleep(500)
  }
}

// ---------- run ----------
export async function setUp() {
  if (FAKE) {
    await m.prepareFake()
  }
  await sh('mkdir -p ~/rec; rm -f ~/rec/*', true)
  await until('distro running', async () => (await state()) === 'Running')
  void watcher()
  const idleEnv = { ORCA_E2E_ORCAD_IDLE_TIMEOUT_MS: String(IDLE) }
  pc = await launch(
    'pc',
    process.env.TRIAL_PC!,
    FAKE ? { ORCA_E2E_FAKE_WSL_HOSTS: m.fakeConfig() } : idleEnv
  )
  log(
    'pc is up',
    await pc.page.evaluate(() => ({
      api: Object.keys((window as Loose).api).length,
      wsl: Object.keys((window as Loose).api).filter((k) => /wsl/i.test(k)),
      url: location.href
    })),
    await pc.app.evaluate(() => ({
      fake: process.env.ORCA_E2E_FAKE_WSL_HOSTS,
      gate: process.env.ORCA_INTERNAL_WSL_HOSTS,
      state: process.env.ORCA_WSL_HOSTS_GATE_STATE,
      argv: process.argv
    }))
  )
  const added = await pc.page.evaluate(
    (distro) =>
      (window as Loose).api.runtimeEnvironments.wslHosts.add({ distro, startIfStopped: true }),
    m.DISTRO
  )
  log('add host', added)
  if (!added.ok) {
    throw new Error('could not add the WSL host')
  }
  wslId = await until('host id', async () => (await pcStates())[0]?.environmentId, 30_000)
  await until('ready', async () => (await pcState()) === 'ready', 180_000, 500)
  const offer: Loose = await pc.page.evaluate(() =>
    (window as Loose).api.mobile.getRuntimePairingUrl({ address: '127.0.0.1', rotate: true })
  )
  if (!offer.available) {
    throw new Error('no pairing offer')
  }
  client = await launch('client', process.env.TRIAL_CLIENT!, {})
  page = client.page
  log('client is up')
  const paired = await page.evaluate(async (u) => {
    const S = (window as Loose).__store.getState()
    const r = await (window as Loose).api.runtimeEnvironments.addFromPairingCode({
      name: 'winpc',
      pairingCode: u
    })
    S.setRuntimeEnvironments(await (window as Loose).api.runtimeEnvironments.list())
    await S.refreshRuntimeEnvironmentStatus(r.environment.id)
    return r.environment.id
  }, offer.pairingUrl)
  env = await until(
    'the relayed WSL host',
    () =>
      page.evaluate(
        async (p) =>
          ((await (window as Loose).api.runtimeEnvironments.listRelayedWslHosts(p)) as Loose[])?.[0]
            ?.hosts?.[0]?.environmentId,
        paired
      ),
    60_000,
    1000
  )
  log('relayed host', env)
  await noteRequests()
  repo = await until(
    'the project',
    () =>
      page.evaluate(
        async ([env, p]) => {
          const S = (window as Loose).__store.getState()
          const r: Loose = await S.addRepoPath(p, 'git', { runtimeEnvironmentId: env })
          if (!r) {
            return null
          }
          await S.fetchWorktrees(r.id, { executionHostId: r.executionHostId })
          return r
        },
        [env, `${m.HOME}/repo`] as const
      ),
    60_000,
    3000
  )
  const make = (name: string) =>
    page.evaluate(
      async ([r, name]: Loose) =>
        (
          await (window as Loose).__store
            .getState()
            .createWorktree({ repoId: r.id, name, options: { executionHostId: r.executionHostId } })
        ).worktree.id,
      [repo, name] as Loose
    )
  work = await make('one')
  await dismiss()
  const local = path.join(DATA, 'local')
  mkdirSync(local, { recursive: true })
  const lr: Loose = await page.evaluate(async (p) => {
    const S = (window as Loose).__store.getState()
    const r = await S.addRepoPath(p, 'folder')
    await S.fetchWorktrees(r.id)
    return (window as Loose).__store.getState().worktreesByRepo[r.id]?.[0]?.id
  }, local)
  other = lr
  await openWorkspace(work)
  await atPrompt()
  log('set up', { env, work, other })
}
export const dismiss = async () => {
  await page
    .getByRole('button', { name: /^Got it$/ })
    .first()
    .click({ timeout: 500 })
    .catch(() => {})
  await page
    .evaluate(() => {
      const s = (window as Loose).__store.getState()
      for (const r of s.repos) {
        for (const h of [r.executionHostId, null]) {
          for (const k of [`${h}|${r.id}`, `${h}:${r.id}`, r.id]) {
            try {
              s.dismissSetupScriptPrompt(k)
            } catch {}
          }
        }
      }
    })
    .catch(() => {})
}

export const stopWatching = () => {
  watching = false
}
