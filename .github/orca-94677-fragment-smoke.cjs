const { app, shell } = require('electron')
const { readFileSync, writeFileSync, mkdirSync } = require('node:fs')
const { open } = require('node:fs/promises')
const { join, resolve, win32 } = require('node:path')
const { pathToFileURL } = require('node:url')
const { stripTypeScriptTypes } = require('node:module')
const { runInNewContext } = require('node:vm')
const { spawn } = require('node:child_process')
const { createServer } = require('node:http')
const assert = require('node:assert/strict')

async function main() {
  assert.equal(process.platform, 'win32')
  console.log('Native Windows:', process.getSystemVersion(), 'Electron:', process.versions.electron)
  const repo = process.env.GITHUB_WORKSPACE
  const read = p => readFileSync(resolve(repo, p), 'utf8')
  function extract(p, name) {
    const ts = read(p)
    const start = ts.search(new RegExp('(?:async )?function '+name+'\\('))
    const end = ts.indexOf('\n}', start)
    assert.ok(start >= 0 && end > start, 'Could not locate '+name)
    return ts.slice(start, end+2)
  }
  const gui = 'src/main/external-editors/windows-gui-executable.ts'
  const launcher = 'src/main/external-editors/external-editor-launch.ts'
  const sources = [
    ['src/shared/file-links/html-file-url.ts','isHtmlFilePath'],
    ['src/shared/file-links/file-uri-path.ts','escapeLiteralPercent'],
    [gui,'isWindowsGuiExecutable'],
    [gui,'showWindowsGuiExecutableWindow'],
    ['src/shared/shell/launch/windows-batch-spawn.ts','isWindowsBatchScript'],
    ['src/shared/shell/launch/windows-batch-spawn.ts','getSpawnArgsForWindows'],
    ['src/main/external-editors/external-editor-start.ts','waitForEditorStart'],
    [launcher,'startExternalEditorProcess'],
    [launcher,'launchExternalEditor'],
    ['src/main/ipc/shell/shell.ts','openHtmlFragmentInSystemBrowser'],
    ['src/main/ipc/shell/shell.ts','openWithSystemDefault']
  ].map(([p,n])=>extract(p,n))
  for (const [p,n] of [[gui,'IMAGE_SUBSYSTEM_WINDOWS_GUI'],[gui,'HEADER_READ_BYTES'],['src/main/external-editors/external-editor-start.ts','POSIX_SHELL_REFUSAL_GRACE_MS']]) {
    const line=read(p).split('\n').find(l=>l.startsWith('const '+n+' ='))
    assert.ok(line,'Could not locate '+n);sources.unshift(line)
  }
  const dir=join(process.env.RUNNER_TEMP,'orca-fragment-proof')
  mkdirSync(dir,{recursive:true})
  const observed=[]
  const server=createServer((req,res)=>{
    const u=new URL(req.url,'http://127.0.0.1')
    if(u.pathname==='/observed'){
      const observation={id:u.searchParams.get('id'),hash:u.searchParams.get('hash'),href:u.searchParams.get('href')}
      observed.push(observation);console.log('Browser-rendered observation:',JSON.stringify(observation))
    }
    res.writeHead(200,{'Content-Type':'text/plain'});res.end('ok')
  })
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve)})
  const endpoint='http://127.0.0.1:'+server.address().port+'/observed?id='
  const selected=await app.getApplicationInfoForProtocol('https://')
  console.log('Electron HTTPS default handler:', selected.name, selected.path)
  const spawned=[]
  const env={
    app,shell,process,win32,pathToFileURL,open,setTimeout,clearTimeout,Buffer,
    resolveOwnedPathTarget:async (path)=>({ok:true,path,isDirectory:false}),
    inspectLinkedFile:async()=> 'open',
    spawn:(program,args,options)=>{spawned.push({program,args,options});return spawn(program,args,options)},
    // The candidate must not fall back to a shell/batch or hide the GUI.
    spawnProcess:()=>{throw new Error('Unexpected process-host shell/hidden launch')},
  }
  const candidate=runInNewContext(stripTypeScriptTypes(sources.join('\n'))+'\nopenWithSystemDefault',env)
  function fixture(name,id){
    const file=join(dir,name)
    const base=endpoint+encodeURIComponent(id)+'&hash='
    writeFileSync(file,'<!doctype html><meta charset=utf-8><title>Orca synthetic fixture</title><script>function report(){new Image().src='+JSON.stringify(base)+'+encodeURIComponent(location.hash)+"&href="+encodeURIComponent(location.href)};report();addEventListener("hashchange",report)</script><h1>Synthetic Orca file link</h1>')
    return file
  }
  async function observe(id,uri,expectedHash,after){
    for(let i=0;i<35;i++){
      const item=observed.slice(after).find(x=>x.id===id)
      if(item){
        const actual=new URL(item.href)
        const expected=new URL(uri)
        assert.equal(actual.pathname,expected.pathname,'Browser loaded wrong file')
        assert.equal(item.hash,expectedHash,'Browser loaded wrong hash (actual location.hash)')
        console.log('PASS actual browser location.hash:',JSON.stringify(expectedHash),id)
        return
      }
      await new Promise(r=>setTimeout(r,700))
    }
    throw new Error('No browser-side evidence for '+id+' '+expectedHash)
  }
  try {
    // Same runner, same real browser: demonstrate the original Windows behavior.
    const control=fixture('control.html','control')
    const oldUri=pathToFileURL(control).href+'#final/characters'
    let after=observed.length
    await shell.openExternal(oldUri)
    await observe('control',oldUri,'',after)
    console.log('Confirmed old openExternal drops fragment')
    const plain=fixture('plain.html','plain')
    const special=fixture('story #100% & notes.html','special')
    for(const [file,id,hash] of [[plain,'plain','#final/characters'],[special,'special','#final/characters'],[special,'special','#final/settings?tab=4&x=%25']]){
      const uri=pathToFileURL(file).href+hash
      after=observed.length
      const result=await candidate({},file,'local',false,undefined,hash)
      assert.equal(result,'opened','Candidate launcher declined or failed')
      const launch=spawned.at(-1)
      assert.equal(launch.program,selected.path)
      assert.equal(launch.args.length,1)
      assert.equal(launch.args[0],uri)
      assert.equal(launch.options.shell??false,false)
      console.log('Candidate handed off exact URL:',uri)
      await observe(id,uri,hash,after)
    }
    console.log('PASS three production-code fragment cases with browser-rendered evidence')
  } finally {server.close()}
}
app.whenReady().then(main).then(()=>app.exit(0),error=>{console.error(error);app.exit(1)})
