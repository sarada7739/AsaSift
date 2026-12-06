import { expect, it, vi } from 'vitest'
import { findings, issueDay, validHealth, type WatchHealth } from '../src/monitor/external'
import worker from '../src/monitor'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const day = '2026-12-07', deadline = Date.parse(day+'T08:15:00+09:00')
const ok: WatchHealth = {day,news:{state:'done'},monitor:{resultAt:deadline,failed:false,notifyFailed:false}}
it('期限までの正常・異常結果は受理し、結果なしや遅着は期限を過ぎて起動しても検出する',()=>{
  expect(findings(day,deadline+600000,ok)).toEqual({})
  for (const resultAt of [null,deadline+1]) {
    const late={...ok,monitor:{...ok.monitor!,resultAt}}
    expect(findings(day,deadline-1,late)).toEqual({})
    expect(findings(day,deadline,late)).toHaveProperty('deadline')
  }
  expect(findings(day,deadline,null)).toHaveProperty('unreadable')
  expect(findings(day,deadline-600000,{...ok,news:{state:'failed'}})).toHaveProperty('newsFailed')
  expect(findings(day,deadline,{...ok,monitor:{...ok.monitor!,failed:true,notifyFailed:true}})).toMatchObject({watchFailed:expect.any(String),deliveryFailed:expect.any(String)})
  expect(validHealth(ok,day)).toBe(true)
  expect(validHealth({...ok,day:'2026-12-06'},day)).toBe(false)
  expect(validHealth({...ok,monitor:{}},day)).toBe(false)
  expect(issueDay(Date.parse('2026-12-08T06:59:59+09:00'))).toBe(day)
  expect(issueDay(Date.parse('2026-12-08T07:00:00+09:00'))).toBe('2026-12-08')
})
it('照会キーなし・対象外の日付では状態を取得できず、片側障害時ももう片側は判定できる',async()=>{
  const today = new Date(Date.now()+9*3600000).toISOString().slice(0,10)
  const make = (response: Response) => ({idFromName:vi.fn(),get:()=>({fetch:()=>response})})
  const env={STATUS_READ_TOKEN:'read',COORDINATOR:make(new Response(null,{status:503})),WATCH:make(Response.json(ok.monitor))}
  const fetchStatus = (d:string,key:string)=>worker.fetch(new Request('https://example.invalid/health?day='+d,{headers:{Authorization:'Bearer '+key}}),env as unknown as Parameters<typeof worker.fetch>[1])
  expect((await fetchStatus(today,'wrong')).status).toBe(404)
  expect((await fetchStatus('2000-01-01','read')).status).toBe(400)
  expect(env.COORDINATOR.idFromName).not.toHaveBeenCalled()
  const res = await fetchStatus(today,'read')
  expect(res.headers.get('cache-control')).toBe('no-store')
  expect(await res.json()).toEqual({day:today,news:null,monitor:ok.monitor})
})
it('外部チェックは同じ異常をまとめ、Discord受領後だけ重複通知を抑止する',async()=>{
  const dir = await mkdtemp(join(tmpdir(),'asasift-external-'))
  try {
    const stub=join(dir,'mock.mjs'), notices=join(dir,'posts')
    await writeFile(stub,[
      "import {appendFileSync} from 'node:fs'",
      "globalThis.fetch=async(url,options)=>{ if(url.hostname==='discord.com'){appendFileSync(process.env.NOTICES,'P');return Response.json({id:'123'})}",
      "return Response.json({day:process.env.WATCH_DAY,news:{state:'failed'},monitor:{resultAt:null,failed:false,notifyFailed:false}}) }",
    ].join('\n'))
    const env={...process.env,WATCH_DAY:day,WATCH_FROM:day,WATCH_ENDPOINT:'https://asasift-monitor.test.workers.dev/health',
      WATCH_TOKEN:'mock',ALERT_WEBHOOK:'https://discord.com/api/webhooks/123/mock',NOTICES:notices,GITHUB_OUTPUT:join(dir,'out')}
    const run=(mode:string)=>spawnSync(process.execPath,['--import',pathToFileURL(stub).href,
      fileURLToPath(new URL('../scripts/external-watch.mjs',import.meta.url)),mode],{env,cwd:dir,encoding:'utf8'})
    for(const mode of ['probe','check','check']){
      const r=run(mode)
      expect(r.status,r.stderr).toBe(0)
    }
    expect(await readFile(notices,'utf8')).toBe('P')
  } finally { await rm(dir,{recursive:true,force:true}) }
})
