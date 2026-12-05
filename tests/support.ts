import { vi } from 'vitest'
import { config } from '../src/config'
import type { Analysis, Candidate, History, Ledger, Site } from '../src/types'
import { Analyst } from '../src/ai'
import { Budget } from '../src/storage/budget'
import { Delivered } from '../src/storage/history'
import { newJob, step, type Job, type Services } from '../src/pipeline'
import { research } from '../src/research'
import { postDiscord } from '../src/discord'
import { extractListing, extractPage } from '../src/extractor'
import type { Transport } from '../src/crawler/http'

export const now = Date.parse('2026-12-01T22:00:00Z')
export const aSite: Site = { id: 'aa', name: '媒体A', enabled: true, hosts: ['a.example'], listing: 'https://a.example/', path: '^/news/', cards: 'article', links: 'h2 a', terms: '' }
export const another: Site = { ...aSite, id: 'bb', name: '媒体B', hosts: ['b.example'], listing: 'https://b.example/' }
export const item: Candidate = { title: 'Example releases Compiler 2.0', site: 'aa', url: 'https://a.example/news/compiler', excerpt: 'Improves builds.', published: '2026-12-01T12:00:00.000Z', dayOnly: false }
export const summary: Analysis = { titleJa: 'コンパイラ2.0が公開', summary: 'ビルド時間を改善したと発表した。', points: ['並列ビルドに対応した。'], score: 95, category: '開発ツール', impact: '待ち時間を短縮できる可能性がある。', outlook: '採用が広がる可能性がある。', event: 'example compiler release 2.0' }
export const body = 'A developer tool release adds parallel builds to its new compiler and lists the supported language versions. '.repeat(3)

export class Memory implements Ledger {
  private data = new Map<string, unknown>()
  async get<T>(key: string) { return structuredClone(this.data.get(key)) as T | undefined }
  async put(entries: Record<string, unknown>) { for (const [k,v] of Object.entries(entries)) this.data.set(k, structuredClone(v)) }
}
export function fixture(vars: Record<string, string> = {}, openai?: Transport) {
  const cfg = config({ LOG_LEVEL: 'silent', ...vars }), ledger = new Memory(), values = new Map<string,string>()
  const kv: History = { get: async k => values.get(k) ?? null, put: async (k,v) => { values.set(k,v) } }
  const budget = new Budget(ledger, () => now), history = new Delivered(ledger, kv, cfg.ttl, () => now)
  const sent: string[] = []
  const mockAI = { run: vi.fn(async (_model: string, req: Record<string, unknown>) => {
    const data = JSON.parse(String(req.input))
    const result = Array.isArray(data) ? { items: data.map((_,id) => ({ id, score: 95 })) } : { ...summary, evidence: [typeof data.title === 'string' ? data.title : Object.keys(data.title)[0]] }
    return { output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(result) }] }] }
  }) }
  const fakeOpenAI: Transport = openai ?? vi.fn(async () => { throw new Error('予期しないOpenAI呼び出し') })
  const analyst = new Analyst(mockAI, cfg, budget, vars.OPENAI_API_KEY, fakeOpenAI)
  const webhook: Transport = vi.fn(async (_, init) => {
    const payload = JSON.parse(String(init?.body))
    if (payload.allowed_mentions.parse.length !== 0) throw new Error('意図しないメンション')
    sent.push(payload.content)
    return Response.json({ id: String(sent.length) })
  })
  const s: Services = { cfg, sites: [aSite, another], ledger, budget, history, now: () => now,
    list: async site => extractListing('<article><h2><a href="/news/compiler">' + item.title + '</a></h2><time datetime="' + item.published + '"></time><p>New parallel builds.</p></article>', site),
    page: async (site,c) => extractPage('<article><p>' + body + '</p></article>', site, c.url),
    rank: batch => analyst.rank(batch), analyze: (c,p) => analyst.summarize(c,p),
    research: story => research(story, cfg, vars.OPENAI_API_KEY, budget, fakeOpenAI),
    trend: stories => analyst.trend(stories),
    send: content => postDiscord('https://discord.com/api/webhooks/1/demo', content, webhook),
  }
  return { s, ledger, kv, values, sent, mockAI, analyst, budget, fakeOpenAI }
}
export async function run(s: Services, time = now) {
  let job = await s.ledger.get<Job>('job') || await newJob(s, time)
  await s.ledger.put({ job })
  for (let i = 0; i < 160; i++) {
    if (await step(s,job)) return
    job = (await s.ledger.get<Job>('job'))!
  }
  throw new Error('テストの段階数上限')
}
