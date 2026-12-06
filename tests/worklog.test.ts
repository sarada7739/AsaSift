import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'

let project: string

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), 'asasift-worklog-'))
  for (const dir of ['scripts', 'guide', 'src', 'tests']) await mkdir(join(project, dir))
  await mkdir(join(project,'.github','workflows'), {recursive:true})
  await copyFile(new URL('../scripts/harness.mjs', import.meta.url), join(project, 'scripts/harness.mjs'))
  await writeFile(join(project, 'HANDOFF.md'), '# 引き継ぎ\n次は画面を確認する。\n')
})
afterEach(async () => { await rm(project, { recursive: true, force: true }) })

function run(args: string[], env = process.env) {
  return spawnSync(process.execPath, [join(project, 'scripts/harness.mjs'), ...args], {
    cwd: project, env, encoding: 'utf8',
  })
}

it('以前の記録を残し、別プロセスで直近5件と再開地点を読み出せる', async () => {
  const previous = Array.from({ length: 5 }, (_, i) => '- 前回の作業' + i + '\n').join('')
  const log = join(project, 'WORKLOG.md')
  await writeFile(log, previous)
  expect(run(['worklog', '本文を修正。\n次は画面検証。']).status).toBe(0)
  const saved = await readFile(log, 'utf8')
  expect(saved.startsWith(previous)).toBe(true)
  expect(saved).toContain('JST 【作業】本文を修正。 次は画面検証。')
  const resumed = run(['resume'])
  expect(resumed.status).toBe(0)
  expect(resumed.stdout).toContain('次は画面を確認する。')
  expect(resumed.stdout).toContain('本文を修正。 次は画面検証。')
  expect(resumed.stdout).toContain('前回の作業1')
  expect(resumed.stdout).not.toContain('前回の作業0')
  expect(await readFile(log, 'utf8')).toBe(saved)
})

it('一括検証の失敗工程と、再試行で成功したことを順に記録する', async () => {
  for (const file of ['package.json', 'package-lock.json', 'tsconfig.json', 'eslint.config.js',
    'vitest.config.ts', 'wrangler.jsonc', 'wrangler.local.jsonc', 'wrangler.monitor.jsonc']) await writeFile(join(project, file), '{}')
  const npm = join(project, 'mock-npm.cjs')
  await writeFile(npm, 'process.exit(process.argv[3] === process.env.FAIL_STEP ? 1 : 0)')
  // Windowsで大文字のNPM_EXECPATHがモックより優先されるのを防ぐ。
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_execpath'))
  const env = { ...inherited, npm_execpath: npm }
  const failed = run(['verify'], { ...env, FAIL_STEP: 'lint' })
  expect(failed.status, failed.stderr + failed.stdout).toBe(1)
  const passed = run(['verify'], { ...env, FAIL_STEP: '' })
  expect(passed.status, passed.stderr + passed.stdout).toBe(0)
  const lines = (await readFile(join(project, 'WORKLOG.md'), 'utf8')).trim().split('\n')
  expect(lines).toHaveLength(2)
  expect(lines[0]).toContain('【検証】失敗。npm run lint で停止')
  expect(lines[1]).toContain('【検証】成功。')
})
