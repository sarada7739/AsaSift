import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { handleInteraction, type SubscriptionCommand } from '../src/discord/interactions'
import { DiscordSubscriptions } from '../src/discord/subscriptions'
import { newJob, type SharedEdition } from '../src/pipeline'
import type { Bindings } from '../src/types'
import { fixture, item, now, run } from './support'

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

function registry() {
  const db = new DatabaseSync(':memory:')
  const values = new Map<string, unknown>()
  const state = { storage: {
    sql: { exec(query: string, ...args: SQLInputValue[]) {
      if (query.includes('CREATE TABLE')) { db.exec(query); return }
      const rows = db.prepare(query).all(...args)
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
    method: 'POST', body: JSON.stringify(data),
  }))
  const stub = { fetch: (url: string, init: RequestInit) => target.fetch(new Request(url, init)) }
  const env = { COMMUNITY_AUDIENCE: 'public', DISCORD_APPLICATION_ID: '123', DISCORD_PUBLIC_KEY: 'test',
    DISCORD_BOT_TOKEN: 'test', SUBSCRIPTIONS: { idFromName: () => 'id', get: () => stub } } as unknown as Bindings
  let target = new DiscordSubscriptions(state, env)
  let serial = 10
  return {
    env, db, request, restart: () => { target = new DiscordSubscriptions(state, env) }, alarm: () => target.alarm(),
    change: (guild: string, channel: string, action: SubscriptionCommand['action'] = '登録', id = ++serial) =>
      request('command', { guild, channel, action, interaction: String(id) }).then(r => r.text()),
    publish: (issue: SharedEdition) => request('edition', issue),
  }
}

it('署名付きの接続確認と管理者の登録を受け付け、署名・権限・チャンネル種別を検査する', async () => {
  const r = registry()
  const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
  r.env.DISCORD_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey('raw', keys.publicKey)).toString('hex')
  const send = async (data: object, age = 0, tamper = false, env = r.env) => {
    const stamp = String(Math.floor(Date.now() / 1000) - age)
    const body = JSON.stringify({ application_id: '123', ...data })
    const sig = await crypto.subtle.sign('Ed25519', keys.privateKey, new TextEncoder().encode(stamp + body))
    return handleInteraction(new Request('https://example.invalid/discord/interactions', {
      method: 'POST', body: tamper ? body + ' ' : body, headers: {
        'X-Signature-Timestamp': stamp, 'X-Signature-Ed25519': Buffer.from(sig).toString('hex'),
      },
    }), env)
  }
  const input = { type: 2, id: '101', guild_id: '1', channel_id: '11', channel: { type: 0 },
    data: { name: 'asasift', options: [{ name: '登録', type: 1 }] }, member: { permissions: '32' }, app_permissions: '3072' }
  expect(await (await send({ type: 1 })).json()).toEqual({ type: 1 })
  expect((await send(input, 0, true)).status).toBe(401)
  expect((await send(input, 360)).status).toBe(401)
  expect((await send({ ...input, application_id: '999' })).status).toBe(401)
  expect((await send(input, 0, false, { ...r.env, COMMUNITY_AUDIENCE: 'personal' })).status).toBe(404)
  for (const invalid of [{ member: { permissions: '0' } }, { channel: { type: 11 } },
    { app_permissions: '1024' }, { guild_id: undefined }]) {
    expect(await (await send({ ...input, ...invalid })).json()).toMatchObject({ type: 4, data: { flags: 64 } })
    expect(await r.change('1', '11', '確認')).toContain('未登録')
  }
  expect(await (await send(input)).json()).toMatchObject({ type: 4, data: { content: expect.stringContaining('<#11>'), flags: 64 } })
  expect(await r.change('1', '11', '確認')).toContain('<#11>')
  r.db.close()
})

it('既存Webhookと同じ全記事・分割断片・トレンドを各サーバーへ順番に送り、再開や号の再受付で重複しない', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now - 1000)
  const r = registry(), f = fixture()
  await r.change('1', '11'); await r.change('2', '22'); await r.change('3', '33')
  const sent = new Map<string, string[]>(), nonces = new Set<string>()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const channel = url.split('/').at(-2)!, payload = JSON.parse(String(init.body))
    expect(init.headers).toMatchObject({ Authorization: 'Bot test' })
    expect(payload).toMatchObject({ enforce_nonce: true, allowed_mentions: { parse: [] } })
    expect(nonces.has(payload.nonce)).toBe(false); nonces.add(payload.nonce)
    sent.set(channel, [...sent.get(channel) ?? [], payload.content])
    return Response.json({ id: String(nonces.size), channel_id: channel })
  }))
  let shared: SharedEdition | undefined
  vi.setSystemTime(now)
  const original = f.s.send
  f.s.send = async content => ({ id: String(await original(content)), channel: '33' })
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

it('一時障害は同じ投稿から再試行し、別の購読先の配信を続ける', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now - 1)
  const r = registry()
  await r.change('1', '11'); await r.change('2', '22'); await r.change('3', '33')
  const seen: string[] = [], nonces: string[] = []
  const http = vi.fn(async (url: string, init: RequestInit) => {
    const channel = url.split('/').at(-2)!, message = JSON.parse(String(init.body))
    seen.push(channel + '/' + message.content)
    if (channel === '11' && message.content === '記事2') {
      nonces.push(message.nonce)
      if (nonces.length === 1) return Response.json({ retry_after: 2.5 }, { status: 429 })
    }
    if (channel === '33') return new Response(null, { status: 403 })
    return Response.json({ id: '123', channel_id: channel })
  })
  vi.stubGlobal('fetch', http); vi.setSystemTime(now)
  await r.publish({ time: now, parts: ['記事1', '記事2', 'トレンド'] })
  await r.alarm(); vi.setSystemTime(now + 200); await r.alarm()
  vi.setSystemTime(now + 500); await r.alarm()
  expect(seen.filter(s => s.startsWith('22'))).toEqual(['22/記事1', '22/記事2', '22/トレンド'])
  expect(await r.change('3', '33', '確認')).toContain('未登録')
  expect(nonces).toHaveLength(1); r.restart()
  vi.setSystemTime(now + 2800); await r.alarm(); vi.setSystemTime(now + 3000); await r.alarm()
  expect(nonces).toEqual([nonces[0], nonces[0]])
  expect(seen.filter(s => s.startsWith('11'))).toEqual(['11/記事1', '11/記事2', '11/記事2', '11/トレンド'])
  r.db.close()
})

it('登録変更・解除・遅れた操作をサーバー別に扱い、途中で登録したチャンネルは次号から届ける', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now - 1)
  const r = registry()
  await r.change('1', '11', '登録', 101); await r.change('2', '22')
  vi.setSystemTime(now + 1)
  await r.change('3', '33')
  await r.publish({ time: now, parts: ['初日'] })
  await r.change('1', '12', '登録', 103); await r.change('1', '11', '登録', 101)
  await r.change('2', '22', '解除')
  const http = vi.fn(async (url: string) => Response.json({ id: '123', channel_id: url.split('/').at(-2) }))
  vi.stubGlobal('fetch', http)
  await r.alarm(); expect(http).not.toHaveBeenCalled()
  vi.setSystemTime(now + 86400000)
  await r.publish({ time: now + 86400000, parts: ['翌日'] }); await r.alarm()
  expect(http.mock.calls.map(([url]) => url.split('/').at(-2)).sort()).toEqual(['12', '33'])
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
