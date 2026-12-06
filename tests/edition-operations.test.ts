import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import worker from '../src'
import { dayMs, hash, jstDay } from '../src/utils/core'
import { registry } from './subscription-registry'
import type { EditionStats } from '../src/discord/edition-records'
import { now } from './support'

type Registry = ReturnType<typeof registry>
const day = jstDay(now)
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlVDvUAAAAASUVORK5CYII=', 'base64')
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now - 1) })
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

function paperFile(title: string) {
  const form = new FormData()
  form.set('title', title); form.set('png', new Blob([png], { type: 'image/png' }), 'paper.png')
  return form
}
async function publish(r: Registry, parts: string[], articles: number[]) {
  const form = paperFile('見出し')
  form.set('edition', JSON.stringify({ time: now, parts, articles, paperKey: 'a'.repeat(64), auditChannel: '11' }))
  expect((await r.request('edition', form)).status).toBe(202)
}
function api(r: Registry, action: string, part: string, body: string | FormData, confirmation = '') {
  return r.call('/ops/' + action + '?day=' + day + '&part=' + part, { method: 'POST', headers: { 'X-Preview': confirmation }, body })
}
const stats = async (r: Registry, when = day) => (await r.call('/ops/status?day=' + when)).json<EditionStats & { corrections: unknown[] }>()

type Message = { id: string; channel_id: string; webhook_id: string; content: string; attachments: { filename: string; size: number; content_type: string; description: string }[] }
function mockDiscord(limit?: (channel: string, method: string, content: string) => Response | undefined) {
  const messages = new Map<string, Message>(), sent: { channel: string; method: string; content: string; id: string }[] = []
  vi.stubGlobal('fetch', async (raw: string, init: RequestInit) => {
    const url = new URL(raw)
    expect(url.origin).toBe('https://discord.com')
    const channel = url.pathname.split('/')[4], mid = url.pathname.split('/')[7], method = init.method ?? 'GET'
    if (method === 'GET') return Response.json(mid ? messages.get(mid) : { id: channel, channel_id: channel })
    const form = init.body instanceof FormData ? init.body : undefined
    const data = JSON.parse(String(form ? form.get('payload_json') : init.body))
    const content = form ? 'PNG' : data.content
    const limited = limit?.(channel, method, content)
    if (limited) return limited
    if (method === 'PATCH') expect(messages.get(mid)?.channel_id).toBe(channel)
    const id = mid || String(1000 + messages.size), file = form?.get('files[0]') as File | undefined
    const attachments = file ? [{ filename: file.name, size: file.size, content_type: file.type, description: data.attachments[0].description }] : []
    const message = { id, channel_id: channel, webhook_id: channel, content: form ? '' : content, attachments }
    expect(data.allowed_mentions).toEqual({ parse: [] })
    messages.set(id, message); sent.push({ channel, method, content, id }); return Response.json(message)
  })
  return { messages, sent }
}

it('全宛先を分母にし、95%未着なら時間は未確定。再試行後は7時からの時間と画像からの時間をそれぞれ返す', async () => {
  const r = registry()
  for (const c of ['11', '22', '33']) await r.change('1', c)
  vi.setSystemTime(now + 1000); await publish(r, ['原文', '集計'], [0, -1])
  let hold = true
  mockDiscord((c, method, content) => c === '33' && hold && content === '原文' ? Response.json({ retry_after: 3 }, { status: 429 }) : undefined)
  await r.alarm(); vi.setSystemTime(now + 1500); await r.alarm()
  expect(await stats(r)).toMatchObject({ targeted: 3, completed: 2, pending: 0, retrying: 1, linked: 2, linkP95Ms: null })
  hold = false; r.restart(); vi.setSystemTime(now + 4200); await r.alarm(); vi.setSystemTime(now + 4400); await r.alarm()
  expect(await stats(r)).toMatchObject({ targeted: 3, completed: 3, linked: 3, paired: 3, linkP95Ms: 4200, paperToLinkP95Ms: 3200 })
  r.db.close()
})

