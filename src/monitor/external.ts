// GitHub側の時計で当日を決める。翌朝7時までは直近の朝刊を監視する。
export function issueDay(now: number) {
  return new Date(now + 2 * 3600000).toISOString().slice(0, 10)
}

export interface WatchHealth {
  day: string
  news: { state: 'missing' | 'running' | 'failed' | 'done'; phase?:string; failures?:number } | null
  monitor: {resultAt: number | null; failed: boolean; notifyFailed: boolean; repairHints?: string[]} | null
}
export function validHealth(value: unknown, day: string): value is WatchHealth {
  if (!value || typeof value !== 'object' || !('day' in value) || value.day !== day ||
      !('news' in value) || !('monitor' in value)) return false
  const n = value.news, m = value.monitor
  return (n === null || (!!n && typeof n === 'object' && 'state' in n && ['missing','running','failed','done'].includes(String(n.state)))) &&
    (m === null || (!!m && typeof m === 'object' && 'resultAt' in m &&
      (m.resultAt === null || (typeof m.resultAt === 'number' && Number.isSafeInteger(m.resultAt) && m.resultAt > 0)) &&
      'failed' in m && typeof m.failed === 'boolean' && 'notifyFailed' in m && typeof m.notifyFailed === 'boolean' &&
      (!('repairHints' in m) || (Array.isArray(m.repairHints) && m.repairHints.length<=12 && m.repairHints.every(s=>typeof s==='string' && s.length<=160)))))
}
export function findings(day: string, now: number, health: WatchHealth | null) {
  const issues: Record<string,string> = {}
  const deadline = Date.parse(day + 'T08:15:00+09:00')
  if (health?.news?.state === 'failed') issues.newsFailed = '朝刊の実行が再試行後も失敗し、停止しました。'
  if (health?.monitor?.failed) issues.watchFailed = '8時の監視が実行環境の最終再試行でも失敗しました。'
  if (health?.monitor?.notifyFailed) issues.deliveryFailed = '8時の監視が異常を記録しましたが、Discordへの通知が3回以上失敗しています。'
  if (now < deadline) return issues
  if (!health?.monitor) issues.unreadable = '監視状態を外部から再照会しても取得できず、8:15までの結果を確認できません。'
  else if (health.monitor.resultAt === null || health.monitor.resultAt > deadline) {
    issues.deadline = health.monitor.resultAt === null ? '8:15までに当日の監視結果が記録されていません。' : '当日の監視結果は8:15を過ぎてから記録されました。'
  }
  if (health && !health.news) issues.newsUnavailable = '朝刊の実行状態を再照会しても取得できません。'
  else if (health?.news?.state === 'running') issues.newsStalled = '8:15を過ぎても当日の朝刊処理が完了していません。'
  else if (health?.news?.state === 'missing') issues.newsMissing = '当日の朝刊の実行記録がありません。'
  return issues
}
