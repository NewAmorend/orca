/** The situations: each asserts its own starting state, acts, and says what the distro and the pane did. */
import { writeFileSync } from 'node:fs'
import { closeElectronAppForE2E } from '../desktop/electron-fixtures/electron-process-shutdown'
import {
  IDLE,
  ONLY,
  QUIET,
  Rec,
  TIMES,
  activeTab,
  asks,
  atPrompt,
  client,
  count,
  env,
  focus,
  log,
  newTab,
  next,
  openWorkspace,
  other,
  page,
  paneAsks,
  panes,
  pc,
  pcState,
  reconnect,
  row,
  samples,
  seen,
  setUp,
  since,
  summary,
  text,
  work,
  wslId,
  stopWatching
} from './app.mts'
import * as m from './machine.mts'
import { DATA, FAKE, sh, sleep, state, until } from './machine.mts'

// oxlint-disable-next-line typescript/no-explicit-any -- result rows of a throwaway driver
type Loose = any
// ---------- steps ----------
async function mustRun(what: string) {
  const s = await state(),
    c = await pcState()
  if (s !== 'Running') {
    throw new Error(`START STATE WRONG (${what}): distro ${s}, pc ${c}`)
  }
}
/** Leaves everything alone and proves the distro stayed stopped. */
async function quiet(ms: number, wanted = 'Stopped', nudge?: () => Promise<unknown>) {
  const t = Date.now()
  for (let i = 0; i < 4; i++) {
    await sleep(ms / 4)
    if (nudge && i < 3) {
      await nudge()
    }
  }
  const rows = await asks(t),
    s = since(t)
  return {
    sec: Math.round((Date.now() - t) / 1000),
    samples: count(t),
    states: s,
    stayed: s.length === 1 && s[0] === wanted,
    pane: summary(paneAsks(rows)),
    others: summary(rows.filter((r) => !paneAsks(rows).includes(r))),
    notPassive: rows.filter((r) => r.from === 'wire' && !r.idlePassive).length,
    personAsked: rows.filter((r) => r.personAsked).length
  }
}
/** After the person's act: does the distro start by it, and what is asked? */
async function after(act: () => Promise<unknown>, ms = 45_000) {
  const t = Date.now()
  await act()
  const started = await until('start', async () => (await state()) === 'Running', ms).then(
    () => true,
    () => false
  )
  const ts = Date.now()
  if (started) {
    await sleep(6000)
  }
  return {
    started,
    startedAfterMs: started ? ts - t : null,
    pc: await pcState(),
    pane: summary(paneAsks(await asks(t))),
    seen: await seen()
  }
}
const pcStart = async () => {
  log('PC: Start')
  await pc.page.evaluate(
    (id) => (window as Loose).api.runtimeEnvironments.wslHosts.connect({ environmentId: id }),
    wslId
  )
  await until('host ready on the pc', async () => (await pcState()) === 'ready', 120_000, 500)
}
/** Host up, one tab at a prompt, workspace on screen. */
async function calm() {
  if ((await state()) !== 'Running' || (await pcState()) !== 'ready') {
    await pcStart()
  }
  await until(
    'host answers the client',
    () =>
      page.evaluate(
        async (id) =>
          (
            (await (window as Loose).api.runtimeEnvironments.call({
              selector: id,
              method: 'terminal.list',
              params: {},
              wake: true,
              personAsked: true,
              timeoutMs: 8000
            })) as Loose
          ).ok,
        env
      ),
    120_000,
    1500
  )
  await sh('rm -f ~/rec/next; pkill -TERM -f "rec.py" ; true')
  if (await page.locator('[role=dialog],[role=alertdialog]').count()) {
    await page.keyboard.press('Escape')
  }
  await openWorkspace(work, false)
  await until('pane', async () => (await panes(await activeTab()))[0]?.ptyId, 40_000).catch(
    () => {}
  )
  await focus()
  await page.keyboard.press('Control+C')
  await sleep(500)
  await atPrompt(15_000).catch(async () => {
    log('calm: pane has no prompt, new tab')
    await newTab()
  })
}
/** Terminals of the workspace put to sleep on the host itself, as its owner would; the client's pane stays on screen. */
const sleepOnHost = async () => {
  await page.evaluate(
    async ([id, w]) => {
      const r = await (window as Loose).api.runtimeEnvironments.call({
        selector: id,
        method: 'terminal.sleep',
        params: { worktree: `id:${w}` }
      })
      if (!r.ok) {
        throw new Error(JSON.stringify(r.error))
      }
    },
    [env, work] as const
  )
}
async function idleStop() {
  const t = Date.now()
  await until(
    'Orca to stop the host idle',
    async () => (FAKE ? !(await m.serverRuns()) : /idle|distro-stopped/.test(await pcState())),
    IDLE * 4 + 120_000,
    1000
  )
  log('PC says', await pcState(), `after ${Date.now() - t} ms`)
  await sleep(1500)
  await m.fakeIdleShutdown()
  await until(
    'the distro to stop by itself',
    async () => (await state()) === 'Stopped',
    240_000,
    1000
  )
  return Math.round((Date.now() - t) / 1000)
}
const tabCount = () =>
  page.evaluate(
    (w) => ((window as Loose).__store.getState().tabsByWorktree[w] ?? []).length as number,
    work
  )
