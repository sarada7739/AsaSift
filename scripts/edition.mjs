import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { getPlatformProxy } from 'wrangler'

async function main() {
  const [action, day, part, file, ...args] = process.argv.slice(2)
  if (!['status', 'preview', 'apply'].includes(action) || !/^\d{4}-\d{2}-\d{2}$/.test(day ?? '')) {
    throw Error('使い方: npm run edition -- status YYYY-MM-DD または preview/apply YYYY-MM-DD 投稿番号 訂正ファイル')
  }
  const url = new URL('https://edition.internal/ops/' + action)
  url.searchParams.set('day', day)
  const headers = new Headers()
  let body
  if (action !== 'status') {
    if (!file || !/^(?:paper|0|[1-9]\d*)$/.test(part)) throw Error('紙面はpaper、本文は0からの投稿番号を指定してください')
    url.searchParams.set('part', part)
    const png = part === 'paper', size = (await stat(file)).size
    if (!size || size > (png ? 1800000 : 8000)) throw Error('訂正ファイルのサイズが範囲外です')
    if (png) {
      if (args.shift() !== '--title' || !args[0]) throw Error('紙面には --title "代替テキスト用の見出し" が必要です')
      body = new FormData()
      body.set('title', args.shift()); body.set('png', new Blob([await readFile(file)], { type: 'image/png' }), 'correction.png')
    } else {
      body = (await readFile(file, 'utf8')).replace(/^\uFEFF/, '').replaceAll('\r\n', '\n').trim()
      headers.set('Content-Type', 'text/plain; charset=utf-8')
    }
    if (action === 'apply') {
      if (args.shift() !== '--confirm' || !/^[a-f0-9]{64}$/.test(args[0] ?? '')) throw Error('previewが返した値を --confirm で指定してください')
      headers.set('X-Preview', args.shift())
    }
    if (args.length) throw Error('引数を確認してください')
  } else if (part !== undefined) throw Error('statusは対象日だけを指定してください')
  const proxy = await getPlatformProxy({ configPath: fileURLToPath(new URL('./wrangler.editions.jsonc', import.meta.url)), persist: false, remoteBindings: true })
  try {
    const response = await proxy.env.EDITIONS.fetch(url.href, { method: action === 'status' ? 'GET' : 'POST', headers, body })
    const result = await response.json()
    if (!response.ok) throw Error(result.error ?? '操作を完了できませんでした HTTP ' + response.status)
    console.log(JSON.stringify(result, null, 2))
  } finally { await proxy.dispose() }
}
main().catch(error => {
  console.error('号の操作に失敗しました。', String(error.message).replace(/https?:\/\/\S+/g, '[URL省略]').slice(0, 180))
  process.exitCode = 1
})
