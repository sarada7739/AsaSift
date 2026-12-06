import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { handleRegistration, hookEndpoint } from '../src/discord/registration'
import { DiscordSubscriptions } from '../src/discord/subscriptions'
import { morningAvatarUrl, postDiscordMessage } from '../src/discord'
import { newJob, type SharedEdition } from '../src/pipeline'
import type { Bindings } from '../src/types'
import { fixture, item, now, run } from './support'
import worker, { NewsCoordinator } from '../src'
import type { Audit, Snapshot } from '../src/monitor/audit'
import { inspect } from '../src/monitor/check'
import { jstDay } from '../src/utils/core'
import { PaperCache } from '../src/discord/paper-cache'
import { topPaper, paperHtml } from '../src/discord/paper'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

function registry() {
  const db = new DatabaseSync(':memory:')
  const values = new Map<string, unknown>()
  const state = { storage: {
    sql: { exec(query: string, ...args: SQLInputValue[]) {
      if (query.includes('CREATE TABLE')) { db.exec(query); return }
      const rows = db.prepare(query).all(...args.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v))
      return { toArray: () => rows, one: () => rows[0] }
    } },
    setAlarm: vi.fn(), get: (key: string) => values.get(key), put: (key: string, value: unknown) => values.set(key, value),
    transactionSync<T>(fn: () => T) {
      db.exec('BEGIN')
      try { const result = fn(); db.exec('COMMIT'); return result }
      catch (error) { db.exec('ROLLBACK'); throw error }
    },
  } } as unknown as DurableObjectState
  const request = (path: string, data: unknown) => target.fetch(new Request('https://internal.invalid/' + path, {
    method: 'POST', body: data instanceof FormData ? data : JSON.stringify(data),
  }))
  const stub = { fetch: (url: string, init: RequestInit) => target.fetch(new Request(url, init)) }
  const env = { COMMUNITY_AUDIENCE: 'public', DISCORD_APPLICATION_ID: '123', DISCORD_CLIENT_SECRET: 'local-client',
    WEBHOOK_ENCRYPTION_KEY: 'A'.repeat(43) + '=', WEBHOOK_URL_REGISTRATION: 'true', SUBSCRIPTIONS: { idFromName: () => 'id', get: () => stub } } as unknown as Bindings
  let target = new DiscordSubscriptions(state, env)
  return {
    env, db, state, request, restart: () => { target = new DiscordSubscriptions(state, env) }, alarm: () => target.alarm(),
    change: (guild: string, channel: string, id = channel) => request('register', { guild_id: guild, channel_id: channel, id, token: 'test-only-token-01234567' }),
    publish: (issue: SharedEdition) => request('edition', issue),
  }
}

