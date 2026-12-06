import { readFile, appendFile } from 'node:fs/promises'
import { join } from 'node:path'

const env=process.env
const run='https://github.com/'+env.GITHUB_REPOSITORY+'/actions/runs/'+env.GITHUB_RUN_ID
async function main() {
  if (process.argv[2]==='body') {
    const symptoms=JSON.parse(Buffer.from(env.INCIDENT,'base64url').toString())
    console.log(['## 検知した症状','',...symptoms.map(s=>'- '+s),'','## 検証','',
      '修正前の回帰テスト失敗、修正後の成功、全テスト・型・Lint・ビルドを確認しました。',
      '担当者が差分を確認し、承認後に本番へ反映します。','', '[検証と費用の記録]('+run+')'].join('\n'))
    return
  }
  let usage
  try { usage=JSON.parse(await readFile(join(env.REPAIR_DIR,'usage.json'),'utf8')) } catch { /* 取得できなかった費用を0円と扱わない。 */ }
  const totals={input:0,cached:0,writes:0,output:0}
  for(const call of usage?.calls ?? []) for(const field of Object.keys(totals)) totals[field]+=call[field]
  const price=usage ? (usage.unconfirmed?'確認済み分 ':'推定 ')+'US$'+usage.estimatedUsd.toFixed(6) : '未計測'
  const uncertain=usage?.unconfirmed ? '（使用量未確定の呼び出し '+usage.unconfirmed+'回）' : ''
  const result=env.PR_URL?'テスト通過・修正PRを作成':env.VERIFICATION==='failure'?'検証不合格・PR見送り':
    env.PUBLISH==='failure'?'PR作成失敗':usage?.status ?? '実行結果を確認してください'
  const lines=['AsaSift 自動修正｜'+result,'GPT-6.2 Sol API料金　'+price+uncertain,
    ...(usage?['入力 '+totals.input+'（キャッシュ読取 '+totals.cached+'・書込 '+totals.writes+'）／出力 '+totals.output+' tokens']:[]),
    ...(env.PR_URL?['承認待ちのPR　'+env.PR_URL]:[]),'実行記録　'+run]
  await appendFile(env.GITHUB_STEP_SUMMARY,lines.join('  \n')+'\n')
  const hook=new URL(env.ALERT_WEBHOOK)
  if(hook.origin!=='https://discord.com'||hook.username||hook.password||hook.search||hook.hash||!/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/.test(hook.pathname)) throw Error()
  hook.searchParams.set('wait','true')
  const res=await fetch(hook,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json'},body:JSON.stringify({content:lines.join('\n'),allowed_mentions:{parse:[]},flags:4})})
  if(!res.ok || !/^\d+$/.test((await res.json()).id))throw Error()
}
main().catch(()=>{console.error('修正結果の記録または通知に失敗しました');process.exitCode=1})
