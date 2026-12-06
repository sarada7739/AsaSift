import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { applyProposal, generate, pricedUsage } from '../scripts/repair-agent.mjs'
import { repairHints } from '../src/monitor/check'

let root
afterEach(async()=>{if(root) await rm(root,{recursive:true,force:true});root=undefined})
const id='0123456789abcdef0123'
const plan={edits:[{path:'src/example.ts',before:'return 1',after:'return 2'}],test:'// 回帰テストの内容'}
async function setup() {
  root=await mkdtemp(join(tmpdir(),'asasift-repair-'))
  await mkdir(join(root,'src'));await mkdir(join(root,'tests'))
  await writeFile(join(root,'src','example.ts'),'export function example(){return 1}\n')
  execFileSync('git',['init','-q'],{cwd:root});execFileSync('git',['add','src/example.ts'],{cwd:root})
  return {root,dir:join(root,'output'),incident:['出典が不足'],budget:0.50,key:'mock'}
}
const usage={input_tokens:1000,input_tokens_details:{cached_tokens:300,cache_write_tokens:100},output_tokens:200}
function reply(name,args,u=usage) {
  return globalThis.Response.json({status:'completed',usage:u,output:[{type:'function_call',name,arguments:JSON.stringify(args)}]})
}
it('実測の通常入力、キャッシュの読み書き、推論を含む出力を重複なく計算する',()=>{
  expect(pricedUsage(usage).usd).toBeCloseTo(0.00348,10)
  expect(()=>pricedUsage({...usage,input_tokens:20})).toThrow()
})
it('Solのファイル選択、修正案、費用、再現用・修正後の別々の適用を確認する',async()=>{
  const opts=await setup()
  const http=vi.fn().mockResolvedValueOnce(reply('read_sources',{paths:['src/example.ts']})).mockResolvedValueOnce(reply('propose_repair',plan))
  const reserve=vi.fn()
  const result=await generate({...opts,http,reserve})
  expect(reserve.mock.calls).toEqual([['read_sources'],['propose_repair']])
  for(const [target,init] of http.mock.calls) {
    expect(target).toBe('https://api.openai.com/v1/responses')
    expect(init.headers.Authorization).toBe('Bearer mock')
  }
  expect(result.status).toBe('修正案あり')
  expect(result.estimatedUsd).toBeCloseTo(0.00696,10)
  const request=JSON.parse(http.mock.calls[1][1].body)
  expect(request.model).toBe('gpt-6.2-sol')
  expect(request.input).toContain('return 1')
  const file=await applyProposal(root,plan,id,'test')
  expect(await readFile(join(root,'src/example.ts'),'utf8')).toContain('return 1')
  await rm(join(root,file));await applyProposal(root,plan,id,'all')
  expect(await readFile(join(root,'src/example.ts'),'utf8')).toContain('return 2')
})
it('予算超過はリクエスト前に止め、API切断時には確認できない費用を明示する',async()=>{
  const opts=await setup(),http=vi.fn().mockRejectedValue(Error())
  await expect(generate({...opts,budget:0.00001,http})).rejects.toThrow()
  expect(http).not.toHaveBeenCalled()
  await expect(generate({...opts,http})).rejects.toThrow()
  const report=JSON.parse(await readFile(join(opts.dir,'usage.json'),'utf8'))
  expect(report.unconfirmed).toBe(1)
  expect(http).toHaveBeenCalledTimes(1)
})
it('修正キーが空か予約が拒否された場合、生成を呼ばず料金も未確定にしない',async()=>{
  const opts=await setup(), http=vi.fn(), reserve=vi.fn().mockRejectedValue(Error())
  await expect(generate({...opts,key:'',http,reserve})).rejects.toThrow()
  expect(reserve).not.toHaveBeenCalled()
  await expect(generate({...opts,http,reserve})).rejects.toThrow()
  expect(http).not.toHaveBeenCalled()
  expect(JSON.parse(await readFile(join(opts.dir,'usage.json'),'utf8'))).toMatchObject({estimatedUsd:0,unconfirmed:0})
})
it('秘密ファイルの読取要求や設定の編集を拒否し、失敗時も消費済み料金を記録する',async()=>{
  const opts=await setup(),http=vi.fn().mockResolvedValueOnce(reply('read_sources',{paths:['.dev.vars.production']}))
  await expect(generate({...opts,http})).rejects.toThrow()
  expect(JSON.parse(await readFile(join(opts.dir,'usage.json'),'utf8')).estimatedUsd).toBeGreaterThan(0)
  await expect(applyProposal(root,{...plan,edits:[{...plan.edits[0],path:'.github/workflows/check.yml'}]},id,'all')).rejects.toThrow()
})
it('修正依頼には生の投稿名を出さず、重複を除いた症状を残す',()=>{
  expect(repairHints(['非公開のタイトル：識別子の表記を要確認（stop_reason）','非公開のタイトル：出典が不足','別タイトル：出典が不足']))
    .toEqual(['識別子の表記を要確認（stop_reason）','出典が不足'])
})