it('Discordで選んだチャンネルだけを保存し、state不一致・キャンセル・別アプリの応答を拒む', async () => {
  const r = registry(), origin = 'https://example.invalid'
  const visit = (path: string, init?: RequestInit) => handleRegistration(new Request(origin + path, init), r.env)
  const start = await visit('/subscribe/discord')
  const auth = new URL(start.headers.get('Location')!)
  expect(auth.origin + auth.pathname).toBe('https://discord.com/oauth2/authorize')
  expect(auth.searchParams.get('scope')).toBe('webhook.incoming')
  expect(auth.searchParams.get('redirect_uri')).toBe(origin + '/subscribe/callback')
  const cookie = start.headers.get('Set-Cookie')!.split(';')[0], state = auth.searchParams.get('state')
  const back = (query: string) => visit('/subscribe/callback?' + query, { headers: { Cookie: cookie } })
  const hook = { type: 1, application_id: '123', guild_id: '1', channel_id: '11', id: '21', token: 'test-only-token-01234567' }
  const http = vi.fn().mockResolvedValueOnce(Response.json({ webhook: { ...hook, application_id: '999' } }))
    .mockResolvedValueOnce(Response.json({ webhook: hook }))
  vi.stubGlobal('fetch', http)
  expect((await back('state=wrong&code=xyz')).status).toBe(400)
  expect(await (await back('state=' + state + '&error=access_denied')).text()).toContain('キャンセル')
  expect(http).not.toHaveBeenCalled()
  expect((await back('state=' + state + '&code=wrongapp')).status).toBe(400)
  expect((await back('state=' + state + '&code=valid')).headers.get('Location')).toBe('/subscribe/complete')
  expect(http.mock.calls[1][0]).toBe('https://discord.com/api/v10/oauth2/token')
  const row = r.db.prepare('SELECT * FROM webhook_subscription').get()!
  expect(row.channel).toBe('11')
  expect(JSON.stringify(row)).not.toContain(hook.token)
  expect(await hookEndpoint(r.env.WEBHOOK_ENCRYPTION_KEY!, '11', '21', row.sealed as string)).toMatch(/webhooks\/21\//)
  await expect(hookEndpoint(r.env.WEBHOOK_ENCRYPTION_KEY!, '12', '21', row.sealed as string)).rejects.toThrow()
  r.db.close()
})

it('購読運用は固定Webhookなしで7時のCronを受理し、購読設定の不備を通知する', async () => {
  const r = registry()
  const start = vi.fn(async () => new Response(null,{status:202}))
  const env = { ...r.env, SUBSCRIPTION_AUDIT_CHANNEL_ID:'11', COORDINATOR:{get:()=>({fetch:start}),idFromName:()=>1} } as unknown as Bindings
  const clock = (time: number) => ({ scheduledTime: time }) as ScheduledController
  await worker.scheduled(clock(now),env)
  expect(start).toHaveBeenCalledOnce()
  expect(start.mock.calls[0]).toEqual(['https://internal.invalid/start?time='+now,{method:'POST'}])
  await worker.scheduled(clock(now + 3600000),env)
  expect(start).toHaveBeenCalledOnce()
  await expect(worker.scheduled(clock(now),{...env, WEBHOOK_ENCRYPTION_KEY:undefined})).rejects.toThrow('購読配信')
  r.db.close()
})

it('失効した固定Webhookを呼ばず、号の再受付後も各購読先に一度だけ送り、8時の監視で実投稿を読み戻す', async () => {
  vi.useFakeTimers({ toFake:['Date'] }); vi.setSystemTime(now - 1000)
  const r = registry(), f = fixture()
  r.env.SUBSCRIPTION_AUDIT_CHANNEL_ID = '11'
  await r.change('1','11'); await r.change('2','22'); await r.change('3','33')
  vi.setSystemTime(now)
  const old = vi.fn(async ():Promise<string> => { throw new Error('旧Webhookは失効') })
  f.s.send = old
  f.s.subscriptionChannel = '11'
  let first = true
  f.s.distribute = async issue => {
    expect(issue.primary).toBeUndefined()
    expect((await r.publish(issue)).ok).toBe(true)
    if (first) { first = false; throw new Error('予約応答が消失') }
  }
  await expect(run(f.s)).rejects.toThrow('予約応答が消失')
  expect((await f.budget.read()).posts).toBe(0)
  expect(f.values.size).toBe(0)
  await run(f.s)
  expect(old).not.toHaveBeenCalled()
  expect((await f.budget.read()).posts).toBe(1)
  const news = new NewsCoordinator(r.state,r.env)
  const audit = await f.ledger.get<Audit>('morningAudit')
  expect(audit?.parts.every(p=>!p.id)).toBe(true)
  r.db.prepare('INSERT INTO state VALUES (?,?)').run('morningAudit',JSON.stringify(audit))
  const view = async () => (await news.fetch(new Request('https://internal.invalid/audit?day='+jstDay(now)))).json<Snapshot>()
  expect((await view()).state).toBe('running')
  const messages = new Map<string,{id:string;channel_id:string;content:string}>()
  vi.stubGlobal('fetch',vi.fn(async (raw:string,init:RequestInit) => {
    const url = new URL(raw), pieces = url.pathname.split('/'), channel = pieces[4]
    expect(url.origin).toBe('https://discord.com')
    if(channel==='33') return new Response(null,{status:404})
    if(pieces[6]==='messages') return Response.json(messages.get(pieces[7]))
    if(init.method!=='POST') return Response.json({id:channel,channel_id:channel})
    const id = String(messages.size + 101), content = JSON.parse(String(init.body)).content
    messages.set(id,{id,channel_id:channel,content})
    return Response.json(messages.get(id))
  }))
  await r.alarm(); r.restart(); vi.setSystemTime(now+1000); await r.alarm()
  const final = await view()
  expect(final.state).toBe('finished')
  expect(messages.size).toBe(4)
  expect([...messages.values()].map(m=>m.channel_id).sort()).toEqual(['11','11','22','22'])
  expect(await inspect(final, async id=>{
    const reply = await news.fetch(new Request('https://internal.invalid/audit/messages/'+id))
    expect(reply.ok).toBe(true)
    return (await reply.json<{content:string}>()).content
  },true)).toEqual({issues:[]})
  expect(r.db.prepare('SELECT count(*) AS n FROM subscription_receipt WHERE message IS NOT NULL').get()?.n).toBe(2)
  r.db.close()
})

it('入力方式は同一サイトのPOSTだけでDiscordの実在するIncoming Webhookを照合する', async () => {
  const r = registry(), origin = 'https://example.invalid', secret = 'test-only-token-01234567'
  const send = (url: string, site = origin) => handleRegistration(new Request(origin + '/subscribe/webhook', {
    method: 'POST', body: new URLSearchParams({ webhook: url }), headers: { Origin: site },
  }), r.env)
  const http = vi.fn()
  vi.stubGlobal('fetch', http)
  const url = 'https://discord.com/api/webhooks/12/' + secret
  for (const res of [await send(url, 'https://other.invalid'), await send('https://other.invalid/api/webhooks/12/' + secret), await send(url + '?thread_id=1')]) expect(res.status).toBe(400)
  expect(http).not.toHaveBeenCalled()
  const data = { id: '12', channel_id: '11', guild_id: '1', type: 1 }
  http.mockResolvedValueOnce(Response.json({ ...data, id: '999' })).mockResolvedValueOnce(Response.json(data))
  expect((await send(url)).status).toBe(400)
  expect((await send(url)).status).toBe(303)
  expect(http.mock.calls[1][1].method).toBeUndefined()
  expect(r.db.prepare('SELECT channel FROM webhook_subscription').get()?.channel).toBe('11')
  r.env.WEBHOOK_URL_REGISTRATION = 'false'
  expect((await send(url)).status).toBe(404)
  r.db.close()
})

it('既存Webhookと同じ全記事・分割断片・トレンドを各サーバーへ順番に送り、再開や号の再受付で重複しない', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now - 1000)
  const r = registry(), f = fixture()
  await r.change('1', '11'); await r.change('2', '22'); await r.change('3', '33')
  const sent = new Map<string, string[]>()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const channel = url.split('/').at(-2)!
    if (init.method !== 'POST') return Response.json({ id: channel, channel_id: channel })
    const payload = JSON.parse(String(init.body))
    expect(url.endsWith('?wait=true')).toBe(true)
    expect(payload.allowed_mentions).toEqual({ parse: [] })
    expect(payload.username).toBe('AsaSift')
    expect(payload.avatar_url).toBe(morningAvatarUrl)
    sent.set(channel, [...sent.get(channel) ?? [], payload.content])
    return Response.json({ id: '100', channel_id: channel })
  }))
  let shared: SharedEdition | undefined
  vi.setSystemTime(now)
  f.s.send = content => postDiscordMessage('https://discord.com/api/webhooks/1/demo', content, async (_, init) => {
    const payload = JSON.parse(String(init?.body))
    expect(payload.avatar_url).toBe(morningAvatarUrl)
    f.sent.push(payload.content)
    return Response.json({ id: String(f.sent.length), channel_id: '33' })
  }, morningAvatarUrl)
  f.s.distribute = async edition => { shared = edition; expect((await r.publish(edition)).ok).toBe(true) }
  f.s.list = async site => site.id === 'aa' ? Array.from({ length: 10 }, (_, index) => ({
    ...item, title: '別々の発表' + index, url: site.listing + 'news/' + index, metadataOnly: true,
  })) : []
  f.s.analyze = async () => undefined
  f.s.trend = vi.fn(async () => 'トレンドの続き'.repeat(450))
  await run(f.s)
  expect(f.sent[0]).toContain('掲載10件')
  expect(f.sent.length).toBeGreaterThan(11)
  expect(shared?.parts).toEqual(f.sent)
  expect(f.s.trend).toHaveBeenCalledTimes(1)
  await r.alarm()
  r.restart()
  for (let i = 1; i <= f.sent.length; i++) { vi.setSystemTime(now + i * 1000); await r.alarm() }
  await r.publish(shared!); await r.alarm()
  expect([...sent.keys()].sort()).toEqual(['11', '22'])
  expect(sent.get('11')).toEqual(f.sent)
  expect(sent.get('22')).toEqual(f.sent)
  r.db.close()
})

