import { afterEach, expect, it, vi } from 'vitest'
import { Analyst } from '../src/ai'
import { config } from '../src/config'
import { Budget } from '../src/storage/budget'
import type { Analysis, Bindings } from '../src/types'
import { item, Memory, summary } from './support'

const digest = 'Each receipt contains the SHA-256 digest of the saved bytes.'
const signing = 'The service signs each digest with an Ed25519 private key.'
const accurate: Analysis = {
  ...summary, titleJa:'履歴の検証',summary:'保存したバイト列のSHA-256ハッシュ値を記録する。',points:['ハッシュ値を照合する。'],
  impact:'記録の変化を検知できる。',outlook:'履歴の検証に利用できる。',event:'receipt digest verification',
}
const mistaken = '各レシートはSHA‑256ハッシュで署名される。'
function setup(analysis: Analysis, evidence: string[]) {
  const run = vi.fn<Bindings['AI']['run']>().mockResolvedValue({response:{...analysis,evidence}})
  const analyst = new Analyst({run},config({LOG_LEVEL:'info'}),new Budget(new Memory()))
  const logs = vi.spyOn(console,'log').mockImplementation(()=>{})
  return { run, analyst, logs }
}
afterEach(()=>vi.restoreAllMocks())

it.each([
  {titleJa:mistaken},{summary:mistaken},{points:[mistaken]},{impact:mistaken},{outlook:mistaken},{event:'signed receipts'},
])('根拠がハッシュだけなら、各欄に入り込んだ署名への言い換えを採用しない %j',async patch=>{
  const f = setup({...accurate,...patch},[digest])
  // designed は署名の記述ではない。別段落に本物の署名の話があっても選ばれた抜粋で検査する。
  expect(await f.analyst.summarize(item,{body:[digest,'Designed for audits.',signing].join('\n')})).toBeUndefined()
  expect(f.run).toHaveBeenCalledTimes(2)
  const events = f.logs.mock.calls.map(([line])=>JSON.parse(line))
  expect(events.map(row=>[row.attempt,row.event,row.reason])).toEqual([
    [1,'workers_ai_term_mismatch','unsupported_signature'],[2,'workers_ai_term_mismatch','unsupported_signature'],
  ])
})
it('用語の不一致を初回で検出したときだけ、同じ資料で誤訳の修正を指示する',async()=>{
  const f=setup(accurate,[digest])
  f.run.mockResolvedValueOnce({response:{...accurate,summary:mistaken,evidence:[digest]}})
  expect(await f.analyst.summarize(item,{body:digest})).toEqual(accurate)
  const [first, retry]=f.run.mock.calls.map(([,req])=>req)
  expect(retry.input).toBe(first.input)
  expect(retry.instructions).toContain('前回は選んだ根拠にない署名')
})
it('形式エラー後の再試行で誤訳した場合も、3回目の推論はしない',async()=>{
  const f=setup({...accurate,summary:mistaken},[digest])
  f.run.mockResolvedValueOnce({response:'{'})
  expect(await f.analyst.summarize(item,{body:digest})).toBeUndefined()
  expect(f.run).toHaveBeenCalledTimes(2)
})
it('原文のハッシュ値と、原文に明記された署名をそれぞれ正しく扱える',async()=>{
  const pure = setup(accurate,[digest])
  expect(await pure.analyst.summarize(item,{body:digest})).toEqual(accurate)
  const both = {...accurate,summary:'SHA-256ハッシュ値を計算し、その値にEd25519で署名する。'}
  const f = setup(both,[digest,signing])
  expect(await f.analyst.summarize(item,{body:digest+'\n'+signing})).toEqual(both)
})
it('署名を否定した原文を「署名された」の根拠にはできない',async()=>{
  const evidence=[digest,'The receipts are not signed.']
  const f=setup({...accurate,summary:mistaken},evidence)
  expect(await f.analyst.summarize(item,{body:evidence.join('\n')})).toBeUndefined()
})
it('変更の検知を改ざん防止と書いた場合は、同じ原文で手順を書き直す',async()=>{
  const f=setup(accurate,[digest])
  f.run.mockResolvedValueOnce({response:{...accurate,summary:'SHA-256ハッシュで履歴の改ざん防止を実現した。',evidence:[digest]}})
  expect(await f.analyst.summarize(item,{body:digest})).toEqual(accurate)
  expect(f.run.mock.calls[1][1].instructions).toContain('前回は変更の検知を')
})
it('再試行でも方式名と処理の区別を指示し、根拠と同じハッシュの表記を採用する',async()=>{
  const f = setup(accurate,[digest])
  f.run.mockResolvedValueOnce({response:'{'})
  expect(await f.analyst.summarize(item,{body:digest})).toEqual(accurate)
  expect(f.run).toHaveBeenCalledTimes(2)
  for(const [,request] of f.run.mock.calls){
    expect(request.instructions).toContain('規格名')
    expect(request.instructions).toContain('hash / digest')
  }
})
