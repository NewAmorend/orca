const { app, shell } = require('electron')
const { readFileSync, mkdirSync, writeFileSync } = require('node:fs')
const { resolve, join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { stripTypeScriptTypes } = require('node:module')
const { runInNewContext } = require('node:vm')
const { execFileSync } = require('node:child_process')
const { createServer } = require('node:http')
const assert = require('node:assert/strict')

async function main() {
  assert.equal(process.platform, 'win32', 'Must run on native Windows')
  console.log('OS:', process.platform, process.getSystemVersion(), 'Electron:', process.versions.electron)
  const repo = process.env.GITHUB_WORKSPACE
  const source = readFileSync(resolve(repo, 'src/main/ipc/shell/shell.ts'), 'utf8')
  const start = source.indexOf('async function openWithSystemDefault(')
  const end = source.indexOf('\nexport function registerShellHandlers', start)
  assert.ok(start >= 0 && end > start, 'Could not locate candidate function')
  const helpers = [
    ['src/shared/file-links/html-file-url.ts', 'isHtmlFilePath'],
    ['src/shared/file-links/file-uri-path.ts', 'escapeLiteralPercent']
  ].map(([path, name]) => {
    const ts = readFileSync(resolve(repo, path), 'utf8')
    const start = ts.indexOf('export function ' + name + '(')
    const end = ts.indexOf('\n}', start)
    assert.ok(start >= 0 && end > start)
    return ts.slice(start + 'export '.length, end + 2)
  }).join('\n')
  const dir = join(process.env.RUNNER_TEMP, 'orca-fragment-proof')
  mkdirSync(dir, { recursive: true })
  let file = join(dir, 'story#100%.html')
  const token = 'ORCA_WIN_HASH_' + Date.now() + '_'
  let observed = new Set()
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/observed' && url.searchParams.get('token') === token) {
      observed.add(url.searchParams.get('hash'))
      console.log('Browser callback location.hash:', JSON.stringify(url.searchParams.get('hash')))
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    res.end('ok')
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/observed?token=' + token + '&hash='
    const launched = []
    const open = runInNewContext(stripTypeScriptTypes(helpers + '\n' + source.slice(start, end)) + '\nopenWithSystemDefault', {
      resolveOwnedPathTarget: async () => ({ ok: true, path: file, isDirectory: false }),
      inspectLinkedFile: async () => 'open',
      pathToFileURL,
      shell: { openExternal: async (url) => { launched.push(url); await shell.openExternal(url) } }
    })
    function ps(command) {
      try { return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 6000, windowsHide: true }).trim() } catch (error) { return 'PowerShell error: ' + error.message }
    }
    function showDiagnostic() {
      console.log('Edge/Chrome windows:', ps('Get-Process msedge,chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.ProcessName + ": " + $_.MainWindowTitle }') || '(no visible browser window titles)')
      console.log('Browser command lines matching our synthetic fixture:', ps('Get-CimInstance Win32_Process | Where-Object { ($_.Name -eq "msedge.exe" -or $_.Name -eq "chrome.exe") -and $_.CommandLine -like "*orca-fragment-proof*" } | Select-Object -ExpandProperty CommandLine') || '(none)')
      console.log('Observed page hashes:', JSON.stringify([...observed]))
    }
    const results = []
    for (const [filename, hash] of [['plain.html', ''], ['plain.html', '#final/characters'], ['story#100%.html', '#final/settings?tab=4']]) {
      file = join(dir, filename)
      observed = new Set()
      writeFileSync(file, '<!doctype html><meta charset=utf-8><title>Orca smoke test</title><script>function report(){document.title=' + JSON.stringify(token) + '+location.hash;new Image().src=' + JSON.stringify(endpoint) + '+encodeURIComponent(location.hash)};report();addEventListener("hashchange",report)</script><h1>Synthetic Orca file link</h1>')
      const url = pathToFileURL(file).href + hash
      const result = hash ? await open({}, file, 'local', false, undefined, hash) : (await shell.openExternal(url), 'opened')
      console.log('CASE', filename, JSON.stringify(hash), 'Electron result:', result, 'URL:', url)
      if (hash) assert.equal(launched.at(-1), url)
      let evidence = ''
      for (let i = 0; i < 15; i++) {
        if (observed.has(hash)) { evidence = 'browser loopback callback'; break }
        const titles = ps('Get-Process msedge,chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | Select-Object -ExpandProperty MainWindowTitle')
        if (hash && titles.split(/\r?\n/).some(title => title.includes(token + hash))) {
          evidence = 'browser window title set from location.hash'; break
        }
        if (!hash && titles.split(/\r?\n/).some(title => title.includes(token) && !title.includes(token+'#'))) {
          evidence = 'browser window title set from location.hash'; break
        }
        await new Promise(resolve => setTimeout(resolve, 1000))
      }
      showDiagnostic()
      console.log(evidence ? 'PASS browser rendered expected location.hash:' : 'INCONCLUSIVE/FAIL no browser-rendered evidence for:', JSON.stringify(hash), evidence)
      results.push({ filename, hash, evidence })
    }
    console.log('RESULTS', JSON.stringify(results))
    assert.ok(results.every(r => r.evidence), 'At least one case lacked actual browser-rendered evidence')
  } finally {
    server.close()
  }
}
app.whenReady().then(main).then(() => app.exit(0), error => { console.error(error); app.exit(1) })