it('最大3宛先を同時に送信し、全体制限が重なった場合は最も遅い解除時刻まで次の組を待たせる', async () => {
  vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(now-1)
  const r = registry()
  for (const channel of ['11','22','33','44']) await r.change('1',channel)
  vi.setSystemTime(now)
  await r.publish({time:now,parts:['記事','トレンド']})
  const started: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release=resolve })
  vi.stubGlobal('fetch', async (url:string,init:RequestInit) => {
    const channel = new URL(url).pathname.split('/')[4]
    if (init.method !== 'POST') return Response.json({id:channel,channel_id:channel})
    started.push(channel)
    await gate
    if (started.length <= 3 && channel !== '33') {
      return Response.json({global:true,retry_after:channel==='11'?2:5},{status:429})
    }
    return Response.json({id:String(started.length),channel_id:channel})
  })
  const inFlight = r.alarm()
  try {
    await vi.waitFor(() => expect([...started].sort()).toEqual(['11','22','33']))
  } finally { release(); await inFlight }
  expect(started).toHaveLength(3)
  const completed = Date.now()
  expect(await r.state.storage.get('pauseUntil')).toBe(completed+5000)
  r.restart(); vi.setSystemTime(completed+4999); await r.alarm()
  expect(started).toHaveLength(3)
  vi.setSystemTime(completed+5000); await r.alarm()
  expect(started).toContain('44')
  r.db.close()
})

