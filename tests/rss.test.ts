import { expect, it, vi } from 'vitest'
import { sites } from '../src/config/sites'
import { Crawler } from '../src/crawler'
import type { RenderSession } from '../src/crawler/browser'
import type { Transport } from '../src/crawler/http'
import { rssHeadlines } from '../src/crawler/rss'
import { formatStory } from '../src/discord'
import { fixture, item, Memory, now, run, summary } from './support'

const site = sites.find(source => source.id === 'techcrunch')!
const robots = 'https://techcrunch.com/robots.txt'
const url = 'https://techcrunch.com/2026/12/01/example/'
const stamp = 'Tue, 01 Dec 2026 19:00:00 +0000'
const entry = (link = url, title = 'Build [2.0] &amp; tools', date = stamp) =>
  '<item><title>' + title + '</title><link>' + link + '</link><pubDate>' + date + '</pubDate><description>本文は取り込みません</description></item>'
const rss = (items: string) => '<rss version="2.0"><channel><title>TechCrunch</title>' + items + '</channel></rss>'

it('公式RSSの原題と元のリンクを保持し、掲載範囲・時刻・重複・16件の上限を適用する', () => {
  const entries = entry(url + '?utm_source=feed') + entry() + entry('https://example.com/2026/12/01/news/') +
    entry('https://techcrunch.com/latest/') + entry(url + 'bad/', 'No time', '') +
    Array.from({ length: 20 }, (_, i) => entry(url.replace('example/', 'post-' + i + '/'))).join('')
  const items = rssHeadlines(rss(entries), site)
  expect(items).toHaveLength(16)
  expect(items[0]).toEqual({ site: site.id, title: 'Build [2.0] & tools', url: url + '?utm_source=feed',
    published: '2026-12-01T19:00:00.000Z', metadataOnly: true, dayOnly: false, excerpt: '' })
  expect(items[1].url).toBe(url.replace('example/', 'post-0/'))
  expect(rssHeadlines(rss(''), site)).toEqual([])
  expect(() => rssHeadlines('<html></html>', site)).toThrow('形式')
  expect(() => rssHeadlines(rss(entry('https://foreign.example/')), site)).toThrow('有効な見出し')
})

it.each(['robots', '429', '転送', 'HTML'])('公式RSSを取得できない場合（%s）は記事やブラウザに接続しない', async reason => {
  const render = { render: vi.fn() }
  const http = vi.fn<Transport>(async target => {
    if (target === robots) return new Response('User-agent: *\nDisallow: ' + (reason === 'robots' ? '/feed/' : '/private/'))
    if (reason === '転送') return new Response(null, { status: 302, headers: { location: url } })
    if (reason === '429') return new Response(null, { status: 429 })
    return new Response('<html></html>', { headers: { 'content-type': 'text/html' } })
  })
  const crawler = new Crawler(new Memory(), render as unknown as RenderSession, http)
  await expect(crawler.list(site)).rejects.toThrow()
  expect(http.mock.calls.map(([target]) => target)).toEqual(reason === 'robots' ? [robots] : [robots, site.listing])
  expect(render.render).not.toHaveBeenCalled()
})

it('RSSから模擬配信まで原題と帰属を保持し、本文取得・AI呼び出し・再送が発生しない', async () => {
  const f = fixture({ OPENAI_SUMMARY_MODEL:'gpt-6.2-sol', ENABLE_DEEP_RESEARCH: 'true', OPENAI_MODEL: 'example', OPENAI_API_KEY: 'dummy' })
  const http = vi.fn<Transport>(async target => target === robots ? new Response('User-agent: *\nAllow: /feed/\nDisallow: /') :
    new Response(rss(entry()), { headers: { 'content-type': 'application/rss+xml; charset=UTF-8' } }))
  const crawler = new Crawler(f.ledger, { render: vi.fn() } as unknown as RenderSession, http)
  f.s.sites = [site]
  f.s.list = source => crawler.list(source)
  f.s.page = vi.fn((source, candidate) => crawler.page(source, candidate))
  await run(f.s)
  expect(f.s.page).not.toHaveBeenCalled()
  expect(await crawler.page(site, { ...item, site: site.id, url })).toEqual({ body: '' })
  expect(http.mock.calls.map(([target]) => target)).toEqual([robots, site.listing])
  expect(f.sent[0]).toContain('一覧取得成功 1媒体')
  expect(f.sent[0]).toContain('TechCrunch ｜ 2026-12-01 19:00:00 UTC\n[Build \\[2.0\\] & tools](<' + url + '>)')
  expect(f.sent[0]).not.toContain('本文は取り込みません')
  await run(f.s, now + 1000)
  expect(f.sent).toHaveLength(2)
  expect(f.mockAI.run).not.toHaveBeenCalled()
  expect(f.fakeOpenAI).not.toHaveBeenCalled()
})

it('同じニュースを他媒体の要約とまとめてもRSSの原題と出典を表示する', () => {
  const [headline] = rssHeadlines(rss(entry()), site)
  const text = formatStory({ source: item, sources: [item, headline], analysis: summary, score: 95, full: true, keys: [] }, [site])
  expect(text).toContain(summary.titleJa)
  expect(text).toContain('TechCrunch ｜ 2026-12-01 19:00:00 UTC\n[Build \\[2.0\\] & tools](<' + url + '>)')
})
