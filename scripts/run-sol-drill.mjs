import { appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { generate } from './repair-agent.mjs'

// 実モデル以外で提案を補完しない。課金する工程にはGitの書き込み権限を渡さない。
const env = process.env
if (!env.DRILL_KEY || env.GITHUB_REF !== 'refs/heads/drill/sol-pr-20261206' || env.GITHUB_RUN_ATTEMPT !== '1') throw Error('単発試験の設定を確認してください')
const result = await generate({root:process.cwd(), dir:env.REPAIR_DIR, key:env.DRILL_KEY, budget:0.50,
  incident:JSON.parse(Buffer.from(env.INCIDENT,'base64url').toString())})
if (result.status !== '修正案あり' || result.unconfirmed || result.estimatedUsd>0.50) throw Error('提案または費用を確定できません')
const plan=JSON.parse(await readFile(join(env.REPAIR_DIR,'proposal.json'),'utf8'))
if (!plan.edits.length || plan.edits.some(e=>e.path!=='src/drill/missing-articles.ts')) throw Error('試験対象外の提案です')
await appendFile(env.GITHUB_OUTPUT,'proposed=true\n')