it('一時障害は同じ投稿から再試行し、別の購読先の配信を続ける', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now - 1)
  const r = registry()
  await r.change('1', '11'); await r.change('2', '22'); await r.change('3', '33')
  const seen: string[] = []
  const http = vi.fn(async (url: string, init: RequestInit) => {
    const channel = url.split('/').at(-2)!
    if (init.method !== 'POST') return Response.json({ id: channel, channel_id: channel })
    const message = JSON.parse(String(init.body))
    seen.push(channel + '/' + message.content)
    if (channel === '11' && message.content === '記事2') {
      if (seen.filter(s => s === '11/記事2').length === 1) return Response.json({ retry_after: 2.5 }, { status: 429 })
    }
    if (channel === '33') return new Response(null, { status: 403 })
    return Response.json({ id: '123', channel_id: channel })
  })
  vi.stubGlobal('fetch', http); vi.setSystemTime(now)
  await r.publish({ time: now, parts: ['記事1', '記事2', 'トレンド'] })
  await r.alarm(); vi.setSystemTime(now + 200); await r.alarm()
  vi.setSystemTime(now + 500); await r.alarm()
  expect(seen.filter(s => s.startsWith('22'))).toEqual(['22/記事1', '22/記事2', '22/トレンド'])
  expect(r.db.prepare('SELECT * FROM webhook_subscription WHERE channel = ?').get('33')).toBeUndefined()
  r.restart()
  vi.setSystemTime(now + 2800); await r.alarm(); vi.setSystemTime(now + 3000); await r.alarm()
  expect(seen.filter(s => s.startsWith('11'))).toEqual(['11/記事1', '11/記事2', '11/記事2', '11/トレンド'])
  r.db.close()
})

it('監視対象のWebhookが失効しても他の購読先には届き、失効した宛先には架空の受領IDを残さない', async () => {
  vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(now-1)
  const r=registry(), sent:string[]=[]
  await r.change('1','11'); await r.change('2','22')
  vi.setSystemTime(now)
  const issue={time:now,parts:['記事','トレンド'],auditChannel:'11'}
  expect((await r.publish(issue)).status).toBe(202)
  expect((await r.publish({...issue,parts:['別の号']})).status).toBe(409)
  vi.stubGlobal('fetch',async (raw:string,init:RequestInit)=>{
    const channel=new URL(raw).pathname.split('/')[4]
    if(channel==='11') return Response.json({code:10015},{status:404})
    if(init.method!=='POST') return Response.json({id:channel,channel_id:channel})
    sent.push(JSON.parse(String(init.body)).content)
    return Response.json({id:String(sent.length),channel_id:channel})
  })
  await r.alarm(); vi.setSystemTime(now+1000); await r.alarm()
  expect(sent).toEqual(issue.parts)
  expect(r.db.prepare('SELECT message FROM subscription_receipt').all()).toEqual([{message:null},{message:null}])
  r.db.close()
})

