import { dayMs, jstDay, limitedText } from '../utils/core'
import { executeWebhook, executePaper, morningAvatarUrl, readDiscord } from './index'
import { maxPaperBytes } from './paper'
import type { Bindings } from '../types'
import type { SharedEdition } from '../pipeline'
import { incoming, subscriptionsEnabled, sealHook, hookEndpoint } from './registration'

type Delivery = { hook: string; sealed: string; channel: string; issue: number; part: number; attempts: number; content: string; total: number }
const parallelChannels = 3
// 先に受け付けた号から配信し、再試行待ちのサーバーはほかの配信先を待たせない。
const firstIssue = `NOT EXISTS
  (SELECT 1 FROM webhook_delivery older WHERE older.channel = d.channel AND older.issue < d.issue)`

export class DiscordSubscriptions {
  private storage: DurableObjectStorage
  private sql: SqlStorage
  constructor(ctx: DurableObjectState, private env: Bindings) {
    this.storage = ctx.storage
    this.sql = ctx.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS webhook_subscription
      (channel TEXT PRIMARY KEY, hook TEXT NOT NULL UNIQUE, sealed TEXT NOT NULL, since INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS edition (issue INTEGER PRIMARY KEY, parts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS edition_paper (issue INTEGER PRIMARY KEY, key TEXT NOT NULL, title TEXT NOT NULL, png BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS subscription_receipt (issue INTEGER NOT NULL, part INTEGER NOT NULL, channel TEXT NOT NULL,
        hook TEXT, message TEXT UNIQUE, PRIMARY KEY (issue, part));
      CREATE TABLE IF NOT EXISTS webhook_delivery (channel TEXT NOT NULL, issue INTEGER NOT NULL, part INTEGER NOT NULL DEFAULT 0,
        due INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (channel, issue));`)
  }

  async fetch(request: Request) {
    if (!subscriptionsEnabled(this.env)) return new Response(null, { status: 404 })
    const url = new URL(request.url), path = url.pathname
    if (request.method === 'GET' && path === '/receipts') {
      const issue = Number(url.searchParams.get('issue')), channel = url.searchParams.get('channel') ?? ''
      const parts = this.sql.exec<{part:number;message:string | null}>(
        'SELECT part, message FROM subscription_receipt WHERE issue = ? AND channel = ? ORDER BY part', issue, channel).toArray()
      const pending = this.sql.exec('SELECT 1 FROM webhook_delivery WHERE issue = ? AND channel = ?', issue, channel).toArray().length > 0
      return Response.json({ parts, pending })
    }
    if (request.method === 'GET' && /^\/messages\/\d{1,22}$/.test(path)) {
      const id = path.split('/').at(-1)!
      const row = this.sql.exec<{channel:string;hook:string;sealed:string | null;part:number;issue:number}>(`SELECT r.channel, r.hook, s.sealed, r.part, r.issue
        FROM subscription_receipt r LEFT JOIN webhook_subscription s ON s.channel = r.channel AND s.hook = r.hook
        WHERE r.message = ?`, id).toArray()[0]
      if (!row) return new Response(null,{status:404})
      if (!row.sealed) return new Response(null,{status:503})
      try {
        const endpoint = await hookEndpoint(this.env.WEBHOOK_ENCRYPTION_KEY!, row.channel, row.hook, row.sealed)
        const filename = row.part === -1 ? 'asasift-'+jstDay(row.issue)+'.png' : undefined
        return Response.json({content: await readDiscord(endpoint,id,fetch,filename)})
      } catch { return new Response(null,{status:503}) }
    }
    if (request.method !== 'POST') return new Response(null, { status: 404 })
    if (path === '/register') {
      const parsed = incoming.safeParse(await request.json())
      if (!parsed.success) return new Response(null, { status: 400 })
      const h = parsed.data, sealed = await sealHook(this.env.WEBHOOK_ENCRYPTION_KEY!, h)
      this.storage.transactionSync(() => {
        const moved = this.sql.exec<{channel: string}>('DELETE FROM webhook_subscription WHERE hook = ? AND channel != ? RETURNING channel', h.id, h.channel_id).toArray()
        for (const row of moved) this.sql.exec('DELETE FROM webhook_delivery WHERE channel = ?', row.channel)
        this.sql.exec(`INSERT INTO webhook_subscription(channel, hook, sealed, since) VALUES(?,?,?,?)
          ON CONFLICT(channel) DO UPDATE SET hook=excluded.hook, sealed=excluded.sealed`, h.channel_id, h.id, sealed, Date.now())
      })
      return new Response(null, { status: 204 })
    }
    if (path !== '/edition') return new Response(null, { status: 404 })
    let edition: SharedEdition, image: ArrayBuffer | undefined, title = ''
    if (request.headers.get('content-type')?.startsWith('multipart/form-data')) {
      const form = await request.formData(), png = form.get('png'), metadata = form.get('edition')
      if (!png || typeof png === 'string' || png.type !== 'image/png' || !png.size || png.size > maxPaperBytes || typeof metadata !== 'string') return new Response(null,{status:400})
      edition = JSON.parse(metadata)
      if (!/^[a-f0-9]{64}$/.test(edition.paperKey ?? '')) return new Response(null,{status:400})
      image = await png.arrayBuffer()
      title = String(form.get('title') ?? '').slice(0,1000)
    } else {
      edition = await request.json() as SharedEdition
      if (edition.paperKey) return new Response(null,{status:400})
    }
    const { time, parts, primary, auditChannel } = edition
    if (!Number.isSafeInteger(time) || time < Date.now() - 7 * dayMs || !Array.isArray(parts) ||
        (auditChannel !== undefined && (primary !== undefined || !/^\d{1,20}$/.test(auditChannel))) ||
        !parts.length || !parts.every(p => typeof p === 'string' && p.length > 0 && p.length <= 2000)) {
      return new Response(null, { status: 400 })
    }
    // 予約を永続化する前に起床を確保する。重複した完了通知でも同じ号は一度だけ登録する。
    await this.storage.setAlarm(Date.now() + 100)
    const accepted = this.storage.transactionSync(() => {
      const body = JSON.stringify(parts)
      const inserted = this.sql.exec('INSERT OR IGNORE INTO edition VALUES (?, ?) RETURNING issue', time, body).toArray()
      if (!inserted.length) {
        const saved = this.sql.exec<{key:string}>('SELECT key FROM edition_paper WHERE issue=?',time).toArray()[0]
        return saved?.key === edition.paperKey && this.sql.exec<{parts:string}>('SELECT parts FROM edition WHERE issue = ?',time).one().parts === body
      }
      // -1は画像だけの先頭投稿。本文は従来どおり0から数え、保存済みの号も同じ番号で再開する。
      if (image) this.sql.exec('INSERT INTO edition_paper VALUES (?,?,?,?)',time,edition.paperKey!,title,image)
      this.sql.exec(`INSERT INTO webhook_delivery (channel, issue, part)
        SELECT channel, ?, ? FROM webhook_subscription WHERE channel != ? AND since <= ?`, time, image ? -1 : 0, primary ?? '', time)
      if (auditChannel) {
        for (let i = image ? -1 : 0; i < parts.length; i++) this.sql.exec('INSERT INTO subscription_receipt (issue, part, channel) VALUES (?, ?, ?)', time, i, auditChannel)
      }
      return true
    })
    return new Response(null, { status: accepted ? 202 : 409 })
  }

  async alarm() {
    const now = Date.now()
    this.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM webhook_delivery WHERE issue < ?', now - 7 * dayMs)
      this.sql.exec('DELETE FROM edition WHERE issue < ?', now - 7 * dayMs)
      this.sql.exec('DELETE FROM edition_paper WHERE issue < ?', now - 7 * dayMs)
      this.sql.exec('DELETE FROM subscription_receipt WHERE issue < ?', now - 7 * dayMs)
    })
    if (!this.sql.exec('SELECT 1 FROM webhook_delivery LIMIT 1').toArray().length) return
    const pause = await this.storage.get<number>('pauseUntil') ?? 0
    if (!subscriptionsEnabled(this.env)) {
      await this.storage.setAlarm(now + 3600000)
      return
    }
    if (pause > now) {
      await this.storage.setAlarm(pause)
      return
    }
    await this.storage.setAlarm(now + 60000)
    // 3宛先分の紙面と最初の本文を、一度の起床で送れる枠を取る。
    for (let remaining = parallelChannels * 2; remaining > 0;) {
      const batch = this.sql.exec<Delivery>(`SELECT s.hook, s.sealed, d.channel, d.issue, d.part, d.attempts,
        CASE WHEN d.part >= 0 THEN json_extract(e.parts, '$[' || d.part || ']') ELSE '' END AS content, json_array_length(e.parts) AS total
        FROM webhook_delivery d JOIN webhook_subscription s USING (channel) JOIN edition e USING (issue)
        WHERE d.due <= ? AND ${firstIssue}
        ORDER BY (d.part = 0 AND EXISTS (SELECT 1 FROM edition_paper p WHERE p.issue = d.issue)) DESC,
          d.due, d.issue, d.channel LIMIT ?`, Date.now(), Math.min(parallelChannels, remaining)).toArray()
      if (!batch.length) break
      // 各宛先には最古の未完了号が1行だけある。先行グループの受領と再試行時刻を確定してから次を選ぶ。
      const pauses = await Promise.all(batch.map(item => this.send(item)))
      const until = Math.max(...pauses)
      if (until > 0) {
        await this.storage.put('pauseUntil',until)
        await this.storage.setAlarm(until)
        return
      }
      remaining -= batch.length
    }
    const earliest = this.sql.exec<{ next: number | null }>('SELECT min(due) AS next FROM webhook_delivery d WHERE ' + firstIssue).one().next
    if (earliest !== null) await this.storage.setAlarm(Math.max(Date.now() + 100, earliest))
  }

  // 全体制限の解除時刻を返す。個別の遅延はその宛先の待ち行列に記録する。
  private async send(item: Delivery) {
    const { channel, issue, part } = item
    let status = 0
    let retry = Math.min(3600000, 10000 * 2 ** Math.min(9, item.attempts))
    let global = false
    try {
      const url = await hookEndpoint(this.env.WEBHOOK_ENCRYPTION_KEY!, channel, item.hook, item.sealed)
      // 移動されたWebhookから意図しないチャンネルに朝刊を送らない。
      let response: Response | undefined
      if (part <= 0) {
        const target = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(8000) })
        if (!target.ok) response = target
        else {
          const meta = JSON.parse(await limitedText(target, 16000))
          if (meta.channel_id !== channel || meta.id !== item.hook) response = new Response(null, { status: 404 })
        }
      }
      if (!response && part === -1) {
        const paper = this.sql.exec<{png:ArrayBuffer;title:string}>('SELECT png,title FROM edition_paper WHERE issue=?',issue).one()
        response = await executePaper(url,{...paper,date:jstDay(issue)})
        // 添付権限やサイズの制約で画像だけが拒まれた場合も、その宛先の本文は届ける。
        if ([400,403,413].includes(response.status)) {
          await response.body?.cancel()
          this.sql.exec('UPDATE webhook_delivery SET part=0, attempts=0, due=? WHERE issue=? AND channel=? AND part=-1',Date.now(),issue,channel)
          console.warn(JSON.stringify({event:'morning_paper_rejected',status:response.status}))
          return 0
        }
      }
      response ??= await executeWebhook(url, item.content, fetch, 'AsaSift', morningAvatarUrl)
      status = response.status
      if (response.ok) {
        const ack = JSON.parse(await limitedText(response, 50000))
        if (typeof ack.id !== 'string' || !/^\d+$/.test(ack.id) || ack.channel_id !== channel) throw new Error('Discord受領確認なし')
        this.storage.transactionSync(() => {
          this.sql.exec('UPDATE subscription_receipt SET hook = ?, message = ? WHERE issue = ? AND channel = ? AND part = ?', item.hook, ack.id, issue, channel, part)
          if (part + 1 === item.total) this.sql.exec('DELETE FROM webhook_delivery WHERE channel = ? AND issue = ?', channel, issue)
          else {
            const wait = response.headers.get('X-RateLimit-Remaining') === '0' ? Number(response.headers.get('X-RateLimit-Reset-After')) || 1 : 0
            // 紙面を受領した宛先には、Discordの待機指定がなければ直後に原文リンクを送れる。
            const delay = Math.max(part === -1 ? 0 : 100, Math.ceil(wait * 1000))
            this.sql.exec('UPDATE webhook_delivery SET part = ?, attempts = 0, due = ? WHERE channel = ? AND issue = ?',
              part + 1, Date.now() + delay, channel, issue)
          }
        })
        return 0
      }
      if (status === 429) {
        global = response.headers.get('X-RateLimit-Global') === 'true'
        const header = Number(response.headers.get('Retry-After'))
        const data = JSON.parse(await limitedText(response, 4000))
        const seconds = Math.max(header || 0, Number(data.retry_after) || 0)
        if (seconds > 0 && Number.isFinite(seconds)) retry = Math.ceil(seconds * 1000)
        global ||= data.global === true
      } else await response.body?.cancel()
    } catch { /* 受領を確認できた断片だけ次へ進める。 */ }
    console.warn(JSON.stringify({ event: 'subscription_delivery_failed', status, part, attempt: item.attempts + 1 }))
    if ([401, 403, 404].includes(status)) {
      // 送信中に管理者が宛先を変えていた場合は、新しい登録を残す。
      this.storage.transactionSync(() => {
        const removed = this.sql.exec('DELETE FROM webhook_subscription WHERE channel = ? AND sealed = ? RETURNING channel', channel, item.sealed).toArray()
        if (removed.length) this.sql.exec('DELETE FROM webhook_delivery WHERE channel = ?', channel)
      })
    } else {
      const due = Date.now() + retry
      this.sql.exec('UPDATE webhook_delivery SET attempts = attempts + 1, due = ? WHERE channel = ? AND issue = ?', due, channel, issue)
      if (global) return due
    }
    return 0
  }
}