/** The host did not come by the person's act: its owner starts it, the pane must come back and take keys. */
async function finish(r: Rec, started: boolean) {
  let owner: Loose = null
  if (!started) {
    const t = Date.now()
    await pcStart()
    await sleep(12_000)
    owner = { seen: await seen(), pane: summary(paneAsks(await asks(t))) }
    if (owner.seen.reconnect) {
      await reconnect().click({ timeout: 5000 })
      owner.pressed = true
      await sleep(4000)
    }
  }
  const cameUp = (ms: number) =>
    r.up(ms).then(
      () => true,
      () => false
    )
  let up = await cameUp(45_000),
    refused: Loose
  if (!up && (await reconnect().isVisible())) {
    refused = await seen()
    await reconnect().click({ timeout: 5000 })
    up = await cameUp(45_000)
  }
  if (!up) {
    return { owner, refused, recorder: 'no new shell came up', seen: await seen() }
  }
  await r.keys(next(8))
  const v = await r.verdict()
  await r.stop()
  return { owner, refused, tabs: await tabCount(), verdict: v }
}
const STEPS: Record<string, () => Promise<Loose>> = {
  async type() {
    await mustRun('type')
    const r = await Rec.start('type')
    await r.keys(next(80), 5)
    const verdict = await r.verdict(2000)
    const echoed = (await text()).includes(r.sent.slice(-20))
    await r.stop()
    return { ok: verdict.exact && echoed, verdict, echoed }
  },
  /** Situations 2 and 3. */
  async terminateThenKey() {
    await mustRun('terminate')
    const first = await Rec.start('before')
    await first.keys(next(5))
    const before = await first.verdict(1000)
    const r = await Rec.inNextShell('key')
    await sleep(500)
    await m.terminate()
    const q = await quiet(QUIET),
      shown = await seen()
    if (!q.stayed) {
      return { ok: false, before, quiet: q, shown }
    }
    const act = await after(() => r.keys(next(1)))
    return {
      ok: q.stayed,
      before: before.says,
      quiet: q,
      shown,
      key: act,
      ...(await finish(r, act.started))
    }
  },
  /** Situation 4. */
  async terminateThenReconnect() {
    await mustRun('terminate')
    const r = await Rec.inNextShell('rec')
    await focus()
    await m.terminate()
    const t = Date.now()
    const came = await until('Reconnect', () => reconnect().isVisible(), 330_000, 500).then(
        () => Math.round((Date.now() - t) / 1000),
        () => null
      ),
      s = since(t + 1000),
      wait = summary(paneAsks(await asks(t))),
      shown = await seen()
    if (came === null) {
      return { ok: false, noButton: true, states: s, wait, shown, ...(await finish(r, false)) }
    }
    const act = await after(() => reconnect().click({ timeout: 5000 }))
    return {
      ok: s.length === 1 && s[0] === 'Stopped',
      buttonAfterSec: came,
      states: s,
      wait,
      shown,
      click: act,
      ...(await finish(r, act.started))
    }
  },
  /** Situation 5. */
  async sleepThenType() {
    await mustRun('sleep')
    const t0 = Date.now()
    await row(work).click({ button: 'right' })
    await page
      .getByRole('menuitem', { name: 'Sleep', exact: true })
      .first()
      .click({ timeout: 10_000 })
    await until('asleep', async () => !(await liveTerminals()), 40_000, 500)
    await sleep(2500)
    const asleep = await liveTerminals()
    const r = await Rec.inNextShell('sleep')
    await row(work).click({ timeout: 15_000 })
    await until('its pane', async () => (await panes(await activeTab())).length, 60_000, 40)
    await r.keys(next(40), 20)
    await r.up(60_000)
    await r.keys(next(10))
    const verdict = await r.verdict()
    await r.stop()
    return {
      ok: verdict.exact && asleep === 0,
      terminalsWhileAsleep: asleep,
      verdict,
      pane: summary(paneAsks(await asks(t0)))
    }
  },
  /** Situation 6, a key. */
  idleThenKey: () => idle('key'),
  idleThenReveal: () => idle('reveal'),
  /** Nobody asks: the network returns and the computer resumes, which makes parked panes retry by themselves. */
  idleNudgedThenKey: () => idle('key', nudge),
  idleThenReconnect: () => idle('reconnect'),
  /** Situation 7 with a distro that somebody terminated. */
  async activateWhileStopped() {
    await mustRun('activate')
    const r = await Rec.inNextShell('act')
    await openWorkspace(other, false)
    await sleep(3000)
    await m.terminate()
    const q = await quiet(30_000)
    const act = await after(() => openWorkspace(work, false), 30_000)
    return { ok: q.stayed, quiet: q, activation: act, ...(await finish(r, act.started)) }
  },
  /** The distro runs, only Orca's server in it died, and nothing of it is open on the pc: a key and Reconnect are not the same here. */
  serverGoneThenKey: () => serverGone('key'),
  serverGoneThenReconnect: () => serverGone('reconnect')
}
const liveTerminals = async (): Promise<number> =>
  page.evaluate(
    async ([id, w]) => {
      const r: Loose = await (window as Loose).api.runtimeEnvironments.call({
        selector: id,
        method: 'terminal.list',
        params: { requireFreshPtyLiveness: true }
      })
      if (!r.ok) {
        throw new Error(JSON.stringify(r.error))
      }
      return r.result.terminals.filter(
        (t: Loose) => t.worktreeId === w && t.connected !== false && t.verdict !== 'exited'
      ).length
    },
    [env, work] as const
  )
