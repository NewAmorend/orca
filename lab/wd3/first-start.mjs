// LAB ONLY. node first-start.mjs speed|faults|update
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join, resolve } from 'node:path'
import * as L from './lib.mjs'
const { say, check, need, sleep, until, j, Orca, newProfile, stat, LAB, kill, RUNTIME } = L
const VERSION = '1.4.325'
const which = process.argv[2]
const versionDir = (o, v = VERSION) =>
  join(process.env.LOCALAPPDATA, 'Orca', 'daemon-host-profiles', createHash('sha256').update(resolve(o.ud).toLowerCase()).digest('hex').slice(0, 16), v)
const copies = (o) => {
  const d = join(versionDir(o), 'bun-aot')
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.exe')).map((f) => join(d, f)) : []
}
const record = (o) => join(versionDir(o), 'bun-aot', 'ready-for')
const staged = (o) =>
  fs.existsSync(versionDir(o))
    ? fs.readdirSync(versionDir(o)).filter((d) => d.startsWith('.staging-') && fs.readdirSync(join(versionDir(o), d)).some((f) => /^orca-runtime-/.test(f)))
    : []
const markers = (o) => {
  const d = join(o.ud, 'runtime', 'bun-aot-failures')
  return fs.existsSync(d) ? fs.readdirSync(d) : []
}
const READY = /next daemon ready after (\d+) ms/
const ready = async (o) => Number((await until('copy ready', () => READY.exec(o.log), 90000))[1])
const lines = (o) => o.log.split('\n').filter((l) => /\[daemon\]|handover/i.test(l)).slice(-8).map((l) => l.trim().slice(0, 240))
const go = async (o, kind) => {
  o.log = ''
  await o.open()
  const t = await o.create(undefined, 120000)
  const total = Date.now() - o.openedAt
  const d = o.daemon()
  need(d.kind === kind, `daemon is ${j(d)}, expected ${kind}; ${j(lines(o), 2500)}`)
  return { t, d, total }
}
const stop = async (o) => {
  kill(o.daemon().pid, true)
  const r = await o.quit()
  await sleep(1200)
  return r
}
const out = {}
const add = (k, v) => (out[k] ??= []).push(...[v].flat().map(Math.round))
const speed = async () => {
  const ARMS = ['node', 'bun', 'bun, copy run once']
  const step = async (o, arm, name, kind) => {
    const r = await go(o, kind)
    add(`${name} | launch to prompt | ${arm}`, r.total)
    add(`${name} | asked to prompt | ${arm}`, r.t.promptMs)
    return r
  }
  for (let i = 0; i < 10; i++) {
    for (const arm of i % 2 ? ARMS.toReversed() : ARMS) {
      const bun = arm !== 'node'
      const o = new Orca(newProfile(bun ? 'bun' : 'node'))
      await check(`${arm} round ${i}`, async () => {
        await step(o, arm, '1 new profile', 'node')
        const answers = []
        const end = Date.now() + 30000
        while (Date.now() < end) {
          const t = performance.now()
          await o.rpc('status.get')
          answers.push(performance.now() - t)
          await sleep(20)
        }
        add(`during the copy | status answer | ${arm}`, answers)
        if (bun) {
          add('background copy took', await ready(o))
          need(copies(o).length === 1 && L.sha(copies(o)[0]) === L.sha(RUNTIME), j(copies(o)))
          if (arm === ARMS[2]) {
            const t = Date.now()
            const r = spawnSync(copies(o)[0], ['--version'], { timeout: 30000, windowsHide: true, encoding: 'utf8' })
            add('running the copy once', Date.now() - t)
            i || say('ran once', r.status, j(r.stdout, 300), j(r.stderr, 300))
          }
        } else {
          need(!copies(o).length && !READY.test(o.log), 'the Node arm made a copy')
        }
        await stop(o)
        await step(o, arm, '2 first start on a new copy', bun ? 'bun' : 'node')
        await stop(o)
        await step(o, arm, '3 existing profile', bun ? 'bun' : 'node')
        await stop(o)
        if (arm !== ARMS[2]) {
          fs.rmSync(versionDir(o), { recursive: true, force: true, maxRetries: 20, retryDelay: 500 })
          await step(o, arm, '4 after an update', 'node')
          await stop(o)
        }
        need(!markers(o).length, j(markers(o)))
      })
      o.destroy()
      await sleep(1000)
    }
  }
  for (const [k, v] of Object.entries(out).toSorted()) {
    say('NUM', k, j(stat(v)))
  }
  const p50 = (k) => stat(out[k]).p50
  for (const name of ['1 new profile', '2 first start on a new copy', '3 existing profile', '4 after an update']) {
    for (const what of ['launch to prompt', 'asked to prompt']) {
      await check(`RULE ${name}, ${what}`, () => {
        const n = p50(`${name} | ${what} | node`), b = p50(`${name} | ${what} | bun`)
        need(b <= n + Math.max(100, n * 0.03), `node ${n} bun ${b}`)
        return { node: n, bun: b }
      })
    }
  }
  await check('RULE answers during the copy', () => {
    const n = stat(out['during the copy | status answer | node']), b = stat(out['during the copy | status answer | bun'])
    need(b.p95 <= n.p95 + 20 && b.max <= n.max + 150, j([n, b]))
    return [n, b]
  })
}
const faults = async () => {
  const o = new Orca(newProfile('bun'))
  await check('a new profile starts on Node and gets a copy', async () => {
    await go(o, 'node')
    const ms = await ready(o)
    await stop(o)
    await go(o, 'bun')
    await stop(o)
    return ms
  })
  const keepTime = (f, change) => {
    const s = fs.statSync(f)
    change()
    fs.utimesSync(f, s.atime, s.mtime)
  }
  const list = {
    'copy missing': (c) => fs.rmSync(c),
    'copy truncated': (c) => fs.truncateSync(c, 9_000_000),
    'copy changed inside, same size and time': (c) =>
      keepTime(c, () => {
        const h = fs.openSync(c, 'r+')
        fs.writeSync(h, Buffer.alloc(100000), 0, 100000, 5_000_000)
        fs.closeSync(h)
      }),
    'copy swapped for another program': (c) => fs.copyFileSync('C:\\Windows\\System32\\cmd.exe', c),
    'copy swapped by rename, same size and time': (c) => {
      const s = fs.statSync(c), b = fs.readFileSync(c)
      b.fill(0, 5_000_000, 5_100_000)
      fs.writeFileSync(`${c}.x`, b)
      fs.utimesSync(`${c}.x`, s.atime, s.mtime)
      fs.renameSync(`${c}.x`, c)
    },
    'record missing': () => fs.rmSync(record(o)),
    'record garbled': () => fs.writeFileSync(record(o), '\0\0{'),
    'record names another program': (c) => {
      const evil = join(versionDir(o), 'evil.exe')
      fs.copyFileSync('C:\\Windows\\System32\\cmd.exe', evil)
      fs.writeFileSync(record(o), fs.readFileSync(record(o), 'utf8').replace(/^.*/, '../evil.exe'))
      need(c, 'no copy')
    }
  }
  for (const [name, damage] of Object.entries(list)) {
    await check(`${name}: Node now, repaired, Bun next`, async () => {
      damage(copies(o)[0])
      await go(o, 'node')
      need(!markers(o).length, `marker ${j(markers(o))}`)
      await ready(o)
      need(copies(o).length === 1 && L.sha(copies(o)[0]) === L.sha(RUNTIME), 'copy differs')
      await stop(o)
      const { d } = await go(o, 'bun')
      need(d.exe.toLowerCase() === copies(o)[0].toLowerCase() && !markers(o).length, j(d))
      await stop(o)
    })
  }
  await check('record lost while a Bun daemon runs from the copy: same daemon, record back', async () => {
    const { t, d } = await go(o, 'bun')
    await o.quit()
    fs.rmSync(record(o))
    o.log = ''
    await o.open()
    const again = await o.find(t)
    await ready(o)
    need(o.daemon().pid === d.pid && again && fs.existsSync(record(o)), j(o.daemon()))
    await stop(o)
  })
  o.destroy()
  const s = new Orca(newProfile('node'))
  await check('switched on while a Node daemon runs: the next one is Bun', async () => {
    await go(s, 'node')
    await s.quit()
    L.setSwitch(s.ud, 'bun')
    s.log = ''
    await s.open()
    await ready(s)
    need(s.daemon().kind === 'node', 'not adopted')
    await stop(s)
    await go(s, 'bun')
    await stop(s)
  })
  s.destroy()
  const k = new Orca(newProfile('bun'))
  await check('app killed in the middle of the copy', async () => {
    await go(k, 'node')
    const left = await until('a staged copy', () => staged(k)[0], 60000, 15)
    kill(k.main)
    await until('app gone', () => !L.alive(k.main))
    const after = staged(k)
    kill(k.daemon().pid, true)
    await sleep(1500)
    await go(k, 'node')
    await ready(k)
    need(!staged(k).length, j(staged(k)))
    await stop(k)
    await go(k, 'bun')
    await stop(k)
    return { left, stillThereAfterKill: after }
  })
  k.destroy()
  const q = new Orca(newProfile('bun'))
  await check('app quit in the middle of the copy is not held up', async () => {
    await go(q, 'node')
    await until('a staged copy', () => staged(q)[0], 60000, 15)
    const t = Date.now()
    const r = await q.quit()
    need(!r.forced, 'had to be killed')
    return Date.now() - t
  })
  q.destroy()
  const two = [new Orca(newProfile('bun')), new Orca(newProfile('bun'))]
  await check('two apps prepare at once', async () => {
    await Promise.all(two.map((x) => go(x, 'node')))
    const ms = await Promise.all(two.map(ready))
    need(two.every((x) => copies(x).length === 1 && L.sha(copies(x)[0]) === L.sha(RUNTIME)), 'copies')
    return ms
  })
  two.forEach((x) => x.destroy())
  const saved = join(LAB, 'runtime.saved')
  fs.copyFileSync(RUNTIME, saved)
  const build = (name, body) => {
    const exe = join(LAB, `${name}.exe`)
    L.ps(`Add-Type -TypeDefinition 'public class P { public static int Main() { ${body} } }' -OutputAssembly '${exe}' -OutputType ConsoleApplication`)
    return exe
  }
  const bad = {
    missing: () => {},
    truncated: () => fs.writeFileSync(RUNTIME, fs.readFileSync(saved).subarray(0, 9_000_000)),
    'exits at once': () => fs.copyFileSync(build('exits', 'return 3;'), RUNTIME),
    hangs: () => fs.copyFileSync(build('hangs', 'System.Threading.Thread.Sleep(600000); return 0;'), RUNTIME)
  }
  for (const [name, damage] of Object.entries(bad)) {
    const b = new Orca(newProfile('bun'))
    await check(`installed file ${name}: Node on both starts`, async () => {
      fs.rmSync(RUNTIME, { force: true })
      damage()
      const a = await go(b, 'node')
      const first = markers(b)
      if (name !== 'missing') {
        await ready(b)
      }
      await stop(b)
      const c = await go(b, 'node')
      const r = { first: a.total, firstMarkers: first, second: c.total, markers: markers(b) }
      await stop(b)
      need(!first.some((m) => /daemon/.test(m)), j(r))
      return r
    })
    say(name, j(lines(b), 2000))
    b.destroy()
    await sleep(1500)
    fs.copyFileSync(saved, RUNTIME)
  }
}
const update = async () => {
  for (const arm of ['bun', 'node', 'bun', 'bun', 'node', 'bun', 'bun', 'bun']) {
    const old = L.install(process.env.SETUP_NEW)
    need(old.exit === 0 && old.version === '1.4.324', j(old))
    const o = new Orca(newProfile(arm))
    await check(`${arm}: update from published 1.4.324 keeps terminals`, async () => {
      await o.open()
      const ts = []
      for (const s of ['powershell.exe', 'cmd.exe', 'git-bash']) {
        ts.push(await o.create(s))
      }
      const before = o.daemon()
      need(before.kind === arm, j(before))
      const hostsBefore = o.hosts().map((p) => p.pid)
      await o.quit()
      const r = L.install(process.env.SETUP_FIX, ['--updated', '/S'])
      need(r.exit === 0 && !r.blocked && r.version === VERSION && L.alive(before.pid), j(r))
      o.log = ''
      await o.open()
      await sleep(3000)
      say('HOSTS', arm, 'before', j(hostsBefore), 'still alive', j(hostsBefore.filter(L.alive)), 'now', j(o.hosts().map((p) => p.pid)), 'old daemon alive', L.alive(before.pid))
      const next = []
      for (const t of ts) {
        next.push(await o.find(t))
      }
      const fresh = await o.create()
      const after = o.daemon()
      need(after.kind === 'node' && after.version === VERSION && !markers(o).length, j([after, markers(o)]))
      const res = { before: before.pid, after: after.pid, fresh: fresh.promptMs }
      if (arm === 'bun') {
        res.copyMs = await ready(o)
        for (const t of next) {
          await t.answers()
        }
        kill(after.pid)
        const t0 = Date.now()
        await until('new terminal', () => o.create(undefined, 25000), 120000)
        const now = o.daemon()
        need(now.kind === 'bun' && now.version === VERSION, j(now))
        res.nextDaemon = [now.kind, Date.now() - t0]
        await stop(o)
        await go(o, 'bun')
        res.oldVersionFolder = fs.existsSync(versionDir(o, '1.4.324'))
        await o.quit()
      }
      return res
    })
    say('log', arm, j(lines(o), 2500))
    o.destroy()
    await sleep(1500)
  }
}
/** Which file stopped matching its record, and when. */
const identity = async () => {
  const id = (f) => {
    try {
      const x = fs.statSync(f, { bigint: true })
      return `${x.ino}-${x.size}-${x.mtimeNs}-${x.ctimeNs}`
    } catch (e) {
      return e.code
    }
  }
  const saved = join(LAB, 'runtime.saved')
  fs.copyFileSync(RUNTIME, saved)
  const exits = join(LAB, 'exits.exe')
  L.ps(`Add-Type -TypeDefinition 'public class P { public static int Main() { return 3; } }' -OutputAssembly '${exits}' -OutputType ConsoleApplication`)
  for (const [name, file] of [['exits', exits], ['good', null], ['exits', exits], ['good, new file', saved], ['exits', exits], ['good, new file', saved]]) {
    const o = new Orca(newProfile('bun'))
    const show = (when) => {
      const [f, installed, copied] = fs.existsSync(record(o)) ? fs.readFileSync(record(o), 'utf8').split('\n') : []
      say('ID', name, when, j({ record: !!f, installedSame: id(RUNTIME) === installed, copySame: f && id(join(versionDir(o), 'bun-aot', f)) === copied, installed, now: id(RUNTIME), copied, copyNow: f && id(join(versionDir(o), 'bun-aot', f)) }), j(markers(o)))
    }
    await check(`${name} traced`, async () => {
      if (file) {
        fs.rmSync(RUNTIME)
        fs.copyFileSync(file, RUNTIME)
      }
      show('at first')
      await go(o, 'node')
      await ready(o)
      show('copy ready')
      await sleep(5000)
      show('5 s later')
      kill(o.daemon().pid, true)
      await sleep(3000)
      show('daemon killed')
      say('LOG', j(lines(o), 3000))
      await o.quit()
      show('app quit')
      for (let i = 0; i < 3; i++) {
        o.log = ''
        await o.open()
        await o.create(undefined, 120000)
        show(`start ${i}`)
        say('KIND', name, i, o.daemon().kind, j(lines(o), 3000))
        await stop(o)
      }
    })
    o.destroy()
    await sleep(1500)
    fs.copyFileSync(saved, RUNTIME)
  }
}
const w = await L.watcher(which)
if (which !== 'update') {
  const r = L.install(process.env.SETUP_FIX)
  need(r.exit === 0 && r.version === VERSION, j(r))
  say('installed', j(r), 'runtime bytes', fs.statSync(RUNTIME).size)
}
await check(`${which} ran to its end`, () => ({ speed, faults, update, identity })[which]())
await check('no visible window', () => {
  const shown = w.events().filter((e) => e.visible && e.w > 0 && e.h > 0 && /orca|ConsoleWindowClass|CASCADIA/i.test(`${e.class} ${e.chain}`))
  need(!shown.length, j(shown.slice(0, 6), 3000))
})
w.end()
say(`RESULT ${which} good=${L.tally.good} bad=${L.tally.bad}`)
process.exit(L.tally.bad ? 1 : 0)
