import { afterEach, expect, it, vi } from 'vitest'
import { inferRepair, routeRepair, trustedJob } from '../src/monitor/repair-access'

const repo='sarada7739/AsaSift', ref='refs/heads/main'
const claims={repository_id:'1484961721',repository_owner_id:'232072704',ref,run_id:'123',event_name:'schedule',
  workflow_ref:repo+'/.github/workflows/external-watch.yml@'+ref,job_workflow_ref:repo+'/.github/workflows/repair.yml@'+ref}
afterEach(()=>vi.unstubAllGlobals())
it('本番の定期実行だけを有料処理に通し、手動実行は接続確認だけに通す',()=>{
  expect(trustedJob(claims,false)).toBe(true)
  for(const change of [{ref:'refs/heads/other'},{repository_id:'1'},{job_workflow_ref:'other'},{workflow_ref:'other'},{event_name:'pull_request'}]){
    expect(trustedJob({...claims,...change},false)).toBe(false)
  }
  expect(trustedJob({...claims,event_name:'workflow_dispatch'},false)).toBe(false)
  expect(trustedJob({...claims,event_name:'workflow_dispatch'},true)).toBe(true)
})
it('認証のない外部リクエストを朝刊Workerに転送しない',async()=>{
  const get=vi.fn()
  const r=await routeRepair(new Request('https://example.invalid/sol-repair',{method:'POST'}),{get} as unknown as DurableObjectNamespace,false)
  expect(r.status).toBe(404)
  expect(get).not.toHaveBeenCalled()
})
it('固定モデル・2段階だけを予約し、別runでの同じ障害の重複課金を防ぐ',async()=>{
  const values=new Map()
  const storage={transaction:async(fn:(t:unknown)=>Promise<unknown>)=>fn({get:(k:string)=>values.get(k),put:(k:string,v:unknown)=>values.set(k,v)})} as unknown as DurableObjectStorage
  const upstream=vi.fn(async()=>Response.json({status:'completed'}))
  vi.stubGlobal('fetch',upstream)
  const request=(name:string,run:string,model='gpt-6.2-sol')=>new Request('https://internal.invalid/repair-infer',{method:'POST',
    headers:{'X-Run':run,'X-Fingerprint':'0123456789abcdef0123'},body:JSON.stringify({
      model,input:'mock',instructions:'mock',store:false,reasoning:{effort:'medium'},service_tier:'default',prompt_cache_options:{ttl:'30m'},
      max_output_tokens:100,tool_choice:{type:'function',name},parallel_tool_calls:false,
      tools:[{type:'function',name,strict:true,description:'mock',parameters:{type:'object'}}]})})
  const send=(name:string,run='1',model?:string)=>inferRepair(request(name,run,model),'mock',storage)
  expect((await send('read_sources','1','other')).status).toBe(400)
  expect((await send('propose_repair')).status).toBe(409)
  expect((await send('read_sources')).ok).toBe(true)
  expect((await send('read_sources','2')).status).toBe(409)
  expect((await send('propose_repair')).ok).toBe(true)
  expect((await send('propose_repair')).status).toBe(409)
  expect(upstream).toHaveBeenCalledTimes(2)
})
