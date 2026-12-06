import { afterEach, expect, it, vi } from 'vitest'
import { readDiscord } from '../src/discord'
import { planArticle, snapshot, type Audit } from '../src/monitor/audit'
import { inspect } from '../src/monitor/check'
import { MorningWatch } from '../src/monitor'
import { hash, jstDay } from '../src/utils/core'
import { fixture, run, now, aSite, item } from './support'

afterEach(() => vi.unstubAllGlobals())
const empty: Audit = { time: now, sites: 1, plan: [], parts: [] }
it('実際の模擬配信から作った予定と受領IDをその日の朝刊だけに対応させる', async () => {
  const f = fixture()
  await run(f.s)
  const record = await f.ledger.get<Audit>('morningAudit')
  expect(record?.plan).toHaveLength(1)
  expect(record?.parts.map(p => p.id)).toEqual(['1', '2'])
  const issue = snapshot(jstDay(now), undefined, record)
  expect(await inspect(issue, async id => f.sent[Number(id)-1], false)).toEqual({ issues: [] })
  expect(snapshot('2030-01-01', undefined, record).state).toBe('missing')
  expect((await inspect(issue, async id => id === '1' ? null : f.sent[1], true)).issues.join('')).toContain('見当たりません')
})
it('対象0件と全媒体失敗・未起動・途中停止・待機を区別する', async () => {
  const read = vi.fn()
  expect(await inspect({state:'finished',audit:empty},read,false)).toEqual({issues:[]})
  expect((await inspect({state:'finished',audit:{...empty,sites:0}},read,false)).issues).toHaveLength(1)
  expect((await inspect({state:'missing'},read,false)).issues[0]).toContain('開始記録')
  expect((await inspect({state:'running'},read,false)).retry).toBe(true)
  expect((await inspect({state:'running'},read,true)).issues[0]).toContain('8:10')
  expect((await inspect({state:'stopped'},read,false)).issues[0]).toContain('停止')
  expect(read).not.toHaveBeenCalled()
})
it('訂正後も元の掲載計画を照合し、実投稿は承認された訂正文との不一致を検出する',async()=>{
  const f=fixture();await run(f.s)
  const audit=(await f.ledger.get<Audit>('morningAudit'))!
  const corrected='訂正後の原文 <https://example.org/corrected>'
  audit.parts[0].original=f.sent[0];audit.parts[0].digest=await hash(corrected)
  const view=snapshot(jstDay(now),undefined,audit)
  expect(await inspect(view,async id=>id==='1'?corrected:f.sent[1],true)).toEqual({issues:[]})
  expect((await inspect(view,async id=>id==='1'?'別の文章':f.sent[1],true)).issues.join('')).toContain('実投稿が不一致')
})
it('読み戻しの通信障害を削除として扱わず、再確認後に通知する', async () => {
  const f = fixture()
  await run(f.s)
  const issue = snapshot(jstDay(now), undefined, await f.ledger.get<Audit>('morningAudit'))
  const read = vi.fn().mockRejectedValue(new Error())
  expect((await inspect(issue,read,false)).retry).toBe(true)
  expect((await inspect(issue,read,true)).issues.join('')).toContain('投稿を確認できません')
  const url = 'https://discord.com/api/webhooks/123/example'
  const reply = (code: number) => async () => Response.json({code}, {status:404})
  expect(await readDiscord(url,'1',reply(10008))).toBeNull()
  await expect(readDiscord(url,'1',reply(10015))).rejects.toThrow()
})
it('分割投稿の一部欠落、内訳・出典・識別子・金額・短報形式の誤りを検出する', async () => {
  const source = {...item,title:'US$ 10 milhões for stop_reason'}
  const p = planArticle({source,sources:[source],keys:[],score:80,full:false},[aSite])
  const text = '掲載2件｜媒体A 2件\n**速報 100米ドル**\nstopreason'
  const audit = {...empty,plan:[{...p,headlineOnly:true}],parts:[
    {article:0,digest:await hash(text),id:'1'}, {article:0,digest:await hash('続き'),id:'2'}, {article:-1,digest:await hash('考察'),id:'3'}]}
  const issue = {state:'finished' as const,audit}
  const result = await inspect(issue,async id=>id==='1'?text:id==='2'?'続き':'考察',true)
  for(const part of ['内訳','出典','短報','識別子','金額']) expect(result.issues.join('')).toContain(part)
  const missing = await inspect(issue,async id=>id==='2'?null:'内容変更',true)
  expect(missing.issues.join('')).toMatch(/2\/2投稿目.*見当たりません/)
  expect(missing.issues.join('')).toContain('送信予定文と実投稿が不一致')
})

it('8:10の再確認、非公開Webhookへの異常通知、成功後の二重起動、通知先障害からの再送', async () => {
  const values = new Map<string,unknown>()
  const storage = {
    get: async (key:string) => structuredClone(values.get(key)), put: async (key:string,v:unknown) => {values.set(key,structuredClone(v))},
    deleteAll: async () => values.clear(), setAlarm: vi.fn(), transaction: async (fn:(tx:unknown)=>Promise<void>) => fn(storage),
  }
  const source = {fetch:vi.fn(async()=>Response.json({state:'running'}))}
  const env = {COORDINATOR:{idFromName:()=>1,get:()=>source}, ALERT_DISCORD_WEBHOOK_URL:'https://discord.com/api/webhooks/1/private'}
  const watch = new MorningWatch({storage} as unknown as DurableObjectState,env as unknown as ConstructorParameters<typeof MorningWatch>[1])
  const post = vi.fn().mockResolvedValueOnce(new Response(null,{status:503})).mockResolvedValueOnce(Response.json({id:'101'}))
  vi.stubGlobal('fetch',post)
  const start = () => watch.fetch(new Request('https://internal.invalid/start?time='+now,{method:'POST'}))
  await start()
  await watch.alarm()
  expect(values.get('run')).toMatchObject({phase:'recheck'})
  await watch.alarm()
  expect(post).not.toHaveBeenCalled()
  const snapshot = await watch.fetch(new Request('https://internal.invalid/execution'))
  expect(await snapshot.json()).toMatchObject({resultAt:expect.any(Number),notifyFailed:false})
  await watch.alarm()
  expect(values.get('run')).toMatchObject({phase:'notify',attempts:1})
  await watch.alarm()
  await start()
  expect(values.get('run')).toMatchObject({phase:'done'})
  expect(post).toHaveBeenCalledTimes(2)
  expect(post.mock.calls[1][0]).toBe('https://discord.com/api/webhooks/1/private?wait=true')
})