it('20宛先中19宛先に届けば、最後の宛先が再試行中でも95%到着時間が確定する', async () => {
  const r = registry()
  for (let i=10;i<30;i++) await r.change('1',String(i))
  vi.setSystemTime(now)
  await r.publish({time:now,parts:['原文リンク']})
  mockDiscord(channel => channel==='29' ? Response.json({retry_after:30},{status:429}) : undefined)
  for (let i=1;i<=4;i++) { vi.setSystemTime(now+i*1000); await r.alarm() }
  expect(await stats(r)).toMatchObject({targeted:20,linked:19,completed:19,retrying:1,linkP95Ms:4000})
  r.db.close()
})

it('翌朝は未着手の号を飛ばし、紙面だけ・分割途中の宛先はその記事を完結して新号へ進む', async () => {
  const r = registry(), channels = ['11', '22', '33', '44']
  for (const c of channels) await r.change('1', c)
  vi.setSystemTime(now); await publish(r, ['旧トップ', '旧続き', '旧二本目', '旧集計'], [0, 0, 1, -1])
  const blocked: Record<string, string> = { '11': 'PNG', '22': '旧トップ', '33': '旧続き', '44': '旧二本目' }
  const { sent } = mockDiscord((c, m, title) => Date.now() < now + dayMs && blocked[c] === title ? Response.json({ retry_after: 10 }, { status: 429 }) : undefined)
  for (let i = 0; i < 9; i++) { vi.setSystemTime(now + 1000 * i); await r.alarm() }
  vi.setSystemTime(now + dayMs); r.restart(); expect((await r.publish({ time: now + dayMs, parts: ['新号'], articles: [0] })).status).toBe(202)
  for (let i = 0; i < 8; i++) { vi.setSystemTime(now + dayMs + 1000 * i); await r.alarm() }
  const history = (c: string) => sent.filter(p => p.channel === c).map(p => p.content)
  expect(history('11')).toEqual(['新号'])
  for (const c of ['22', '33', '44']) expect(history(c)).toEqual(['PNG', '旧トップ', '旧続き', '新号'])
  expect(await stats(r)).toMatchObject({ skipped: 4, pending: 0, retrying: 0 })
  expect(await stats(r, jstDay(now + dayMs))).toMatchObject({ completed: 4 })
  r.db.close()
})

it('全宛先の元投稿を訂正し、未配信先には訂正版を最初から届ける。同じ承認の再受付は冪等', async () => {
  const r = registry(); for (const c of ['11', '22', '33']) await r.change('1', c)
  vi.setSystemTime(now); await r.publish({ time: now, parts: ['旧記事', '集計'], articles: [0, -1], auditChannel: '11' })
  let hold = true
  const { sent } = mockDiscord((c, m, title) => hold && c === '33' && title === '旧記事' ? Response.json({ retry_after: 1 }, { status: 429 }) : undefined)
  await r.alarm()
  const preview = await (await api(r, 'preview', '0', '訂正した記事')).json<{ confirmation: string }>()
  expect(preview).toMatchObject({ received: 2, before: '旧記事' })
  expect((await api(r, 'apply', '0', '別の内容', preview.confirmation)).status).toBe(409)
  expect((await api(r, 'apply', '0', '訂正した記事', preview.confirmation)).status).toBe(202)
  expect((await api(r, 'apply', '0', '訂正した記事', preview.confirmation)).status).toBe(200)
  r.restart(); hold = false
  for (let i = 1; i <= 4; i++) { vi.setSystemTime(now + i * 1100); await r.alarm() }
  for (const c of ['11', '22']) {
    const own = sent.filter(p => p.channel === c)
    expect(own.filter(p => p.method === 'POST').map(p => p.content)).toEqual(['旧記事', '集計'])
    expect(own.filter(p => p.method === 'PATCH')).toEqual([{ channel: c, method: 'PATCH', id: own[0].id, content: '訂正した記事' }])
  }
  expect(sent.filter(p => p.channel === '33').map(p => p.content)).toEqual(['訂正した記事', '集計'])
  expect((await stats(r)).corrections).toEqual([{ part: 0, revision: 1, received: 3, applied: 3, unavailable: 0 }])
  const receipts = await (await r.call('/receipts?channel=11&issue=' + now)).json<{ parts: unknown[] }>()
  expect(receipts.parts[0]).toMatchObject({ digest: await hash('訂正した記事'), original: '旧記事' })
  vi.setSystemTime(now + 7 * dayMs); await r.alarm()
  expect((await api(r, 'apply', '0', '訂正した記事', preview.confirmation)).status).toBe(404)
  expect(r.db.prepare('SELECT count(*) AS n FROM edition_message').get()?.n).toBe(0)
  r.db.close()
})

