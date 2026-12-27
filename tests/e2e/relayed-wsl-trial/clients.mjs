// clients.mjs <built base tree>: makes ../client-old and ../client-new beside it. client-new is client-old with only out/renderer
// swapped for a build of base + pr.patch (the whole difference of PR #86355), so main, preload and all else are the same bytes.
import { execSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync
} from 'node:fs'
import path from 'node:path'
const tree = path.resolve(process.argv[2]),
  at = (n) => path.join(path.dirname(tree), n),
  out = (d) => path.join(d, 'out'),
  sh = (c, env) => execSync(c, { cwd: tree, stdio: 'inherit', env: { ...process.env, ...env } })
const copy = (a, b) => cpSync(a, b, { recursive: true })
for (const name of ['client-old', 'client-new']) {
  const d = at(name)
  rmSync(d, { recursive: true, force: true })
  mkdirSync(d)
  copy(path.join(tree, 'package.json'), path.join(d, 'package.json'))
  copy(out(tree), out(d))
  for (const x of ['resources', 'node_modules', 'native', 'config', 'src']) {
    if (existsSync(path.join(tree, x))) {
      symlinkSync(path.join(tree, x), path.join(d, x), 'junction')
    }
  }
}
sh(`git apply "${path.join(import.meta.dirname, 'pr.patch')}"`)
sh('pnpm exec electron-vite build --mode e2e', { VITE_EXPOSE_STORE: 'true' })
rmSync(path.join(at('client-new'), 'out/renderer'), { recursive: true })
copy(path.join(tree, 'out/renderer'), path.join(at('client-new'), 'out/renderer'))
sh(`git apply -R "${path.join(import.meta.dirname, 'pr.patch')}"`)
rmSync(out(tree), { recursive: true })
copy(out(at('client-old')), out(tree))
const has = (d) =>
  readdirSync(path.join(at(d), 'out/renderer/assets'))
    .filter((f) => /^TerminalPane-.*\.js$/.test(f))
    .some((f) =>
      readFileSync(path.join(at(d), 'out/renderer/assets', f), 'utf8').includes('callForRecovery')
    )
if (has('client-old') || !has('client-new')) {
  throw new Error('the two builds are not base and PR')
}
console.log('client-old = base, client-new = base + PR renderer')
