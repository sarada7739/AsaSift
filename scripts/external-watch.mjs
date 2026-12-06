import { appendFile, readFile, mkdir, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { findings, issueDay, validHealth } from '../src/monitor/external.ts'

const env = process.env
async function main() {
  if (process.argv[2] === 'day') { console.log(issueDay(Date.now())); return }
  const day = env.WATCH_DAY
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? '')) throw Error('対象日が不正です')
  const probe = process.argv[2] === 'probe'
  if (!/^\d{4}-\d{2}-\d{2}$/.test(env.WATCH_FROM ?? '')) throw Error('監視開始日の設定を確認してください')
  if (!probe && day < env.WATCH_FROM) { console.log('初回監視日の前です'); return }
  const statusUrl = new URL(env.WATCH_ENDPOINT)
  if (statusUrl.protocol !== 'https:' || !statusUrl.hostname.startsWith('asasift-monitor.') ||
      !statusUrl.hostname.endsWith('.workers.dev') || statusUrl.username || statusUrl.password || statusUrl.port ||
      statusUrl.pathname !== '/health' || statusUrl.search || statusUrl.hash || !env.WATCH_TOKEN) throw Error('状態照会の設定が不正です')
  statusUrl.searchParams.set('day', day)
  let health = null
  for (let i=0; i<3; i++) {
    try {
      const res = await fetch(statusUrl,{headers:{Authorization:'Bearer '+env.WATCH_TOKEN},redirect:'error',signal:AbortSignal.timeout(12000)})
      if (!res.ok) throw Error()
      const data = await res.json()
      if (!validHealth(data,day)) throw Error()
      health = data
      if (health.news && health.monitor) break
    } catch { health = null }
    if (i < 2) await delay(5000)
  }
  if (probe) {
    if (!health?.monitor || !health.news) throw Error('外部から本番の両方の状態を読み取れません')
    console.log('本番の配信・監視状態を認証付きで読み取りました。通知は送りません。')
    return
  }
  const issues = findings(day,Date.now(),health)
  const symptoms = [...new Set([...Object.values(issues), ...(health?.monitor?.repairHints ?? [])])].sort()
  if (health?.news?.state==='failed' && ['list','rank','read','prepare','send','mirror','finish'].includes(health.news.phase) &&
      Number.isSafeInteger(health.news.failures)) symptoms.push('配信の停止段階 '+health.news.phase+'、記録された失敗 '+health.news.failures+'回')
  if (symptoms.length && env.GITHUB_OUTPUT) {
    const incident = JSON.stringify(symptoms)
    const fingerprint = createHash('sha256').update(incident).digest('hex').slice(0,20)
    await appendFile(env.GITHUB_OUTPUT,'incident='+Buffer.from(incident).toString('base64url')+'\nfingerprint='+fingerprint+'\n')
  }
  const file = '.external-watch/' + day + '.json'
  let sent = []
  try { sent = JSON.parse(await readFile(file,'utf8')) } catch (e) { if (e.code !== 'ENOENT') throw e }
  const pending = Object.keys(issues).filter(key => !sent.includes(key))
  if (!pending.length) { console.log('新たな通知対象はありません'); return }
  const hook = new URL(env.ALERT_WEBHOOK)
  if (hook.origin !== 'https://discord.com' || hook.username || hook.password || hook.search || hook.hash ||
      !/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/.test(hook.pathname)) throw Error('通知先の設定が不正です')
  hook.searchParams.set('wait','true')
  const content = '⚠️ AsaSift 外部監視（' + day + '）\n' + pending.map(key=>'・'+issues[key]).join('\n')
  const res = await fetch(hook,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json'},
    body:JSON.stringify({content,allowed_mentions:{parse:[]},flags:4})})
  if (!res.ok || !/^\d+$/.test((await res.json()).id)) throw Error('Discordの受領を確認できません。次回の照合で再試行します')
  await mkdir('.external-watch',{recursive:true})
  await writeFile(file,JSON.stringify([...sent,...pending]),'utf8')
  await appendFile(env.GITHUB_OUTPUT,'delivered=true\n')
  console.log('異常を非公開チャンネルに通知しました')
}
main().catch(()=>{console.error('外部監視を完了できませんでした。接続・設定と実行履歴を確認してください。');process.exitCode=1})
