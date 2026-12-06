import type { Analysis, Site } from '../types'
import type { Services } from './index'
import { extractListing, extractPage } from '../extractor'

const site: Site = { id: 'demo', name: 'デモ媒体', hosts: ['example.invalid'], enabled: true,
  listing: 'https://example.invalid/news/', cards: 'article', links: 'h2 a', path: '^/news/.+', terms: '' }
export function localServices(base: Services, time: number): Services {
  const date = new Date(time - 3600000).toISOString()
  const summary: Analysis = { titleJa: '架空の開発ツールがテストを並列化', summary: 'ローカル検証用の架空ニュースです。',
    score: 84, category: '開発ツール', points: ['独立したテストを並行実行します。'], impact: '開発時の待ち時間を短縮できる可能性があります。',
    outlook: '実運用での計測が次の課題です。', event: 'example runner parallel test release' }
  return { ...base, sites: [site], preparePaper: undefined,
    list: async () => extractListing('<article><h2><a href="/news/test-runner">Example test runner</a></h2><time datetime="' + date + '"></time></article>', site),
    page: async (_, c) => extractPage('<article><p>' + 'A fictional developer tool can run independent tests at the same time. '.repeat(3) + '</p></article>', site, c.url),
    rank: async batch => batch.map((_, id) => ({ id, score: 84 })), analyze: async () => summary,
    research: async () => undefined,
    trend: async () => undefined,
    send: async text => { console.log('ローカル配信プレビュー\n' + text); return '1' },
  }
}
