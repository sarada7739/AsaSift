import { readFileSync } from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { config } from '../src/config'
import type { Transport } from '../src/crawler/http'
import { aSite, body, fixture, item, run, summary } from './support'

const production = config(JSON.parse(readFileSync(new URL('../wrangler.jsonc',import.meta.url),'utf8')).vars)
const vars = { OPENAI_SUMMARY_MODEL:production.summaryModel, OPENAI_API_KEY:'test-secret' }
function response(evidence = [item.title]) {
  return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({...summary,evidence})}]}],
    usage:{input_tokens:1400,output_tokens:300,input_tokens_details:{cached_tokens:50,cache_write_tokens:240}}})
}
afterEach(()=>vi.restoreAllMocks())

it('本番設定は要約だけをSolへ送り、選別とトレンドにWorkers AIを使う',async()=>{
  expect(production.summaryModel).toBe('gpt-6.2-sol')
  const http=vi.fn<Transport>(async()=>response())
  const f=fixture(vars,http)
  await f.analyst.rank([item])
  expect(await f.analyst.summarize(item,{body})).toEqual(summary)
  const story={source:item,sources:[item],analysis:summary,score:95,keys:[],full:true}
  await f.analyst.trend([story,story])
  expect(f.mockAI.run).toHaveBeenCalledTimes(2)
  expect(http).toHaveBeenCalledOnce()
  const [url,init]=http.mock.calls[0]
  expect(url).toBe('https://api.openai.com/v1/responses')
  expect(init).toMatchObject({method:'POST',redirect:'error'})
  expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-secret')
  const request=JSON.parse(String(init?.body))
  expect(request).toMatchObject({model:'gpt-6.2-sol',store:false,service_tier:'default',max_output_tokens:1500,reasoning:{effort:'low'},prompt_cache_options:{ttl:'30m'}})
  expect(request).not.toHaveProperty('tools')
  expect(request.input).toContain(item.title)
  expect(JSON.stringify(request)).not.toContain('test-secret')
})
it('Workers AIの日次枠が尽きても記事本文を取得し、Solの要約を模擬配信する',async()=>{
  const http=vi.fn<Transport>(async()=>response())
  const f=fixture({...vars,DAILY_AI_BUDGET_NEURONS:'0'},http)
  f.s.sites=[aSite]
  const page=vi.spyOn(f.s,'page')
  await run(f.s)
  expect(page).toHaveBeenCalledOnce()
  expect(http).toHaveBeenCalledOnce()
  expect(f.sent[0]).toContain(summary.summary)
  expect(f.mockAI.run).not.toHaveBeenCalled()
  expect((await f.budget.read()).neurons).toBe(0)
})
it('Solの形式エラーは同じ原文で1回だけ再試行し、各応答の使用量を記録する',async()=>{
  const logs=vi.spyOn(console,'log').mockImplementation(()=>{})
  const http=vi.fn<Transport>().mockResolvedValueOnce(Response.json({output:[],usage:{input_tokens:90,output_tokens:1}}))
    .mockResolvedValueOnce(response())
  const f=fixture({...vars,LOG_LEVEL:'info'},http)
  expect(await f.analyst.summarize(item,{body})).toEqual(summary)
  const [first,second]=http.mock.calls.map(([,init])=>JSON.parse(String(init?.body)))
  expect(first.input).toBe(second.input)
  expect(first.instructions).not.toBe(second.instructions)
  const events=logs.mock.calls.map(([s])=>JSON.parse(s))
  expect(events.filter(e=>e.event==='openai_summary_usage').map(e=>[e.attempt,e.inputTokens,e.outputTokens])).toEqual([[1,90,1],[2,1400,300]])
  expect(events.at(-1)).toMatchObject({event:'openai_summary_accepted',attempt:2})
  expect(f.mockAI.run).not.toHaveBeenCalled()
})
it('キーの月額上限に達すると見出しへ縮退し、選別のWorkers AIを止めない',async()=>{
  const logs=vi.spyOn(console,'log').mockImplementation(()=>{})
  const http=vi.fn<Transport>(async()=>Response.json({error:{code:'api_key_spend_limit_exceeded',message:'外部のエラー本文'}},{status:429}))
  const f=fixture({...vars,LOG_LEVEL:'info'},http)
  await run(f.s)
  expect(http).toHaveBeenCalledOnce()
  expect(f.sent[0]).toContain('AI要約なし')
  expect(await f.analyst.rank([item])).toEqual([{id:0,score:95}])
  expect(await f.budget.read()).toMatchObject({summaryStopped:true,aiStopped:false})
  const messages=logs.mock.calls.map(([s])=>s).join('\n')
  expect(messages).toContain('api_key_spend_limit_exceeded')
  expect(messages).not.toMatch(/外部のエラー本文|test-secret/)
})
it('Sol設定でキーが欠けている場合には、要約を他のモデルに送らない',async()=>{
  const http=vi.fn<Transport>()
  const f=fixture({OPENAI_SUMMARY_MODEL:production.summaryModel},http)
  expect(await f.analyst.summarize(item,{body})).toBeUndefined()
  expect(f.mockAI.run).not.toHaveBeenCalled()
  expect(http).not.toHaveBeenCalled()
})
