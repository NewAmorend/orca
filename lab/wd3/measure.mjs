// LAB ONLY. node run.mjs <case...>; SETUP_NEW / SETUP_OLD are the published installers.
import * as fs from 'node:fs'
import * as L from './lib.mjs'
import { SHELLS, ARMS, FLOOD, flood, ensureNew, expectKind } from './common.mjs'
const { say, check, need, until, sleep, j, procs, kill, Orca, newProfile, stat } = L
// About 3 MB/s for two minutes: an unpaced flood took the CI machine down on both tries.
const PACED = 'C:\\wd3\\paced.js'
fs.writeFileSync(PACED, "const l=(Array(700).fill('\\x1b[32m'+'abcdefghij'.repeat(8)+'\\x1b[0m').join('\\r\\n')+'\\r\\n');const e=Date.now()+120000;setInterval(()=>{if(Date.now()>e)process.exit();if(process.stdout.writableLength<1e6)process.stdout.write(l)},20)")
export const measures = {
  async start() {
    ensureNew()
    const N = Number(process.env.STARTS ?? 8),
      out = {}
    const add = (k, v) => (out[k] ??= []).push(v)
    const once = async (o, k) => {
      await o.open()
      const t = await o.create()
      const d = o.daemon()
      need(d.kind === k.split(' ')[0], j(d))
      add(`${k}: daemon start to ready ms`, d.readyMs)
      add(`${k}: app launch to first prompt ms`, Date.now() - o.openedAt)
      add(`${k}: open a terminal ms`, t.promptMs)
      add(`${k}: open a second terminal ms`, (await o.create()).promptMs)
      kill(d.pid, true)
      await o.quit()
      o.destroy()
      await sleep(1500)
    }
    for (let i = 0; i < N; i++) {
      for (const arm of i % 2 ? ARMS.toReversed() : ARMS) {
        const o = new Orca(newProfile(arm))
        await check(`${arm} round ${i}`, async () => {
          await once(o, `${arm} new profile`)
          await once(o, `${arm} again`)
        })
        o.destroy()
        if (i === 0) {
          say('very first on this machine', arm, j(out, 3000))
        }
      }
    }
    for (const [k, v] of Object.entries(out).toSorted()) {
      say('NUM', k, j(stat(v)), j(v))
    }
  },
  async typing() {
    ensureNew()
    const N = Number(process.env.KEYS ?? 300),
      out = {}
    for (let round = 0; round < 2; round++) {
      for (const arm of round ? ARMS.toReversed() : ARMS) {
        const o = new Orca(newProfile(arm))
        try {
          await o.open()
          for (const shell of ['cmd.exe', 'powershell.exe']) {
            for (const busy of [process.env.FLOOD === '1']) {
              const t = await o.create(shell)
              expectKind(o, arm)
              let noisy
              if (busy) {
                noisy = await o.create('cmd.exe')
                await noisy.send(`node ${PACED}`)
                await sleep(1500)
              }
              let got = 0
              const s = o.stream(
                'terminal.subscribe',
                { terminal: t.handle, client: { id: 'lab', type: 'desktop' } },
                (x) => {
                  if (x.result?.type === 'data' && x.result.chunk.includes('q')) {
                    got = performance.now()
                  }
                }
              )
              s.done.catch(() => {})
              await sleep(1200)
              const key = `${arm} ${shell}${busy ? ' beside a flood' : ''}: key to echo ms`
              let lost = 0
              for (let i = 0; i < N / 2; i++) {
                got = 0
                const t0 = performance.now()
                await t.send('q', false)
                await until('echo', () => got, 3000, 1).then(
                  () => (out[key] ??= []).push(Math.round((got - t0) * 10) / 10),
                  () => lost++
                )
                await sleep(15)
                if (i % 50 === 49) {
                  await t.send('\x1b', false)
                  await sleep(150)
                }
              }
              say('SO FAR', key, j(stat(out[key] ?? [0])))
              if (lost) {
                say('LOST', key, lost)
              }
              s.stop()
              if (noisy) {
                await noisy.close()
              }
              await t.close()
            }
          }
          await o.quit()
        } catch (e) {
          await check(`${arm} typing`, () => {
            throw e
          })
        } finally {
          o.destroy()
          await sleep(1500)
        }
      }
    }
    for (const [k, v] of Object.entries(out).toSorted()) {
      say('NUM', k, j(stat(v)))
    }
    await check('typing was measured', () =>
      need(Object.keys(out).length === 8, j(Object.keys(out)))
    )
  },
  async memory() {
    ensureNew()
    const out = {}
    const MB = (n) => Math.round((n / 1048576) * 10) / 10
    for (let round = 0; round < 3; round++) {
      for (const arm of round % 2 ? ARMS.toReversed() : ARMS) {
        const o = new Orca(newProfile(arm))
        try {
          await o.open()
          const take = (when) => {
            expectKind(o, arm)
            const all = procs(),
              own = o.family(all),
              me = own[0]
            const shells = own.filter((p) => /^(powershell|pwsh|cmd|bash|conhost)/i.test(p.name))
            const rest = own.filter((p) => p !== me && !shells.includes(p))
            const add = (k, v) => (out[`${arm} ${when}: ${k}`] ??= []).push(v)
            add('daemon private MB', MB(me.priv))
            add('daemon working set MB', MB(me.ws))
            add(
              'daemon and its helpers private MB',
              MB([me, ...rest].reduce((s, p) => s + Number(p.priv), 0))
            )
            add(
              'daemon and its helpers working set MB',
              MB([me, ...rest].reduce((s, p) => s + Number(p.ws), 0))
            )
            say(arm, when, rest.map((p) => p.name).join(' '))
          }
          await o.create()
          await sleep(45000)
          take('1 idle terminal')
          const ts = await Promise.all(
            Array.from({ length: 10 }, (_, i) => o.create(SHELLS[i % 3], 90000))
          )
          await sleep(20000)
          take('11 idle terminals')
          for (let i = 0; i < 3; i++) {
            await Promise.all(ts.map((t) => t.send(flood[t.shell])))
            await sleep(500)
            await Promise.all(ts.map((t) => t.answers(180000)))
          }
          await sleep(60000)
          take('after 300 MB of output')
          await o.quit()
        } catch (e) {
          await check(`${arm} memory round ${round}`, () => {
            throw e
          })
        } finally {
          o.destroy()
          await sleep(1500)
        }
      }
    }
    for (const [k, v] of Object.entries(out).toSorted()) {
      say('NUM', k, j(stat(v)), j(v))
    }
    await check('memory was measured', () =>
      need(Object.keys(out).length === 24, String(Object.keys(out).length))
    )
  },
  async freeze() {
    ensureNew()
    const N = Number(process.env.FLOODS ?? 100),
      r = { node: { runs: 0, frozen: 0, ms: [] }, bun: { runs: 0, frozen: 0, ms: [] } }
    for (let round = 0; round < 4; round++) {
      for (const arm of round % 2 ? ARMS.toReversed() : ARMS) {
        const o = new Orca(newProfile(arm))
        try {
          await o.open()
          let ts = await Promise.all(SHELLS.map((s) => o.create(s)))
          for (let i = 0; i < N / 4; i++) {
            const k = i % 3,
              t = ts[k],
              t0 = Date.now()
            await t.send(flood[t.shell])
            // The end of the output itself is not the test: first wait until it stops growing.
            let last = '',
              same = 0
            while (same < 4 && Date.now() - t0 < 120000) {
              const now = await t.text()
              same = now === last ? same + 1 : 0
              last = now
              await sleep(250)
            }
            r[arm].runs++
            const ok = await t.answers(30000).catch(() => null)
            if (ok === null) {
              r[arm].frozen++
              const later = await t.answers(60000).catch(() => 'never')
              say('FROZEN', arm, t.shell, `run ${i}`, 'later:', later, j(last.slice(-200)))
              ts[k] = await o.create(t.shell)
            } else {
              r[arm].ms.push(ok)
            }
          }
          expectKind(o, arm)
          await o.quit()
        } catch (e) {
          await check(`${arm} freeze round ${round}`, () => {
            throw e
          })
        } finally {
          o.destroy()
          await sleep(1500)
        }
      }
    }
    for (const arm of ARMS) {
      say('FREEZE', arm, j({ runs: r[arm].runs, frozen: r[arm].frozen, answerMs: stat(r[arm].ms) }))
    }
  }
}