it('紙面の訂正は同じ投稿への添付差し替えだけ。消失・失効した元投稿を再作成しない', async () => {
  const r = registry(); for (const c of ['11', '22']) await r.change('1', c)
  vi.setSystemTime(now); await publish(r, ['本文'], [0])
  const { sent, messages } = mockDiscord((c, m) => c === '22' && m === 'PATCH' ? Response.json({ code: 10008 }, { status: 404 }) : undefined)
  await r.alarm()
  const { confirmation } = await (await api(r, 'preview', 'paper', paperFile('訂正見出し'))).json<{ confirmation: string }>()
  expect((await api(r, 'apply', 'paper', paperFile('訂正見出し'), confirmation)).status).toBe(202)
  for (let i = 1; i <= 3; i++) { vi.setSystemTime(now + i * 1000); await r.alarm() }
  expect(sent.filter(m => m.method === 'POST')).toHaveLength(4)
  const corrected = sent.filter(m => m.method === 'PATCH')
  expect(corrected).toHaveLength(1)
  expect(messages.get(corrected[0].id)?.attachments[0].description).toContain('訂正見出し')
  expect((await stats(r)).corrections).toEqual([{ part: -1, revision: 1, received: 2, applied: 1, unavailable: 1 }])
  expect((await worker.fetch(new Request('https://example.invalid/ops/apply', { method: 'POST' }), r.env)).status).toBe(404)
  r.db.close()
})

it('訂正に対する全体制限を通常送信にも適用し、再起動後に同じ投稿IDから再開する', async () => {
  const r = registry(); await r.change('1', '11'); await r.change('2', '22')
  vi.setSystemTime(now); await r.publish({ time: now, parts: ['元記事'] })
  let limited = true
  const { sent } = mockDiscord((c, method) => {
    if (limited && method === 'PATCH') { limited = false; return Response.json({ retry_after: 5, global: true }, { status: 429 }) }
  })
  await r.alarm()
  const preview = await (await api(r, 'preview', '0', '訂正文')).json<{ confirmation: string }>()
  expect((await api(r, 'apply', '0', '訂正文', preview.confirmation)).status).toBe(202)
  await r.publish({ time: now + 1, parts: ['次の号'] }); await r.alarm()
  expect(sent.map(m => m.content)).toEqual(['元記事', '元記事'])
  r.restart(); vi.setSystemTime(now + 4999); await r.alarm()
  expect(sent).toHaveLength(2)
  for (let i = 0; i < 3; i++) { vi.setSystemTime(now + 5000 + i * 1000); await r.alarm() }
  expect(sent.filter(p => p.method === 'PATCH')).toHaveLength(2)
  expect(sent.filter(p => p.content === '次の号')).toHaveLength(2)
  r.db.close()
})

it('旧版で配信済みの号を全宛先追跡済みと誤認せず、訂正の対象外にする', async () => {
  const r = registry()
  vi.setSystemTime(now)
  r.db.prepare('INSERT INTO edition VALUES (?,?)').run(now, JSON.stringify(['過去の号']))
  expect(await stats(r)).toMatchObject({ available: false, reason: 'untracked' })
  expect((await api(r, 'preview', '0', '訂正')).status).toBe(409)
  expect((await r.call('/stats?day=' + day)).status).toBe(200)
  expect(await (await r.call('/stats?day=' + day)).json()).toBeNull()
  r.db.close()
})
