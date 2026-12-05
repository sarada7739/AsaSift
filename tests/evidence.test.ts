import { expect, it, vi } from 'vitest'
import { Analyst } from '../src/ai'
import { prepareEvidence } from '../src/ai/evidence'
import { config } from '../src/config'
import { Budget } from '../src/storage/budget'
import type { Bindings } from '../src/types'
import { item, Memory, summary } from './support'

const source = {title:item.title,excerpt:item.excerpt,body:'A separate tool was released.\n' + '長い本文です。'.repeat(90) + 'abc' + '😀'.repeat(120)}
const runWith = (evidence: unknown) => {
  const run = vi.fn<Bindings['AI']['run']>().mockResolvedValue({response:{...summary,evidence}})
  const analyst = new Analyst({run},config({LOG_LEVEL:'silent'}),new Budget(new Memory()))
  return analyst.summarize(item,{body:source.body})
}
it('全項目を原文の順序・文字で復元でき、どの候補も項目の境界を越えない',()=>{
  const {input,quotes}=prepareEvidence(source,12500)
  for(const key of ['title','excerpt','body'] as const){
    const entries=Object.entries(input[key])
    expect(entries.map(([,v])=>v).join('')).toBe(source[key])
    for(const [id,text] of entries){
      expect(quotes.get(id)).toBe(text)
      expect(source[key]).toContain(text)
      expect(text.length).toBeLessThanOrEqual(180)
      expect(text).not.toMatch(/[\uD800-\uDFFF]/u)
    }
  }
})
it('番号の追加で入力上限を超える場合は原文を省略しない',()=>{
  const {input,quotes}=prepareEvidence(source, new TextEncoder().encode(JSON.stringify(source)).length)
  expect(input).toEqual(source)
  expect(quotes.size).toBe(0)
})
it('番号で選んだ原文と、既存形式の完全一致する抜粋を受け付ける',async()=>{
  expect(await runWith(['E3','separate tool'])).toEqual(summary)
})
it.each([
  {e:['E999']},{e:['E3','E999']},{e:[]},{e:['E1','E2','E3','E4']},{e:[1]},
  {e:['存在しない翻訳文']},{e:['E3','存在しない翻訳文']},{e:['x'.repeat(181)]},
])('未知の番号、形式不良、架空の抜粋には候補を自動補完しない（$e）',async({e})=>{
  expect(await runWith(e)).toBeUndefined()
})
