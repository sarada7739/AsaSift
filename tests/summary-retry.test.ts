import { afterEach, expect, it, vi } from 'vitest'
import { Analyst } from '../src/ai'
import { config } from '../src/config'
import { Budget } from '../src/storage/budget'
import type { Bindings, Story } from '../src/types'
import { body, item, Memory, summary } from './support'

const accepted = { response: { ...summary, evidence: [item.title] } }
const invalid = { response: 'モデルの生出力は記録しない' }
function setup(vars: Record<string,string> = {}) {
  const run = vi.fn<Bindings['AI']['run']>().mockResolvedValue(accepted)
  const budget = new Budget(new Memory())
  const analyst = new Analyst({run}, config({LOG_LEVEL:'info', ...vars}), budget)
  const output = vi.spyOn(console,'log').mockImplementation(()=>{})
  const events = () => output.mock.calls.map(([line])=>JSON.parse(line))
  return {run, analyst, budget, events}
}
afterEach(()=>vi.restoreAllMocks())

it.each([
  [{status:'incomplete',incomplete_details:{reason:'max_output_tokens'}}, 'incomplete'],
  [{choices:[{finish_reason:'length',message:{content:'{'}}]}, 'incomplete'],
  [invalid, 'invalid_json'],
  [{output:[]}, 'missing_output'],
  [{unexpected:'未加工の外部データ'}, 'response_shape'],
  [{response:{...accepted.response,score:'不正な外部の値'}}, 'schema_mismatch'],
] as const)('形式不良の理由 %j を記録し、原文を変えず予算を予約して一度だけ再試行する', async (bad,reason) => {
  const f=setup()
  f.run.mockResolvedValueOnce(bad)
  expect(await f.analyst.summarize(item,{body})).toEqual(summary)
  expect(f.run).toHaveBeenCalledTimes(2)
  const [first,second]=f.run.mock.calls.map(([,request])=>request)
  const input=JSON.parse(String(first.input))
  expect(Object.values(input.title).join('')).toBe(item.title)
  expect(Object.values(input.excerpt).join('')).toBe(item.excerpt)
  expect(Object.values(input.body).join('')).toBe(body.slice(0,6000))
  expect(second.input).toBe(first.input)
  expect(second.instructions).not.toBe(first.instructions)
  const [failure,success]=f.events()
  expect(failure).toMatchObject({event:'workers_ai_invalid_output',stage:'summary',site:item.site,articleId:expect.stringMatching(/^[0-9a-f]{16}$/),attempt:1,reason})
  if(reason==='schema_mismatch') expect(failure).toMatchObject({field:'score',rule:'invalid_type'})
  expect(success).toMatchObject({event:'workers_ai_summary_accepted',attempt:2,articleId:failure.articleId})
  const logs=JSON.stringify(f.events())
  for(const privateValue of [item.url,item.title,body.trim(),invalid.response,'不正な外部の値']) expect(logs).not.toContain(privateValue)
  const cfg=config(), encoder=new TextEncoder()
  const cost=(req: Record<string,unknown>)=>Math.ceil(((encoder.encode(String(req.instructions)).length+encoder.encode(String(req.input)).length+96)*cfg.inputRate+Number(req.max_output_tokens)*cfg.outputRate)/1e6)
  expect((await f.budget.read()).neurons).toBe(cost(first)+cost(second))
})
it('再試行も形式不良なら理由と試行番号を2件残して終了する',async()=>{
  const f=setup()
  f.run.mockResolvedValue(invalid)
  expect(await f.analyst.summarize(item,{body})).toBeUndefined()
  expect(f.run).toHaveBeenCalledTimes(2)
  expect(f.events().map(e=>[e.attempt,e.reason])).toEqual([[1,'invalid_json'],[2,'invalid_json']])
})
it.each([
  [{response:{...accepted.response,evidence:['資料には含まれない引用']}},'evidence_mismatch'],
  [{status:'incomplete',incomplete_details:{reason:'content_filter'}},'refused'],
  [{output:[{type:'message',content:[{type:'refusal'}]}]},'refused'],
  [{status:'failed'},'provider_status'],
] as const)('根拠不一致・拒否・モデル処理失敗は理由を残して終了する（%j）',async(bad,reason)=>{
  const f=setup()
  f.run.mockResolvedValue(bad)
  expect(await f.analyst.summarize(item,{body})).toBeUndefined()
  expect(f.run).toHaveBeenCalledOnce()
  expect(f.events()).toEqual([expect.objectContaining({attempt:1,reason,stage:'summary'})])
})
it('再試行でも根拠を照合し、その原文にない抜粋を不採用にする',async()=>{
  const f=setup()
  f.run.mockResolvedValueOnce(invalid).mockResolvedValueOnce({response:{...accepted.response,evidence:['存在しない引用']}})
  expect(await f.analyst.summarize(item,{body})).toBeUndefined()
  expect(f.events().map(e=>[e.attempt,e.reason])).toEqual([[1,'invalid_json'],[2,'evidence_mismatch']])
})
it('通信失敗の詳細を漏らさず、その日のAI停止理由を記録する',async()=>{
  const f=setup()
  f.run.mockRejectedValue(new Error('外部のエラー本文'))
  await f.analyst.summarize(item,{body})
  await f.analyst.summarize(item,{body})
  expect(f.run).toHaveBeenCalledOnce()
  expect(f.events().map(e=>e.reason)).toEqual(['unavailable','ai_stopped'])
  expect(JSON.stringify(f.events())).not.toContain('外部のエラー本文')
})
it('初回の残予算だけで再試行分を賄えない場合は追加の推論を行わない',async()=>{
  const f=setup({DAILY_AI_BUDGET_NEURONS:'1',AI_INPUT_NEURONS_PER_M:'1',AI_OUTPUT_NEURONS_PER_M:'1'})
  f.run.mockResolvedValue(invalid)
  await f.analyst.summarize(item,{body})
  expect(f.run).toHaveBeenCalledOnce()
  expect(f.events().map(e=>[e.attempt,e.reason])).toEqual([[1,'invalid_json'],[2,'budget_exhausted']])
})
it('選別とトレンドでは形式エラーを記録し、再試行しない',async()=>{
  const f=setup()
  f.run.mockResolvedValue(invalid)
  await f.analyst.rank([item])
  const story: Story={source:item,sources:[item],full:false,keys:[],score:summary.score,analysis:summary}
  await f.analyst.trend([story,story])
  expect(f.run).toHaveBeenCalledTimes(2)
  expect(f.events().map(e=>[e.stage,e.attempt,e.reason])).toEqual([['rank',1,'invalid_json'],['trend',1,'invalid_json']])
})