/** What the app gets when the network returns and when the computer wakes up; its pane then retries on its own. */
const nudge = async () => {
  // Not page.evaluate: Playwright marks that as a user gesture, which Orca reads as "a person asked".
  await client.app.evaluate(async ({ powerMonitor, BrowserWindow }) => {
    powerMonitor.emit('resume')
    for (const w of BrowserWindow.getAllWindows()) {
      await w.webContents.executeJavaScript("void window.dispatchEvent(new Event('online'))", false)
    }
  })
}
async function idle(by: 'key' | 'reveal' | 'reconnect', nudged?: () => Promise<unknown>) {
  await mustRun('idle')
  await sleep(6000)
  if (await page.evaluate(() => navigator.userActivation.isActive)) {
    throw new Error('the driver itself counts as a person')
  }
  const r = await Rec.inNextShell(`idle-${by}`)
  if (by === 'reveal') {
    await openWorkspace(other, false)
    await sleep(1500)
  }
  await sleepOnHost()
  await until('asleep', async () => !(await liveTerminals()), 40_000, 500)
  const tookSec = await idleStop()
  const q = await quiet(QUIET, 'Stopped', nudged),
    shown = await seen()
  if (!q.stayed) {
    return { ok: false, tookSec, quiet: q, shown }
  }
  const act = await after(
    by === 'key'
      ? () => r.keys(next(1))
      : by === 'reveal'
        ? () => openWorkspace(work, false)
        : () => reconnect().click({ timeout: 5000 }),
    60_000
  )
  return {
    ok: q.stayed && act.started,
    tookSec,
    quiet: q,
    shown,
    act,
    ...(await finish(r, act.started))
  }
}
async function serverGone(by: 'key' | 'reconnect') {
  await mustRun('server')
  const r = await Rec.start(`srv-${by}`)
  await r.keys(next(5))
  await sleep(1500)
  const t0 = Date.now(),
    killed = await m.killServer()
  await sleep(3000)
  const gone = await pcState()
  const q = await quiet(by === 'key' ? 40_000 : 3000, 'Running'),
    stillGone = (await pcState()) !== 'ready'
  if (by === 'reconnect') {
    await until('Reconnect', () => reconnect().isVisible(), 330_000, 500)
  }
  const t = Date.now()
  await (by === 'key' ? r.keys(next(1)) : reconnect().click({ timeout: 5000 }))
  const back = await until(
    'host back',
    async () => (await pcState()) === 'ready',
    45_000,
    500
  ).then(
    () => Math.round((Date.now() - t) / 1000),
    () => null
  )
  await sleep(5000)
  const act = { backAfterSec: back, pane: summary(paneAsks(await asks(t))), seen: await seen() }
  const f =
    back === null
      ? await finish(r, false)
      : await (async () => {
          await r.keys(next(8))
          const verdict = await r.verdict()
          await r.stop()
          return { verdict }
        })()
  return { ok: true, killed, pcAfterKill: gone, stillGone, waitedMs: t - t0, quiet: q, act, ...f }
}

