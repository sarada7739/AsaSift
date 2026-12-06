import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const guide = new URL('../guide/', import.meta.url)
const files = new Map([
  ['index.html', 'text/html; charset=utf-8'], ['style.css', 'text/css'],
  ['tokens.css', 'text/css'], ['base.css', 'text/css'],
  ['art/editor-avatar.png', 'image/png'],
  ['fonts/bricolage-grotesque.woff2', 'font/woff2'], ['fonts/OFL.txt', 'text/plain'],
  ['fonts/stix-two-text.woff2', 'font/woff2'], ['fonts/STIX-OFL.txt', 'text/plain'],
  ...['wall-street', 'news-desk', 'gaslight', 'exchange', 'paper', 'ink'].map(name => ['art/' + name + '.webp', 'image/webp']),
  ['HALLMARK-LICENSE.txt', 'text/plain'],
])

export async function serveGuide(port) {
  const server = createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0]
    const file = path === '/' ? 'index.html' : path.slice(1)
    const type = files.get(file)
    if (!type || !['GET','HEAD'].includes(req.method)) {
      res.writeHead(type ? 405 : 404).end()
      return
    }
    try {
      const data = await readFile(new URL(file, guide))
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      res.end(req.method === 'HEAD' ? undefined : data)
    } catch { res.writeHead(500).end('ファイルを読み込めません') }
  })
  await new Promise((ready, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', ready)
  })
  return server
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.ASASIFT_GUIDE_PORT || 4173)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ポートは1から65535の整数で指定してください')
  await serveGuide(port)
  console.log('AsaSift 利用ガイド  http://127.0.0.1:' + port + '/  終了は Ctrl+C')
}
