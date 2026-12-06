export interface Site {
  id: string
  name: string
  enabled: boolean
  hosts: string[]
  listing: string
  path: string
  cards?: string
  links?: string
  provider?: 'hackernews' | 'reddit' | 'daily' | 'forem' | 'headline-rss'
  personalOnly?: boolean
  subreddit?: string
  dates?: string
  body?: string
  terms: string
  policy?: string
}

export interface Candidate {
  site: string
  title: string
  url: string
  excerpt: string
  published: string | null
  // 一覧の暦日だけが判明した場合は、本文取得時に厳密な時刻を再判定する。
  dayOnly: boolean
  // 集約媒体では投稿ページと原典を区別する。リンク先の取得には別途、媒体の許可リストを適用する。
  linkedUrl?: string
  // 公式フィードから受け取った読者向けのリンク。クロールには使わない。
  originalUrl?: string
  linkedKey?: string
  dateKind?: 'submitted'
  nativeId?: string
  metadataOnly?: boolean
}
export interface PageData {
  body: string
  canonical?: string
  published?: string
}
export interface Analysis {
  titleJa: string
  summary: string
  score: number
  category: string
  points: string[]
  impact: string
  outlook: string
  event: string
}
export interface Story {
  source: Candidate
  sources: Candidate[]
  analysis?: Analysis
  score: number
  full: boolean
  keys: string[]
  research?: { text: string; urls: string[] }
}
export interface Ledger {
  get<T>(key: string): Promise<T | undefined>
  put(entries: Record<string, unknown>): Promise<void>
}
export interface History {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>
}
export type Bindings = {
  AI: { run(model: string, input: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<unknown> }
  BROWSER: Fetcher
  NEWS_KV: KVNamespace
  COORDINATOR: DurableObjectNamespace
  SUBSCRIPTIONS?: DurableObjectNamespace
  DISCORD_APPLICATION_ID?: string
  DISCORD_CLIENT_SECRET?: string
  WEBHOOK_ENCRYPTION_KEY?: string
  WEBHOOK_URL_REGISTRATION?: string
  REGISTRATION_LIMIT?: RateLimit
  DISCORD_WEBHOOK_URL?: string
  SUBSCRIPTION_AUDIT_CHANNEL_ID?: string
  OPENAI_API_KEY?: string
  COMMUNITY_AUDIENCE?: string
  DAILY_DEV_TOKEN?: string
  REDDIT_APPROVED?: string
  REDDIT_CLIENT_ID?: string
  REDDIT_CLIENT_SECRET?: string
  REDDIT_USER_AGENT?: string
}
