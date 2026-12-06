import { postDiscord } from '../discord'
import { dayMs, jstDay } from '../utils/core'
import { inspect, repairHints, type Check } from './check'
import type { Snapshot } from './audit'
import { routeRepair } from './repair-access'

interface Env {
  COORDINATOR: DurableObjectNamespace
  WATCH: DurableObjectNamespace
  ALERT_DISCORD_WEBHOOK_URL?: string
  STATUS_READ_TOKEN?: string
}
interface Run {
  time: number
  phase: 'check' | 'recheck' | 'notify' | 'done'
  alert?: string
  attempts: number
  resultAt?: number
  alarmFailed?: boolean
  repairHints?: string[]
}
export class MorningWatch {
  constructor(private ctx: DurableObjectState, private env: Env) {}

  async fetch(request: Request) {
    if (request.method === 'GET' && new URL(request.url).pathname === '/execution') {
      const run = await this.ctx.storage.get<Run>('run')
      return Response.json({ resultAt: run?.resultAt ?? null, failed: !!run?.alarmFailed, notifyFailed: run?.phase === 'notify' && run.attempts >= 3,
        ...(run?.repairHints?.length ? {repairHints:run.repairHints} : {}) })
    }
    const time = Number(new URL(request.url).searchParams.get('time'))
    if (request.method !== 'POST' || !Number.isSafeInteger(time) || time <= 0) return new Response(null, { status: 400 })
    await this.ctx.storage.transaction(async tx => {
      if (await tx.get('run')) return
      await tx.put('run', { time, phase: 'check', attempts: 0 } satisfies Run)
      await tx.setAlarm(Date.now() + 100)
    })
    return new Response(null, { status: 202 })
  }

  private async save(run: Run, at: number) {
    await this.ctx.storage.transaction(async tx => {
      await tx.put('run', run)
      await tx.setAlarm(at)
    })
  }

  private async check(day: string, final: boolean): Promise<Check> {
    const ns = this.env.COORDINATOR
    const news = ns.get(ns.idFromName('daily-news'))
    try {
      const result = await news.fetch('https://internal.invalid/audit?day=' + day)
      if (!result.ok) throw new Error('実行記録を取得できません')
      const snapshot = await result.json<Snapshot>()
      return await inspect(snapshot, async id => {
        const response = await news.fetch('https://internal.invalid/audit/messages/' + id)
        if (!response.ok) throw new Error('投稿を確認できません')
        return (await response.json<{ content: string | null }>()).content
      }, final)
    } catch {
      return final ? { issues: ['配信Workerの実行記録を確認できません。'] } : { retry: true, issues: [] }
    }
  }

  async alarm(info?: AlarmInvocationInfo) {
    try { await this.advance() } catch (error) {
      if (info && info.retryCount >= 6) {
        const run = await this.ctx.storage.get<Run>('run')
        if (run && run.phase !== 'done') await this.ctx.storage.put('run', { ...run, alarmFailed: true })
      }
      throw error
    }
  }

  private async advance() {
    const run = await this.ctx.storage.get<Run>('run')
    if (!run) return
    if (run.phase === 'done') {
      const expires = run.time + 2 * dayMs
      if (Date.now() >= expires) await this.ctx.storage.deleteAll()
      else await this.ctx.storage.setAlarm(expires)
      return
    }
    const day = jstDay(run.time)
    if (run.phase !== 'notify') {
      const check = await this.check(day, run.phase === 'recheck')
      if (check.retry) {
        await this.save({ ...run, phase: 'recheck' }, Math.max(Date.now() + 1000, run.time + 600000))
        return
      }
      run.resultAt = Date.now()
      if (!check.issues.length) {
        console.log(JSON.stringify({ event: 'morning_check_ok', day }))
        await this.save({ ...run, phase: 'done' }, Date.now() + 2 * dayMs)
        return
      }
      const details = check.issues.slice(0, 8).map(s => s.replace(/https?:\/\/\S+/gi, '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 180))
      run.repairHints = repairHints(check.issues)
      run.alert = '⚠️ AsaSift 朝刊の異常（' + day + '）\n' + details.map(s => '・' + s).join('\n') +
        (check.issues.length > details.length ? '\nほか' + (check.issues.length - details.length) + '件' : '')
      // 通知先の障害でも、再照合で元の異常を取り消さず同じ報告を再送できるようにする。
      await this.save({ ...run, phase: 'notify' }, Date.now() + 100)
      return
    }
    try {
      await postDiscord(this.env.ALERT_DISCORD_WEBHOOK_URL, run.alert!)
    } catch {
      run.attempts++
      console.warn(JSON.stringify({ event: 'morning_alert_pending', day, attempts: run.attempts }))
      await this.save(run, Date.now() + Math.min(60, 2 ** Math.min(6, run.attempts)) * 60000)
      return
    }
    console.log(JSON.stringify({ event: 'morning_alert_delivered', day }))
    await this.save({ ...run, phase: 'done', alert: undefined }, Date.now() + 2 * dayMs)
  }
}

export default {
  async scheduled(controller: ScheduledController, env: Env) {
    const watch = env.WATCH.get(env.WATCH.idFromName(jstDay(controller.scheduledTime)))
    const response = await watch.fetch('https://internal.invalid/start?time=' + controller.scheduledTime, { method: 'POST' })
    if (!response.ok) throw new Error('朝刊の監視を開始できません')
  },
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url)
    if (url.pathname==='/sol-repair/reserve' || url.pathname==='/sol-repair/probe') return routeRepair(request,env.COORDINATOR,url.pathname.endsWith('/probe'))
    if (request.method !== 'GET' || url.pathname !== '/health' || !env.STATUS_READ_TOKEN ||
      request.headers.get('Authorization') !== 'Bearer ' + env.STATUS_READ_TOKEN) return new Response(null, {status:404})
    const day = url.searchParams.get('day') ?? ''
    if (![jstDay(Date.now()), jstDay(Date.now()-dayMs)].includes(day)) return new Response(null,{status:400})
    const read = async (ns: DurableObjectNamespace, name: string) => {
      const r = await ns.get(ns.idFromName(name)).fetch('https://internal.invalid/execution?day=' + day)
      if (!r.ok) throw new Error('状態を照会できません')
      return r.json()
    }
    const [news, monitor] = await Promise.allSettled([read(env.COORDINATOR,'daily-news'), read(env.WATCH,day)])
    return Response.json({day, news: news.status === 'fulfilled' ? news.value : null,
      monitor: monitor.status === 'fulfilled' ? monitor.value : null}, {headers:{'Cache-Control':'no-store'}})
  },
} satisfies ExportedHandler<Env>