it('チャンネルごとに登録し、同じチャンネルの再登録をまとめ、登録が遅いチャンネルは次号から届ける', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now - 1)
  const r = registry()
  await r.change('1', '11'); await r.change('1', '12'); await r.change('1', '11', '91')
  vi.setSystemTime(now + 1)
  await r.change('2', '22')
  await r.publish({ time: now, parts: ['初日'] })
  expect(r.db.prepare('SELECT channel FROM webhook_delivery ORDER BY channel').all().map(x => x.channel)).toEqual(['11','12'])
  expect(r.db.prepare('SELECT hook FROM webhook_subscription WHERE channel = ?').get('11')?.hook).toBe('91')
  await r.change('1', '31', '91')
  expect(r.db.prepare('SELECT channel FROM webhook_delivery').all().map(x => x.channel)).toEqual(['12'])
  r.db.close()
})

it('空の号・私用から再開した号・朝刊以外は購読先に予約しない', async () => {
  const distribute = vi.fn()
  const privateJob = fixture()
  await privateJob.ledger.put({ job: await newJob(privateJob.s, now) })
  privateJob.s.distribute = distribute; await run(privateJob.s)
  const empty = fixture({ MAX_POSTED_ARTICLES: '0' })
  empty.s.distribute = distribute; await run(empty.s)
  const manual = fixture()
  manual.s.distribute = distribute; await run(manual.s, now + 3600000)
  expect(distribute).not.toHaveBeenCalled()
})

it('10記事を2宛先に送り、画像だけを各1通目、トップの原文を各2通目に置く。再起動・再受付で再生成しない', async () => {
  vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(now-1)
  const r=registry(), f=fixture(), cache=new PaperCache(r.state.storage.sql)
  await r.change('1','11'); await r.change('2','22'); vi.setSystemTime(now)
  const original='https://publisher.example/article', long='非常に長い日本語の見出し'.repeat(15)
  f.s.list=async site=>site.id==='aa'?Array.from({length:10},(_,i)=>({...item,metadataOnly:true,
    title:i?'記事'+i:long,url:site.listing+'news/'+i,originalUrl:original+i})): []
  f.s.analyze=async()=>undefined
  f.s.subscriptionChannel='11'
  const draw=vi.fn(async()=>Uint8Array.of(137,80,78,71,13,10,26,10).buffer)
  f.s.preparePaper=(p,issue)=>cache.prepare(p,issue,draw)
  let replay: FormData
  f.s.distribute=async edition=>{
    const img=cache.image(edition.paperKey!)
    replay=new FormData(); replay.set('edition',JSON.stringify(edition)); replay.set('title',img.title)
    replay.set('png',new Blob([img.png],{type:'image/png'}),'paper.png')
    expect((await r.request('edition',replay)).status).toBe(202)
  }
  await run(f.s)
  const sent=new Map<string,string[]>(); let limited=true
  vi.stubGlobal('fetch',async (raw:string,init:RequestInit)=>{
    const channel=new URL(raw).pathname.split('/')[4]
    if (init.method!=='POST') return Response.json({id:channel,channel_id:channel})
    const messages=sent.get(channel)??[]
    if (init.body instanceof FormData) {
      const meta=JSON.parse(String(init.body.get('payload_json')))
      expect(meta.content).toBeUndefined(); expect(meta.allowed_mentions).toEqual({parse:[]})
      expect((init.body.get('files[0]') as File).type).toBe('image/png')
      if (channel==='11'&&limited) {limited=false;return Response.json({retry_after:.1},{status:429})}
      messages.push('PNG')
    } else messages.push(JSON.parse(String(init.body)).content)
    sent.set(channel,messages)
    return Response.json({id:String(1000+Number(channel)*100+messages.length),channel_id:channel})
  })
  await r.alarm(); r.restart()
  expect((await r.request('edition',replay!)).status).toBe(202)
  for(let i=1;i<=20;i++){vi.setSystemTime(now+i*1000);await r.alarm()}
  expect(draw).toHaveBeenCalledTimes(1)
  expect(sent.get('11')).toEqual(sent.get('22'))
  const messages=sent.get('11')!
  expect(messages).toHaveLength(12); expect(messages[0]).toBe('PNG')
  expect(messages[1]).toContain('原文 <'+original+'0>');expect(messages[1]).toContain(long)
  expect(messages.slice(2).join('')).not.toContain('原文 <'+original)
  expect(messages.at(-1)).toContain('トレンド');r.db.close()
})

it('画像を生成できない号も原文と本文を配信し、見出しだけの紙面には考察を載せない',async()=>{
  const f=fixture()
  f.s.preparePaper=vi.fn(async()=>undefined)
  await run(f.s)
  expect(f.s.preparePaper).toHaveBeenCalledTimes(1);expect(f.sent[0]).toContain('原文 <')
  const paper=topPaper({source:{...item,title:'<script>記事</script>'},sources:[item],full:false,score:-1,keys:[]},f.s.sites,now)
  const html=paperHtml(paper)
  expect(html).toContain('&lt;script&gt;記事'); expect(html).toContain('本文未取得')
  expect(html).not.toContain('エンジニアへの影響')
})

