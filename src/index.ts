import { config } from './config'
import { sites } from './config/sites'
import { Analyst } from './ai'
import { RenderSession } from './crawler/browser'
import { Crawler } from './crawler'
import { unavailable } from './crawler/community'
import { morningAvatarUrl, postDiscordMessage, readDiscord } from './discord'
import { handleRegistration, subscriptions, subscriptionsEnabled } from './discord/registration'
export { DiscordSubscriptions } from './discord/subscriptions'
export { EditionOperations } from './discord/edition-admin'
import { research } from './research'
import { Budget } from './storage/budget'
import { Delivered } from './storage/history'
import { newJob, step, type Job, type Services } from './pipeline'
import { localServices } from './pipeline/local'
import type { Bindings, Ledger } from './types'
import { hash, jstDay, log } from './utils/core'
import { snapshot, type Audit } from './monitor/audit'
import { reserveRepair } from './monitor/repair-access'
import { PaperCache } from './discord/paper-cache'
import type { EditionStats } from './discord/edition-records'

type Env = Bindings & { LOCAL_DEMO?: string }
class SqlLedger implements Ledger {
  constructor(private storage: DurableObjectStorage) {
    storage.sql.exec('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  }
  async get<T>(key: string): Promise<T | undefined> {
    const row = this.storage.sql.exec<{ value: string }>('SELECT value FROM state WHERE key = ?', key).toArray()[0]
    return row ? JSON.parse(row.value) : undefined
  }
  async put(entries: Record<string, unknown>) {
    this.storage.transactionSync(() => {
      for (const [key, value] of Object.entries(entries)) {
        this.storage.sql.exec('INSERT INTO state (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value))
      }
    })
  }
}
export class NewsCoordinator {
  private ledger: SqlLedger
  private running?: Promise<void>
  constructor(private ctx: DurableObjectState, private env: Env) { this.ledger = new SqlLedger(ctx.storage) }

  async fetch(request: Request) {
    const url = new URL(request.url)
    if (request.method==='GET' && url.pathname==='/repair-ready') return new Response(null,{status:204})
    if (request.method==='POST' && url.pathname==='/repair-reserve') return reserveRepair(request,this.ctx.storage)
    if (request.method === 'GET' && url.pathname === '/execution') {
      const day = url.searchParams.get('day')
      const [job, complete, fatal] = await Promise.all([
        this.ledger.get<Job>('job'), this.ledger.get<number>('lastFinished'), this.ledger.get<number>('alarmFailed'),
      ])
      const active = !!job && jstDay(job.time) === day
      // 前日のジョブが停止したままでも、当日の配信開始を妨げる。
      const stopped = job ? job.failures >= 3 || fatal === job.time : !!fatal && jstDay(fatal) === day && (!complete || fatal > complete)
      const state = stopped ? 'failed' : active ? 'running' : complete && jstDay(complete) === day ? 'done' : 'missing'
      let delivery: EditionStats|null=null
      if (day && subscriptionsEnabled(this.env)) {
        const stats=await subscriptions(this.env).fetch('https://internal.invalid/stats?day='+encodeURIComponent(day))
        if (stats.ok) delivery=await stats.json<EditionStats|null>()
      }
      return Response.json({ state, delivery, ...(stopped && job ? {phase:job.phase,failures:job.failures} : {}) })
    }
    if (request.method === 'GET' && url.pathname === '/audit') {
      const day = url.searchParams.get('day') ?? ''
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return new Response(null, { status: 400 })
      const [job, finished] = await Promise.all([this.ledger.get<Job>('job'), this.ledger.get<Audit>('morningAudit')])
      const result = snapshot(day, job, finished)
      const audit = result.audit
      if (audit?.subscriptionChannel && result.state === 'finished' && audit.parts.length) {
        const receipts = await subscriptions(this.env).fetch('https://internal.invalid/receipts?issue=' + audit.time + '&channel=' + audit.subscriptionChannel)
        if (!receipts.ok) return new Response(null,{status:503})
        const { parts, pending, delivery } = await receipts.json<{parts:{part:number;message:string|null;digest?:string;original?:string}[];pending:boolean;delivery?:EditionStats}>()
        for (const row of parts) {
          const planned=audit.parts[row.part]
          if (!row.message || !planned) continue
          planned.id=row.message
          if (row.digest && typeof row.original==='string') {planned.digest=row.digest; planned.original=row.original}
        }
        // 画像投稿の本文は空。従来の本文の番号を照合してから、監視対象の先頭に画像を加える。
        const cover = parts.find(row => row.part === -1)
        if (cover) audit.parts.unshift({article:0,digest:await hash(''),id:cover.message ?? undefined})
        if (delivery) result.delivery=delivery
        if (pending || (delivery && delivery.pending+delivery.retrying>0)) result.state = 'running'
      }
      return Response.json(result)
    }
    if (request.method === 'GET' && /^\/audit\/messages\/\d{1,22}$/.test(url.pathname)) {
      try {
        const id = url.pathname.split('/').at(-1)!
        if (subscriptionsEnabled(this.env)) {
          const receipt = await subscriptions(this.env).fetch('https://internal.invalid/messages/' + id)
          if (receipt.status !== 404) return receipt
        }
        const content = await readDiscord(this.env.DISCORD_WEBHOOK_URL, id)
        return Response.json({ content })
      } catch { return new Response(null, { status: 503 }) }
    }
    const time = Number(new URL(request.url).searchParams.get('time'))
    if (request.method !== 'POST' || !Number.isSafeInteger(time) || time <= 0) return new Response(null, { status: 400 })
    await this.ctx.blockConcurrencyWhile(async () => {
      const latest = await this.ledger.get<number>('latest') || 0
      if (time > latest) await this.ledger.put({ latest: time })
      if (!await this.ctx.storage.getAlarm()) await this.ctx.storage.setAlarm(Date.now() + 50)
    })
    return new Response(null, { status: 202 })
  }
  alarm(info?: AlarmInvocationInfo) {
    if (!this.running) this.running = this.advance().catch(async error => {
      if (info && info.retryCount >= 6) {
        const job = await this.ledger.get<Job>('job')
        await this.ledger.put({ alarmFailed: job?.time ?? await this.ledger.get<number>('latest') })
      }
      throw error
    }).finally(() => { this.running = undefined })
    return this.running
  }
  private async advance() {
    const storage = this.ctx.storage, ledger = this.ledger, env = this.env
    const cfg = config(env), budget = new Budget(ledger), history = new Delivered(ledger, env.NEWS_KV, cfg.ttl)
    let job = await ledger.get<Job>('job')
    const time = await ledger.get<number>('latest') ?? 0
    if (!job && time <= (await ledger.get<number>('lastFinished') ?? 0)) return
    const morning = new Date(job?.time ?? time).toISOString().slice(11,16) === '22:00'
    const renderer = new RenderSession(env.BROWSER, cfg, budget, ledger, morning ? Math.min(20,cfg.browserSeconds) : 0)
    const crawler = new Crawler(ledger, renderer, fetch, env), analyst = new Analyst(env.AI, cfg, budget, env.OPENAI_API_KEY)
    const configured = sites.map(site => ({ ...site, policy: unavailable(site, env) }))
    let s: Services = { sites: configured, cfg, budget, history, ledger, now: Date.now,
      list: site => crawler.list(site), page: (site, c) => crawler.page(site, c),
      rank: cs => analyst.rank(cs), analyze: (c,p) => analyst.summarize(c,p),
      research: story => research(story, cfg, env.OPENAI_API_KEY, budget),
      trend: stories => analyst.trend(stories),
      send: text => postDiscordMessage(env.DISCORD_WEBHOOK_URL, text, fetch, morningAvatarUrl),
      preparePaper: (data,issue,primary) => new PaperCache(storage.sql).prepare(data,issue,p => renderer.newspaper(p),primary ? env.DISCORD_WEBHOOK_URL : undefined),
      ...(env.LOCAL_DEMO !== 'true' && subscriptionsEnabled(env) ? { distribute: async (edition) => {
        let body: string | FormData = JSON.stringify(edition)
        if (edition.paperKey) {
          const image = new PaperCache(storage.sql).image(edition.paperKey), form = new FormData()
          form.set('edition',body)
          form.set('title',image.title)
          form.set('png',new Blob([image.png],{type:'image/png'}),'paper.png')
          body = form
        }
        const response = await subscriptions(env).fetch('https://internal.invalid/edition', { method: 'POST', body })
        if (!response.ok) throw new Error('購読先への朝刊配信を予約できません')
      }, subscriptionChannel: env.SUBSCRIPTION_AUDIT_CHANNEL_ID } : {}),
    }
    if (env.LOCAL_DEMO === 'true') s = localServices(s, job?.time ?? time)
    if (!job) { job = await newJob(s, time); await ledger.put({ job }) }
    // 実行環境が中断しても、最後に確定した段階から復帰する。
    await storage.setAlarm(Date.now() + 240000)
    try {
      await step(s, job)
      // 完了直後に到着したCronも取りこぼさないよう、次のアラーム側で待機状態を判定する。
      await storage.setAlarm(Date.now() + 1100)
    } catch (error) {
      const saved = await ledger.get<Job>('job')
      if (!saved) throw error
      saved.failures++
      await ledger.put({ job: saved })
      const status = error instanceof Error && /^Discord HTTP \d{3}$/.test(error.message) ? error.message : '外部応答または保存を確認できません'
      log(cfg.logLevel, 'step_failed', { phase: saved.phase, attempt: saved.failures, reason: status }, 'error')
      if (saved.failures < 3) await storage.setAlarm(Date.now() + saved.failures * 60000)
      else await storage.deleteAlarm()
    } finally { await renderer.close() }
  }
}
export default {
  async scheduled(controller: ScheduledController, env: Env) {
    if (env.LOCAL_DEMO !== 'true' && env.SUBSCRIPTION_AUDIT_CHANNEL_ID) {
      if (!/^\d{1,20}$/.test(env.SUBSCRIPTION_AUDIT_CHANNEL_ID) || !subscriptionsEnabled(env)) throw new Error('購読配信の設定を確認してください')
      // 手動の日時指定で、購読者に別の号を誤送信しない。
      if (new Date(controller.scheduledTime).toISOString().slice(11,16) !== '22:00') return
    } else if (env.LOCAL_DEMO !== 'true' && !env.DISCORD_WEBHOOK_URL?.trim()) {
      log(config(env).logLevel, 'discord_secret_missing', {}, 'error')
      return
    }
    const id = env.COORDINATOR.idFromName('daily-news')
    const response = await env.COORDINATOR.get(id).fetch('https://internal.invalid/start?time=' + controller.scheduledTime, { method: 'POST' })
    if (!response.ok) throw new Error('定期実行を登録できません')
  },
  fetch(request: Request, env: Env) {
    if (env.LOCAL_DEMO === 'true') return new Response(null, { status: 404 })
    return handleRegistration(request, env)
  },
} satisfies ExportedHandler<Env>
