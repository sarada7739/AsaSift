import { dayMs, hash, limitedText } from '../utils/core'
import type { Bindings } from '../types'
import type { SharedEdition } from '../pipeline'
import { command, subscriptionsEnabled, type SubscriptionCommand } from './interactions'

type Delivery = { guild: string; channel: string; issue: number; part: number; attempts: number; content: string; total: number }
// 先に受け付けた号から配信し、再試行待ちのサーバーはほかの配信先を待たせない。
const firstIssue = `NOT EXISTS
  (SELECT 1 FROM delivery older WHERE older.guild = d.guild AND older.issue < d.issue)`

export class DiscordSubscriptions {
  private storage: DurableObjectStorage
  private sql: SqlStorage
  constructor(ctx: DurableObjectState, private env: Bindings) {
    this.storage = ctx.storage
    this.sql = ctx.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS subscription
      (guild TEXT PRIMARY KEY, channel TEXT, since INTEGER NOT NULL, last_command TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS edition (issue INTEGER PRIMARY KEY, parts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS delivery (guild TEXT NOT NULL, issue INTEGER NOT NULL, part INTEGER NOT NULL DEFAULT 0,
        due INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (guild, issue));`)
  }

  async fetch(request: Request) {
    if (request.method !== 'POST' || !subscriptionsEnabled(this.env)) return new Response(null, { status: 404 })
    const path = new URL(request.url).pathname
    if (path === '/command') {
      const parsed = command.safeParse(await request.json())
      if (!parsed.success) return new Response(null, { status: 400 })
      return new Response(this.storage.transactionSync(() => this.change(parsed.data)))
    }
    if (path !== '/edition') return new Response(null, { status: 404 })
    const { time, parts, primary } = await request.json() as SharedEdition
    if (!Number.isSafeInteger(time) || time < Date.now() - 7 * dayMs || !Array.isArray(parts) ||
        !parts.length || !parts.every(p => typeof p === 'string' && p.length > 0 && p.length <= 2000)) {
      return new Response(null, { status: 400 })
    }
    // 予約を永続化する前に起床を確保する。重複した完了通知でも同じ号は一度だけ登録する。
    await this.storage.setAlarm(Date.now() + 100)
    this.storage.transactionSync(() => {
      const inserted = this.sql.exec('INSERT OR IGNORE INTO edition VALUES (?, ?) RETURNING issue', time, JSON.stringify(parts)).toArray()
      if (inserted.length) this.sql.exec(`INSERT INTO delivery (guild, issue)
        SELECT guild, ? FROM subscription WHERE channel IS NOT NULL AND channel != ? AND since <= ?`, time, primary ?? '', time)
    })
    return new Response(null, { status: 202 })
  }

  private change({ guild, channel, interaction, action }: SubscriptionCommand) {
    const current = this.sql.exec<{channel: string | null; last_command: string}>(
      'SELECT channel, last_command FROM subscription WHERE guild = ?', guild).toArray()[0]
    const status = current?.channel ? 'このサーバーの配信先は <#' + current.channel + '> です。' : 'このサーバーの配信先は未登録です。'
    if (action === '確認' || (current && BigInt(current.last_command) >= BigInt(interaction))) return status
    const next = action === '登録' ? channel : null
    if (current && current.channel === next) {
      this.sql.exec('UPDATE subscription SET last_command = ? WHERE guild = ?', interaction, guild)
      return status
    }
    this.sql.exec('DELETE FROM delivery WHERE guild = ?', guild)
    this.sql.exec('INSERT OR REPLACE INTO subscription VALUES (?, ?, ?, ?)', guild, next, Date.now(), interaction)
    return next ? '次の朝刊から <#' + next + '> に全記事とトレンドを届けます。' : 'このサーバーの朝刊配信を解除しました。'
  }

  async alarm() {
    const now = Date.now()
    this.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM delivery WHERE issue < ?', now - 7 * dayMs)
      this.sql.exec('DELETE FROM edition WHERE issue < ?', now - 7 * dayMs)
      this.sql.exec('DELETE FROM subscription WHERE channel IS NULL AND since < ?', now - dayMs)
    })
    if (!this.sql.exec('SELECT 1 FROM delivery LIMIT 1').toArray().length) return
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
    for (let i = 0; i < 5; i++) {
      const next = this.sql.exec<Delivery>(`SELECT d.guild, s.channel, d.issue, d.part, d.attempts,
        json_extract(e.parts, '$[' || d.part || ']') AS content, json_array_length(e.parts) AS total
        FROM delivery d JOIN subscription s USING (guild) JOIN edition e USING (issue)
        WHERE d.due <= ? AND ${firstIssue}
        ORDER BY d.due, d.issue, d.guild LIMIT 1`, Date.now()).toArray()[0]
      if (!next) break
      if (await this.send(next)) return
    }
    const earliest = this.sql.exec<{ next: number | null }>('SELECT min(due) AS next FROM delivery d WHERE ' + firstIssue).one().next
    if (earliest !== null) await this.storage.setAlarm(Math.max(Date.now() + 100, earliest))
  }

  // 全体の待機が必要なときは次の起床を設定して返す。
  private async send(item: Delivery) {
    const { guild, channel, issue, part } = item
    let status = 0
    let retry = Math.min(3600000, 10000 * 2 ** Math.min(9, item.attempts))
    let global = false
    try {
      const nonce = (await hash([channel, issue, part].join('/'))).slice(0, 24)
      const response = await fetch('https://discord.com/api/v10/channels/' + channel + '/messages', {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(8000),
        headers: { Authorization: 'Bot ' + this.env.DISCORD_BOT_TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: item.content, nonce, enforce_nonce: true, flags: 4, allowed_mentions: { parse: [] } }),
      })
      status = response.status
      if (response.ok) {
        const ack = JSON.parse(await limitedText(response, 50000))
        if (typeof ack.id !== 'string' || !/^\d+$/.test(ack.id) || ack.channel_id !== channel) throw new Error('Discord受領確認なし')
        if (part + 1 === item.total) this.sql.exec('DELETE FROM delivery WHERE guild = ? AND issue = ?', guild, issue)
        else {
          const wait = response.headers.get('X-RateLimit-Remaining') === '0' ? Number(response.headers.get('X-RateLimit-Reset-After')) || 1 : 0
          this.sql.exec('UPDATE delivery SET part = ?, attempts = 0, due = ? WHERE guild = ? AND issue = ?',
            part + 1, Date.now() + Math.max(100, Math.ceil(wait * 1000)), guild, issue)
        }
        return false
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
    if (status === 403 || status === 404) {
      // 送信中に管理者が宛先を変えていた場合は、新しい登録を残す。
      this.storage.transactionSync(() => {
        const removed = this.sql.exec(`UPDATE subscription SET channel = NULL, since = ?
          WHERE guild = ? AND channel = ? AND since <= ? RETURNING guild`, Date.now(), guild, channel, issue).toArray()
        if (removed.length) this.sql.exec('DELETE FROM delivery WHERE guild = ?', guild)
      })
    } else {
      const due = Date.now() + retry
      this.sql.exec('UPDATE delivery SET attempts = attempts + 1, due = ? WHERE guild = ? AND issue = ?', due, guild, issue)
      if (global || status === 401) {
        const until = Math.max(due, status === 401 ? Date.now() + 60000 : 0)
        await this.storage.put('pauseUntil', until)
        await this.storage.setAlarm(until)
        return true
      }
    }
    return false
  }
}
