import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { parseEnv } from 'node:util'
import { fileURLToPath } from 'node:url'
import { unstable_readConfig } from 'wrangler'

// 宛先を読み取り専用で照合し、URLは標準出力・コマンド引数・履歴に出さない。
async function channel(secret) {
  const url = new URL(secret)
  if (url.origin !== 'https://discord.com' || url.username || url.password || url.search || url.hash ||
      !/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/.test(url.pathname)) throw new Error()
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw new Error()
  const data = await response.json()
  if (!/^\d+$/.test(data.channel_id)) throw new Error()
  return data.channel_id
}
try {
  const config = parseEnv(await readFile(new URL('../.dev.vars.production',import.meta.url),'utf8'))
  const alert = config.ALERT_DISCORD_WEBHOOK_URL?.trim()
  if (!alert) throw new Error()
  const auditChannel = unstable_readConfig({ config: 'wrangler.jsonc' }).vars?.SUBSCRIPTION_AUDIT_CHANNEL_ID
  if (auditChannel && !/^\d{1,20}$/.test(auditChannel)) throw new Error()
  const [reader,operator] = await Promise.all([auditChannel || channel(config.DISCORD_WEBHOOK_URL),channel(alert)])
  if (reader === operator) throw new Error()
  const cli = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js',import.meta.url))
  const write = spawnSync(process.execPath,[cli,'secret','put','ALERT_DISCORD_WEBHOOK_URL','--config','wrangler.monitor.jsonc'],{
    input:alert, stdio:['pipe','ignore','ignore'], timeout:90000,
  })
  if (write.status !== 0) throw new Error()
  console.log('朝刊と異なる通知チャンネルを確認し、本番監視Workerに登録しました。')
} catch {
  console.error('通知先を登録できませんでした。2つのWebhookの設定、別チャンネルであること、Wranglerの認証を確認してください。')
  process.exitCode = 1
}