const results: Loose[] = []
let failed = ''
try {
  await setUp()
  for (const [name, fn] of Object.entries(STEPS)) {
    if (!ONLY.length || ONLY.includes(name)) {
      for (let i = 1; i <= TIMES; i++) {
        const t = Date.now()
        let r: Loose
        log(`--- ${name} ${i}`)
        try {
          await calm()
          r = await fn()
        } catch (e: Loose) {
          r = {
            ok: false,
            broke: String(e?.message ?? e).slice(0, 500),
            at: String(e?.stack ?? '')
              .split('\n')
              .filter((l) => /trial\.mts/.test(l))
              .slice(0, 3)
              .join(' '),
            seen: await seen().catch(() => null)
          }
        }
        r = {
          step: name,
          i,
          version: process.env.TRIAL_VERSION,
          sec: Math.round((Date.now() - t) / 1000),
          ...r
        }
        results.push(r)
        writeFileSync(`${DATA}/results.json`, JSON.stringify(results, null, 1))
        log(r.ok ? 'OK' : 'NOT OK', r)
        writeFileSync(`${DATA}/asks-${name}-${i}.json`, JSON.stringify(await asks(t)))
        await page
          .screenshot({ path: `${DATA}/shots/${name}-${i}.png`, timeout: 10_000 })
          .catch(() => {})
      }
    }
  }
} catch (e: Loose) {
  failed = String(e?.stack ?? e)
  log('SET-UP BROKE', failed)
  await pc?.page.screenshot({ path: `${DATA}/shots/pc-broke.png`, timeout: 10_000 }).catch(() => {})
  await page
    ?.screenshot({ path: `${DATA}/shots/client-broke.png`, timeout: 10_000 })
    .catch(() => {})
}
writeFileSync(`${DATA}/samples.json`, JSON.stringify(samples))
stopWatching()
for (const s of [client!, pc!]) {
  if (s) {
    await closeElectronAppForE2E(s.app).catch(() => {})
  }
}
console.log(failed ? 'BROKEN' : 'DONE')
process.exit(failed ? 1 : 0)
