// LAB ONLY. node first-start.mjs speed|faults|update
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { join, resolve } from 'node:path'
import * as L from './lib.mjs'
const { say, check, need, sleep, until, j, Orca, newProfile, stat, LAB, kill, RUNTIME, procs } = L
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
const DEFENDER = process.env.DEFENDER === 'on'
/** The nearest thing to a restart that this machine can do: turning protection off and on drops what it remembers. */
const clearScans = async () => {
  L.ps('Set-MpPreference -DisableRealtimeMonitoring $true; Start-Sleep 3; Set-MpPreference -DisableRealtimeMonitoring $false; Start-Sleep 6')
  need(L.ps('(Get-MpComputerStatus).RealTimeProtectionEnabled') === 'True', 'protection did not come back')
}
/** Terminal hosts outlive the daemon, and a running program's folder cannot be deleted. */
const clearVersion = (o) =>
  until('version folder deleted', () => {
    for (const p of L.procs().filter((x) => (x.exe ?? '').toLowerCase().startsWith(versionDir(o).toLowerCase()))) {
      kill(p.pid, true)
    }
    fs.rmSync(versionDir(o), { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
    return !fs.existsSync(versionDir(o))
  }, 60000, 500)
const speed = async () => {
  const ARMS = ['node', 'bun', 'bun, also run as the daemon']
  const step = async (o, arm, name, kind) => {
    const marks = join(LAB, 'marks.jsonl')
    fs.rmSync(marks, { force: true })
    process.env.ORCA_LAB_MARKS = marks
    const r = await go(o, kind)
    const at = Object.fromEntries(fs.readFileSync(marks, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).map((m) => [m.name, m.at]))
    add(`${name} | spawn call | ${arm}`, at['spawn returned'] - at['before spawn'])
    add(`${name} | spawned to ready | ${arm}`, at.ready - at['spawn returned'])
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
            const r = spawnSync(copies(o)[0], ['--orca-internal-child', 'daemon-entry'], { timeout: 15000, windowsHide: true, encoding: 'utf8' })
            add('running it as the daemon', Date.now() - t)
            i || say('ran as the daemon', r.status, j(r.stdout, 300), j(r.stderr, 300))
          }
        } else {
          need(!copies(o).length && !READY.test(o.log), 'the Node arm made a copy')
        }
        await stop(o)
        await step(o, arm, '2 first start on a new copy', bun ? 'bun' : 'node')
        await stop(o)
        await step(o, arm, '3 existing profile', bun ? 'bun' : 'node')
        await stop(o)
        if (DEFENDER) {
          await clearScans()
          await step(o, arm, '5 scan results cleared', bun ? 'bun' : 'node')
          await stop(o)
        }
        if (arm !== ARMS[2]) {
          await clearVersion(o)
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
  for (const name of ['1 new profile', '2 first start on a new copy', '3 existing profile', '4 after an update', ...(DEFENDER ? ['5 scan results cleared'] : [])]) {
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
  const eicar = ['X5O!P%@AP[4', '\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-', 'ANTIVIRUS-TEST-FILE!$H+H*'].join('')
  const bad = {
    missing: () => {},
    truncated: () => fs.writeFileSync(RUNTIME, fs.readFileSync(saved).subarray(0, 9_000_000)),
    'exits at once': () => fs.copyFileSync(build('exits', 'return 3;'), RUNTIME),
    hangs: () => fs.copyFileSync(build('hangs', 'System.Threading.Thread.Sleep(600000); return 0;'), RUNTIME),
    'copy disappears during its trial run': () =>
      fs.copyFileSync(build('moves', 'var p = System.Reflection.Assembly.GetExecutingAssembly().Location; if (p.Contains("daemon-host-profiles")) System.IO.File.Move(p, p + ".gone"); return 0;'), RUNTIME),
    'good, but Windows refuses to run the copy': (b) => {
      fs.copyFileSync(saved, RUNTIME)
      const d = join(versionDir(b), 'bun-aot')
      fs.mkdirSync(d, { recursive: true })
      const r = spawnSync('icacls', [d, '/deny', `${process.env.USERNAME}:(OI)(CI)(X)`], { encoding: 'utf8' })
      need(r.status === 0, j(r.stdout + r.stderr))
    },
    'Defender takes the copy': () => {
      L.ps(`Add-MpPreference -ExclusionPath '${L.APP}'; Start-Sleep 5`)
      fs.writeFileSync(RUNTIME, eicar)
    }
  }
  const running = () => procs().filter((p) => /daemon-host-profiles.*\\bun-aot\\orca-runtime-/i.test(p.exe ?? '')).map((p) => [p.pid, p.cmd])
  const switches = () => {
    const f = join(LAB, 'marks.jsonl')
    const out = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).name).filter((n) => n.startsWith('switch jit_daemon')) : []
    fs.rmSync(f, { force: true })
    return out
  }
  process.env.ORCA_LAB_MARKS = join(LAB, 'marks.jsonl')
  for (const [name, damage] of Object.entries(bad)) {
    const b = new Orca(newProfile('bun'))
    await check(`installed file ${name}: Node on every start, told apart`, async () => {
      fs.rmSync(RUNTIME, { force: true })
      damage(b)
      switches()
      const a = await go(b, 'node')
      const r = { first: a.total, firstSwitch: switches() }
      if (name !== 'missing') {
        await until('copy refused', () => /copy is unusable: (.*)/.exec(b.log), 90000)
        r.why = /copy is unusable: (.*)/.exec(b.log)[1].slice(0, 200)
        await sleep(1000)
      }
      r.left = running()
      r.files = fs.existsSync(join(versionDir(b), 'bun-aot')) ? fs.readdirSync(join(versionDir(b), 'bun-aot')) : []
      await stop(b)
      switches()
      const c = await go(b, 'node')
      r.second = c.total
      r.secondSwitch = switches()
      r.markers = markers(b)
      await sleep(25000)
      r.triedAgain = /next daemon|unusable/.test(b.log)
      await stop(b)
      say('BROKEN', name, j(r, 3000))
      const want = name === 'missing' ? 'no_binary' : 'copy_unusable'
      need(r.secondSwitch.includes(`switch jit_daemon ${want}`), 'second start says something else')
      need(name === 'missing' || r.firstSwitch.includes('switch jit_daemon copy_not_ready'), 'first start says something else')
      need(!r.triedAgain && !r.left.length && !r.markers.some((m) => /windows-daemon/.test(m)), 'tried again, left a process or a marker')
      if (name === 'exits at once') {
        fs.copyFileSync(saved, RUNTIME)
        await go(b, 'node')
        await ready(b)
        await stop(b)
        await go(b, 'bun')
        await stop(b)
        r.repairedInstallGetsBun = true
      }
      return r
    })
    say(name, j(lines(b), 2500))
    if (name.startsWith('Defender')) {
      say('THREATS', L.ps('Get-MpThreatDetection | select InitialDetectionTime,ActionSuccess,Resources | ConvertTo-Json -Compress').slice(0, 1500))
    }
    b.destroy()
    await sleep(1500)
    fs.copyFileSync(saved, RUNTIME)
  }
  for (const how of ['quits', 'is killed']) {
    const b = new Orca(newProfile('bun'))
    await check(`app ${how} while the trial run hangs: no process stays`, async () => {
      fs.copyFileSync(build('hangs', 'System.Threading.Thread.Sleep(600000); return 0;'), RUNTIME)
      await go(b, 'node')
      const during = await until('trial run', () => running()[0], 60000, 100)
      const t = Date.now()
      if (how === 'quits') {
        need(!(await b.quit()).forced, 'quit was held up')
      } else {
        kill(b.main)
      }
      const ms = Date.now() - t
      await sleep(2000)
      need(!running().length, `left ${j(running())}`)
      return { during, ms }
    })
    b.destroy()
    await sleep(1500)
    fs.copyFileSync(saved, RUNTIME)
  }
}
/** Only the two Defender-off arms that missed, with a round count fixed in the pass rule. */
const repeat = async () => {
  const os = { node: new Orca(newProfile('node')), bun: new Orca(newProfile('bun')) }
  for (const o of Object.values(os)) {
    await go(o, 'node')
    await sleep(25000)
    await stop(o)
  }
  const one = async (arm, name, kind) => {
    const r = await go(os[arm], kind)
    add(`${name} | launch to prompt | ${arm}`, r.total)
    add(`${name} | asked to prompt | ${arm}`, r.t.promptMs)
  }
  for (let i = 0; i < 40; i++) {
    for (const arm of i % 2 ? ['bun', 'node'] : ['node', 'bun']) {
      const o = os[arm]
      await check(`${arm} round ${i}`, async () => {
        await one(arm, '3 existing profile', arm)
        await stop(o)
        await clearVersion(o)
        await one(arm, '4 after an update', 'node')
        if (arm === 'bun') {
          await ready(o)
        } else {
          await sleep(20000)
        }
        await stop(o)
      })
    }
  }
  for (const [k, v] of Object.entries(out).toSorted()) {
    say('NUM', k, j(stat(v)), j(v, 3000))
  }
  for (const name of ['3 existing profile', '4 after an update']) {
    for (const what of ['launch to prompt', 'asked to prompt']) {
      await check(`RULE ${name}, ${what}`, () => {
        const n = stat(out[`${name} | ${what} | node`]), b = stat(out[`${name} | ${what} | bun`])
        need(n.n === 40 && b.n === 40, `samples ${n.n} and ${b.n}`)
        need(b.p50 <= n.p50 + Math.max(100, n.p50 * 0.03), `node ${n.p50} bun ${b.p50}`)
        return { node: n.p50, bun: b.p50 }
      })
    }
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
const w = await L.watcher(which)
if (which !== 'update') {
  const r = L.install(process.env.SETUP_FIX)
  need(r.exit === 0 && r.version === VERSION, j(r))
  say('installed', j(r), 'runtime bytes', fs.statSync(RUNTIME).size)
}
await check(`${which} ran to its end`, () => ({ speed, faults, update, repeat })[which]())
await check('no visible window', () => {
  const shown = w.events().filter((e) => e.visible && e.w > 0 && e.h > 0 && /orca|ConsoleWindowClass|CASCADIA/i.test(`${e.class} ${e.chain}`))
  say('installer windows', j(shown.filter((e) => /^verifying installer/.test(e.title))))
  const bad = shown.filter((e) => !/^verifying installer/.test(e.title))
  need(!bad.length, j(bad.slice(0, 6), 3000))
})
w.end()
say(`RESULT ${which} good=${L.tally.good} bad=${L.tally.bad}`)
process.exit(L.tally.bad ? 1 : 0)
