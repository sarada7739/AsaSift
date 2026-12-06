import { createHash, randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const store = join(root, '.wrangler', 'harness')
const worklog = join(root, 'WORKLOG.md')
const scripts = ['test', 'typecheck', 'lint', 'build', 'check:guide']
const hallmarkRevision = '04977e15f3dfd6ee4b74c887dac3eb52665d6c92'

async function recordWork(kind, text) {
  const summary = text.trim().replace(/\s+/gu, ' ')
  if (!summary) throw new Error('記録する作業内容を指定してください')
  const date = new Date().toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false })
  await appendFile(worklog, `- ${date} JST 【${kind}】${summary}\n`, 'utf8')
}

async function showRecentWork() {
  let text
  try { text = await readFile(worklog, 'utf8') } catch (error) {
    if (error.code !== 'ENOENT') throw error
    text = ''
  }
  const entries = text.split(/\r?\n/).filter(line => line.startsWith('- ')).slice(-5)
  console.log('\n直近の作業履歴（全件は WORKLOG.md）')
  console.log(entries.join('\n') || 'まだ記録がありません。')
}

// 認証ファイル、ブラウザ画像、生成物は検証指紋に含めない。
async function fingerprint() {
  const hash = createHash('sha256')
  async function add(path) {
    const data = await readFile(join(root, path))
    hash.update(path + '\0' + data.length + '\0').update(data)
  }
  async function visit(dir) {
    const items = await readdir(join(root, dir), { withFileTypes: true })
    for (const item of items.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      if (item.name.startsWith('.')) continue
      const path = dir + '/' + item.name
      if (item.isDirectory()) await visit(path)
      else if (item.isFile()) await add(path)
    }
  }
  for (const dir of ['guide', 'scripts', 'src', 'tests', '.github/workflows']) await visit(dir)
  for (const path of ['package.json','package-lock.json','tsconfig.json','eslint.config.js','vitest.config.ts','wrangler.jsonc','wrangler.local.jsonc','wrangler.monitor.jsonc']) await add(path)
  return hash.digest('hex')
}

async function verify() {
  if (!process.env.npm_execpath) throw new Error('npm run verify から起動してください')
  await mkdir(store, { recursive: true })
  const report = { started: new Date().toISOString(), fingerprint: await fingerprint(), result: '実行中または中断', steps: [] }
  const file = join(store, report.started.replaceAll(':','-') + '-' + randomUUID() + '.json')
  async function save() {
    await writeFile(file + '.tmp', JSON.stringify(report,null,2))
    await rename(file + '.tmp',file)
  }
  await save()
  for (const script of scripts) {
    const start = Date.now()
    const run = spawnSync(process.execPath, [process.env.npm_execpath,'run',script], {
      cwd: root, stdio: 'inherit',
      env: { ...process.env, WRANGLER_LOG_PATH: join(root,'.wrangler','logs'), WRANGLER_SEND_METRICS:'false' },
    })
    const ok = run.status === 0
    report.steps.push({ script, ok, seconds: Math.round((Date.now() - start)/1000) })
    if (!ok) report.result = '失敗'
    await save()
    if (!ok) {
      process.exitCode = 1
      await recordWork('検証', `失敗。npm run ${script} で停止。検証開始 ${report.started}`)
      return
    }
  }
  report.result = await fingerprint() === report.fingerprint ? '成功' : '検証中に変更あり'
  if (report.result !== '成功') process.exitCode = 1
  await save()
  await recordWork('検証', `${report.result}。対象 ${scripts.join('、')}。検証開始 ${report.started}`)
  console.log('検証記録 ' + file)
}

async function resume() {
  try {
    console.log(await readFile(join(root,'HANDOFF.md'),'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    console.log('この端末にはまだ引き継ぎメモがありません。')
  }
  await showRecentWork()
  let files
  try { files = await readdir(store) } catch (error) { if (error.code !== 'ENOENT') throw error; files = [] }
  const last = files.filter(f => f.endsWith('.json')).sort().at(-1)
  if (last) {
    const report = JSON.parse(await readFile(join(store,last),'utf8'))
    const matches = await fingerprint() === report.fingerprint
    console.log('この端末の直近検証', report.started, report.result, matches ? '検証対象は記録と一致' : '検証後に変更あり')
    for (const {script,ok} of report.steps) console.log('  ' + script + '  ' + (ok ? '成功' : '失敗'))
  } else console.log('この端末には検証記録がありません。npm run verify で作成できます。')
  const git = spawnSync('git',['status','--short','--branch'],{cwd:root,encoding:'utf8'})
  if (git.status === 0) console.log('\n現在のGit作業ツリー\n' + git.stdout.trimEnd())
}

function auditGuide() {
  const checkout = join(root,'.wrangler','hallmark')
  const revision = spawnSync('git',['-C',checkout,'rev-parse','HEAD'],{encoding:'utf8'})
  if (revision.stdout?.trim() !== hallmarkRevision) throw new Error('HANDOFF.md の手順で指定版のHallmarkを取得してください')
  const lint = join(checkout,'skills','hallmark','scripts','sloplint.mjs')
  const run = spawnSync(process.execPath,[lint,'guide/index.html','--genre','editorial','--render'],{cwd:root,encoding:'utf8'})
  const output = (run.stdout ?? '') + (run.stderr ?? '')
  process.stdout.write(output)
  if (run.status !== 0 || !/render tier: \d+ screenshots/.test(output)) {
    console.error('Hallmarkの検査または実ブラウザでの描画を確認できません')
    process.exitCode = 1
  }
}

if (process.argv[2] === 'resume') await resume()
else if (process.argv[2] === 'verify') await verify()
else if (process.argv[2] === 'audit') auditGuide()
else if (process.argv[2] === 'worklog') {
  if (process.argv.length > 3) {
    await recordWork('作業', process.argv.slice(3).join(' '))
    console.log('WORKLOG.md に追記しました。')
  } else await showRecentWork()
}
else { console.error('npm run resume、npm run verify、npm run worklog、npm run audit:guide のいずれかを使用してください'); process.exitCode = 2 }
