import { dayMs, hash, jstDay, limitedText } from '../utils/core'
import { executePaper } from './index'
import { hookEndpoint } from './registration'
import { maxPaperBytes } from './paper'
import { editionStats, waitForWebhook } from './edition-records'

const failure = (error: string, status: number) => Response.json({ error }, { status })
type Edit = { revision: number; digest: string; content: string | null; title: string | null; confirmation: string }
type Target = { issue: number; part: number; channel: string; hook: string; message: string; sealed: string | null; failures: number } & Omit<Edit, 'confirmation'>
const editsToSend = `FROM edition_edit e JOIN edition_message m USING(issue,part)
  LEFT JOIN webhook_wait w ON w.channel=m.channel
  WHERE m.revision<e.revision AND m.failed_revision<e.revision`

export class EditionCorrections {
  private sql: SqlStorage
  constructor(private storage: DurableObjectStorage) { this.sql = storage.sql }

  async request(request: Request) {
    const url = new URL(request.url), day = url.searchParams.get('day') ?? ''
    const start = Date.parse(day + 'T00:00:00+09:00')
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(start) || jstDay(start) !== day) return failure('対象日が不正です', 400)
    const row = this.sql.exec<{ issue: number; parts: string }>(`SELECT issue,parts FROM edition WHERE issue>=? AND issue<? AND issue>? ORDER BY issue DESC LIMIT 1`,
      start, start + dayMs, Date.now() - 7 * dayMs).toArray()[0]
    const statusOnly = request.method === 'GET' && url.pathname === '/ops/status'
    if (!row) return statusOnly ? Response.json({ day, available: false, reason: 'no-edition' }) : failure('保存期間内に対象の号がありません', 404)
    const { issue } = row, parts: string[] = JSON.parse(row.parts)
    const stats = editionStats(this.sql, issue)
    if (!stats) return statusOnly ? Response.json({ day, available: false, reason: 'untracked' }) : failure('この号は全宛先の履歴記録を始める前の号です', 409)
    if (statusOnly) {
      const statuses = this.sql.exec(`SELECT e.part,e.revision,count(m.channel) AS received,
        count(*) FILTER(WHERE m.revision=e.revision) AS applied,
        count(*) FILTER(WHERE m.failed_revision=e.revision) AS unavailable
        FROM edition_edit e LEFT JOIN edition_message m USING(issue,part) WHERE e.issue=? GROUP BY e.part ORDER BY e.part`, issue).toArray()
      const posts = this.sql.exec(`SELECT j.key AS part,substr(coalesce(e.content,j.value),1,85) AS excerpt
        FROM json_each(?) j LEFT JOIN edition_edit e ON e.issue=? AND e.part=j.key ORDER BY j.key`, row.parts, issue).toArray()
      const paper = this.sql.exec<{ title: string }>(`SELECT coalesce(e.title,p.title) AS title FROM edition_paper p
        LEFT JOIN edition_edit e ON p.issue=e.issue AND e.part=-1 WHERE p.issue=?`, issue).toArray()[0]
      return Response.json({ day, issue, available: true, posts: paper ? [{ part: 'paper', excerpt: paper.title }, ...posts] : posts, ...stats, corrections: statuses })
    }
    if (request.method !== 'POST' || !['/ops/preview', '/ops/apply'].includes(url.pathname)) return failure('対象外の操作です', 404)
    const partText = url.searchParams.get('part') ?? '', part = partText === 'paper' ? -1 : Number(partText)
    if (partText !== 'paper' && (!/^\d+$/.test(partText) || !Number.isSafeInteger(part) || part >= parts.length)) return failure('投稿番号が不正です', 400)
    const saved = this.sql.exec<Edit>('SELECT revision,digest,content,title,confirmation FROM edition_edit WHERE issue=? AND part=?', issue, part).toArray()[0]
    let png: ArrayBuffer | null = null, title: string | null = null, content: string | null = null, newDigest: string, before: string
    if (part === -1) {
      const original = this.sql.exec<{ title: string }>('SELECT title FROM edition_paper WHERE issue=?', issue).toArray()[0]
      if (!original) return failure('この号には紙面がありません', 404)
      before = saved?.title ?? original.title
      let form: FormData
      try { form = await request.formData() } catch { return failure('紙面の添付形式を確認してください', 400) }
      const file = form.get('png')
      title = typeof form.get('title') === 'string' ? String(form.get('title')).trim() : ''
      if (!title || title.length > 500 || !file || typeof file === 'string' || file.type !== 'image/png' || file.size < 33 || file.size > maxPaperBytes) return failure('PNGまたは代替テキストが不正です', 400)
      png = await file.arrayBuffer()
      if (!new Uint8Array(png, 0, 8).every((v, i) => v === [137, 80, 78, 71, 13, 10, 26, 10][i])) return failure('PNG形式を確認してください', 400)
      const bytes = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', png)), n => n.toString(16).padStart(2, '0')).join('')
      newDigest = await hash(JSON.stringify([bytes, title]))
    } else {
      before = saved?.content ?? parts[part]
      try { content = (await limitedText(request, 8000)).trim() } catch { return failure('訂正本文を読み取れません', 400) }
      if (!content.trim() || content.length > 2000) return failure('本文は1〜2000文字で指定してください', 400)
      newDigest = await hash(content)
    }
    const revision = saved?.revision ?? 0
    const confirmation = await hash(JSON.stringify([issue, part, revision, newDigest]))
    const affected = this.sql.exec<{ n: number }>('SELECT count(*) AS n FROM edition_message WHERE issue=? AND part=?', issue, part).one().n
    if (url.pathname === '/ops/preview') return Response.json({ day, part, before, after: content ?? title, received: affected, confirmation })
    const provided = request.headers.get('X-Preview')
    if (saved?.digest === newDigest && saved.confirmation === provided) {
      await this.storage.setAlarm(Date.now() + 100)
      return Response.json({ day, part, revision, queued: true })
    }
    if (provided !== confirmation) return failure('内容または版が異なります。再度プレビューしてください', 409)
    const committed = this.storage.transactionSync(() => {
      if (issue <= Date.now() - 7 * dayMs) return false
      const current = this.sql.exec<{ revision: number }>('SELECT revision FROM edition_edit WHERE issue=? AND part=?', issue, part).toArray()[0]
      if ((current?.revision ?? 0) !== revision) return false
      this.sql.exec('INSERT OR REPLACE INTO edition_edit VALUES (?,?,?,?,?,?,?,?)', issue, part, revision + 1, newDigest, content, png, title, confirmation)
      this.sql.exec('UPDATE edition_message SET failures=0 WHERE issue=? AND part=?', issue, part)
      return true
    })
    if (committed) await this.storage.setAlarm(Date.now() + 100)
    return committed ? Response.json({ day, part, revision: revision + 1, queued: true }, { status: 202 }) : failure('対象の版が変わりました', 409)
  }

  next() {
    return this.sql.exec<{ due: number | null }>('SELECT min(max(m.edit_due,coalesce(w.until_ms,0))) AS due ' + editsToSend).one().due
  }

  async sendOne(key: string) {
    const item = this.sql.exec<Target>(`SELECT e.issue,e.part,e.revision,e.digest,e.content,e.title,m.channel,m.hook,m.message,m.failures,
      (SELECT s.sealed FROM webhook_subscription s WHERE s.channel=m.channel AND s.hook=m.hook) AS sealed
      ${editsToSend} AND max(m.edit_due,coalesce(w.until_ms,0))<=? ORDER BY m.edit_due,e.issue,e.part,m.channel LIMIT 1`, Date.now()).toArray()[0]
    if (!item) return 0
    const { issue, part, channel, revision } = item
    let retry = Math.min(3600000, 10000 * 2 ** Math.min(9, item.failures)), status = 0, global = false
    try {
      if (!item.sealed) status = 404
      else {
        const hook = await hookEndpoint(key, channel, item.hook, item.sealed)
        // 保存済み受領IDだけをPATCHする。失効・削除時にも新規投稿は作らない。
        const opts = { redirect: 'manual', signal: AbortSignal.timeout(12000) } as const
        let response = await fetch(hook, opts), size = 0
        if (response.ok) {
          const meta = JSON.parse(await limitedText(response, 16000))
          if (meta.id !== item.hook || meta.channel_id !== channel) response = new Response(null, { status: 404 })
          else if (part === -1) {
            const file = this.sql.exec<{ png: ArrayBuffer }>('SELECT png FROM edition_edit WHERE issue=? AND part=-1 AND revision=?', issue, revision).toArray()[0]
            if (!file) return 0
            size = file.png.byteLength
            response = await executePaper(hook, { date: jstDay(issue), title: item.title!, png: file.png }, fetch, item.message)
          } else {
            response = await fetch(hook + '/messages/' + item.message, {
...opts, method: 'PATCH', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ content: item.content, allowed_mentions: { parse: [] }, flags: 4 })
})
          }
        }
        status = response.status
        if (response.ok) {
          const m = JSON.parse(await limitedText(response, 64000)), a = m.attachments?.[0]
          const matches = part >= 0 ? m.content === item.content :
            m.attachments?.length === 1 && a.filename === 'asasift-' + jstDay(issue) + '.png' && a.size === size &&
            a.content_type === 'image/png' && a.description === 'AsaSift 朝刊　' + jstDay(issue) + '　' + item.title
          if (m.id !== item.message || m.channel_id !== channel || m.webhook_id !== item.hook || !matches) {
            throw Error('訂正の受領未確認')
          }
          if (response.headers.get('X-RateLimit-Remaining') === '0') {
            waitForWebhook(this.sql, channel, Date.now() + 1000 * (Number(response.headers.get('X-RateLimit-Reset-After')) || 1))
          }
          this.sql.exec('UPDATE edition_message SET revision=?,digest=?,failures=0,edit_due=0 WHERE issue=? AND part=? AND channel=?',
            revision, part >= 0 ? item.digest : null, issue, part, channel)
          return 0
        }
        if (status === 429) {
          global = response.headers.get('X-RateLimit-Global') === 'true'
          const wait = Number(response.headers.get('Retry-After'))
          const data = JSON.parse(await limitedText(response, 4000))
          const seconds = Math.max(wait || 0, Number(data.retry_after) || 0)
          if (Number.isFinite(seconds) && seconds > 0) retry = Math.ceil(seconds * 1000)
          global ||= data.global === true
        } else await response.body?.cancel()
      }
    } catch { /* 応答を失った場合も同じ投稿への同じ編集を再試行する。 */ }
    if ([400, 401, 403, 404, 413].includes(status)) {
      this.sql.exec('UPDATE edition_message SET failed_revision=? WHERE issue=? AND part=? AND channel=?', revision, issue, part, channel)
      return 0
    }
    const due = Date.now() + retry
    if (status === 429) waitForWebhook(this.sql, channel, due)
    this.sql.exec('UPDATE edition_message SET failures=failures+1,edit_due=? WHERE issue=? AND part=? AND channel=?', due, issue, part, channel)
    return global ? due : 0
  }
}
