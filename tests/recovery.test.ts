import { expect, it, vi } from 'vitest'
import { fixture, item, now, run, summary } from './support'
import { Delivered } from '../src/storage/history'
import { research } from '../src/research'
import { newJob } from '../src/pipeline'
import type { Story } from '../src/types'
import { dayMs } from '../src/utils/core'

const story: Story = { source:item,sources:[item],score:95,analysis:summary,keys:[],full:true }
it('出典に存在しない抜粋が返ったらAIの事実要約を破棄する', async () => {
  const f = fixture()
  f.mockAI.run.mockResolvedValue({output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({...summary,evidence:['Fabricated evidence']})}]}]})
  expect(await f.analyst.summarize(item,{body:'The real report.'})).toBeUndefined()
})
it('トレンドの考察を実際に配信した複数の記事と対応させる', async () => {
  const f = fixture()
  f.mockAI.run.mockResolvedValue({output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({text:'ビルド時間を短縮する発表が重なった。',ids:[0,1]})}]}]})
  expect(await f.analyst.trend([story,{...story,analysis:{...summary,titleJa:'別のコンパイラ'}}])).toContain('別のコンパイラ')
  expect(await f.analyst.trend([story])).toBeUndefined()
})
it('KVへの反映に失敗してもDiscord受領済みの記事を再送しない', async () => {
  const f = fixture()
  const kvWrite = vi.spyOn(f.kv,'put').mockRejectedValueOnce(new Error('一時エラー'))
  await expect(run(f.s)).rejects.toThrow('一時エラー')
  expect(f.sent).toHaveLength(1)
  expect(f.values.size).toBe(0)
  await run(f.s)
  expect(f.sent.filter(m=>m.includes('95/100'))).toHaveLength(1)
  expect(kvWrite.mock.calls[1][2].expirationTtl).toBe(30*86400)
})
it('KVの反映遅延はDOの受領記録で補い、その失効後はKVの署名を参照する', async () => {
  const f = fixture()
  const store = f.s.history
  await f.ledger.put({recent:await store.recentWith(['signature'])})
  expect(await store.known(['signature'])).toBe(true)
  let clock = now+3*dayMs
  const late = new Delivered(f.ledger,f.kv,30,()=>clock)
  expect(await late.known(['signature'])).toBe(false)
  await store.mirror(['signature'],now)
  expect(await late.known(['signature'])).toBe(true)
  clock = now+31*dayMs
  await late.mirror(['expired'],now)
  expect(f.values.has('sent:expired')).toBe(false)
})
it('初回に失敗した媒体の収集下限も翌日に引き継ぐ', async () => {
  const f = fixture()
  f.s.list = async () => { throw new Error('503') }
  await run(f.s)
  expect((await newJob(f.s,now+dayMs)).since.aa).toBe(now-dayMs)
})
it('検索が未完了、引用ドメイン違反、検索回数増加で推定予算超過の場合を除外する', async () => {
  for (const url of ['https://github.blog.example/','http://github.blog/']) {
    const f = fixture({ENABLE_DEEP_RESEARCH:'true',OPENAI_MODEL:'test'})
    const http = vi.fn(async () => Response.json({status:'completed',output:[{type:'web_search_call',status:'completed'},
      {type:'message',content:[{type:'output_text',text:'追加情報',annotations:[{type:'url_citation',url}]}]}]}))
    expect(await research(story,f.s.cfg,'dummy',f.budget,http)).toBeUndefined()
    expect((await f.budget.read()).openaiStopped).toBe(true)
  }
  const f = fixture({ENABLE_DEEP_RESEARCH:'true',OPENAI_MODEL:'test',MAX_WEB_SEARCH_CALLS:'3'})
  const http = vi.fn()
  expect(await research(story,f.s.cfg,'dummy',f.budget,http)).toBeUndefined()
  expect(http).not.toHaveBeenCalled()
  const incomplete = vi.fn(async()=>Response.json({status:'incomplete',output:[]}))
  expect(await research(story,{...f.s.cfg,searches:1},'dummy',f.budget,incomplete)).toBeUndefined()
})
