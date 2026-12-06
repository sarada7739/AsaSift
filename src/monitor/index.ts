import { postDiscord } from '../discord'
import { dayMs, jstDay } from '../utils/core'
import { inspect, type Check } from './check'
import type { Snapshot } from './audit'

interface Env {
  COORDINATOR: DurableObjectNamespace
  WATCH: DurableObjectNamespace
  ALERT_DISCORD_WEBHOOK_URL?: string
}
interface Run {
  time: number
  phase: 'check' | 'recheck' | 'notify' | 'done'
  alert?: string
  attempts: number
}
export class MorningWatch {
  constructor(private ctx: DurableObjectState, private env: Env) {}

  async fetch(request: Request) {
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

  async alarm() {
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
      if (!check.issues.length) {
        console.log(JSON.stringify({ event: 'morning_check_ok', day }))
        await this.save({ ...run, phase: 'done' }, Date.now() + 2 * dayMs)
        return
      }
      const details = check.issues.slice(0, 8).map(s => s.replace(/https?:\/\/\S+/gi, '').replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 180))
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
  fetch() { return new Response(null, { status: 404 }) },
} satisfies ExportedHandler<Env>