it.each([false,true])('紙面の受領後は新しい宛先の画像より原文リンクを優先する（個別の待機あり=%s）', async delayed => {
  vi.useFakeTimers({toFake:['Date']})
  const r = registry(), channels = ['11','22','33','44','55','66','77','88','99']
  vi.setSystemTime(now-1)
  for (const channel of channels) await r.change('1',channel)
  vi.setSystemTime(now)
  const first = 'トップ記事　原文 <https://example.org/news>', later = '次の記事'
  const form = new FormData()
  form.set('edition',JSON.stringify({time:now,parts:[first,later],paperKey:'a'.repeat(64)}))
  form.set('title','トップ記事')
  form.set('png',new Blob(['png'],{type:'image/png'}),'paper.png')
  expect((await r.request('edition',form)).status).toBe(202)
  const posts: {channel:string; content:string; time:number}[] = []
  vi.stubGlobal('fetch',async (raw:string,init:RequestInit) => {
    const channel = new URL(raw).pathname.split('/')[4]
    if (init.method !== 'POST') return Response.json({id:channel,channel_id:channel})
    const content = init.body instanceof FormData ? 'PNG' : JSON.parse(String(init.body)).content
    posts.push({channel,content,time:Date.now()})
    const cooldown = delayed && channel==='11' && content==='PNG'
    return Response.json({id:String(posts.length),channel_id:channel},{
      headers:cooldown ? {'X-RateLimit-Remaining':'0','X-RateLimit-Reset-After':'2'} : {},
    })
  })
  const group = (start:number) => posts.slice(start,start+3).map(p=>p.channel+'/'+p.content).sort()
  try {
    await r.alarm()
    expect(group(0)).toEqual(['11/PNG','22/PNG','33/PNG'])
    if (delayed) {
      expect(group(3)).toEqual(['22/'+first,'33/'+first,'44/PNG'])
    } else {
      expect(group(3)).toEqual(['11/'+first,'22/'+first,'33/'+first])
    }
    r.restart()
    for (let i=1;i<=7;i++) { vi.setSystemTime(now+i*500); await r.alarm() }
    for (const channel of channels) {
      expect(posts.filter(p=>p.channel===channel).map(p=>p.content)).toEqual(['PNG',first,later])
    }
    if (!delayed) {
      for (const offset of [3,6]) {
        const next = channels.slice(offset,offset+3)
        expect(group(offset*2)).toEqual(next.map(c=>c+'/PNG'))
        expect(group(offset*2+3)).toEqual(next.map(c=>c+'/'+first))
      }
    }
    if (delayed) expect(posts.find(p=>p.channel==='11'&&p.content===first)?.time).toBeGreaterThanOrEqual(now+2000)
  } finally { r.db.close() }
})

it('添付だけが拒まれても登録を保持し、続く記事本文を届ける',async()=>{
  vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(now-1)
  const r=registry()
  await r.change('1','11');vi.setSystemTime(now)
  const form=new FormData()
  form.set('edition',JSON.stringify({time:now,parts:['記事本文'],auditChannel:'11',paperKey:'a'.repeat(64)}))
  form.set('title','記事');form.set('png',new Blob(['png'],{type:'image/png'}),'paper.png')
  expect((await r.request('edition',form)).status).toBe(202)
  const posts:string[]=[]
  vi.stubGlobal('fetch',async (_url:string,init:RequestInit)=>{
    if(init.method!=='POST')return Response.json({channel_id:'11',id:'11'})
    if(init.body instanceof FormData){posts.push('添付');return new Response(null,{status:403})}
    posts.push(JSON.parse(String(init.body)).content);return Response.json({id:'1234',channel_id:'11'})
  })
  await r.alarm(); r.restart(); vi.setSystemTime(now+1000); await r.alarm()
  expect(posts).toEqual(['添付','記事本文'])
  expect(r.db.prepare('SELECT channel FROM webhook_subscription').get()?.channel).toBe('11')
  expect(r.db.prepare('SELECT message FROM subscription_receipt ORDER BY part').all().map(x=>x.message)).toEqual([null,'1234'])
  r.db.close()
})
