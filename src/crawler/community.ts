import { load } from 'cheerio/slim'
import { z } from 'zod'
import type { Bindings, Candidate, Ledger, Site } from '../types'
import { allowed, clean, jstDay, limitedText, normalize } from '../utils/core'
import { publication } from '../extractor'
import { AccessError, agent, type Transport } from './http'

export type CommunitySettings = Pick<Bindings, 'COMMUNITY_AUDIENCE' | 'DAILY_DEV_TOKEN' | 'REDDIT_APPROVED' | 'REDDIT_CLIENT_ID' | 'REDDIT_CLIENT_SECRET' | 'REDDIT_USER_AGENT'>

export function unavailable(site: Site, env: CommunitySettings) {
  if (!site.enabled || site.policy) return site.policy || '無効な媒体'
  if (site.personalOnly && env.COMMUNITY_AUDIENCE !== 'personal') return '個人用配信だけで取得する媒体'
  if (site.provider === 'daily' && !env.DAILY_DEV_TOKEN?.trim()) return 'daily.devのトークン未設定'
  if (site.provider === 'reddit') {
    if (env.REDDIT_APPROVED !== 'true') return 'Redditの利用承認が未設定'
    const missing = (['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'REDDIT_USER_AGENT'] as const).filter(key => !env[key]?.trim())
    if (missing.length) return 'Redditの認証設定が不足 ' + missing.join('、')
  }
}

export function plain(html: string) {
  if (!html) return ''
  const doc = load(html)
  doc('script,style,nav,form,aside,[hidden]').remove()
  doc('p,br,li,div').append(' ')
  return clean(doc.root().text())
}

const apiOrigins = new Set(['https://hacker-news.firebaseio.com', 'https://api.daily.dev', 'https://oauth.reddit.com', 'https://www.reddit.com'])
class OfficialApiError extends AccessError {
  constructor(readonly status: number) { super('公式APIの取得不能 HTTP ' + status) }
}
async function api(http: Transport, url: string, init: RequestInit = {}): Promise<unknown> {
  if (!apiOrigins.has(new URL(url).origin)) throw new AccessError('APIの接続先が対象外')
  const headers = new Headers(init.headers)
  if (!headers.has('User-Agent')) headers.set('User-Agent', agent)
  headers.set('Accept', 'application/json')
  const response = await http(url, { ...init, headers, redirect: 'error', signal: AbortSignal.timeout(10000) })
  if (!response.ok || !/\bapplication\/json\b/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel()
    throw new OfficialApiError(response.status)
  }
  return JSON.parse(await limitedText(response, 512000))
}
function dateUtc(seconds: number) {
  const time = new Date(seconds * 1000)
  return Number.isFinite(time.valueOf()) ? time.toISOString() : null
}
function candidate(site: Site, rawUrl: string, title: string, published: string | null): Candidate | undefined {
  const url = allowed(rawUrl, site.hosts)
  const text = clean(title).slice(0,240)
  if (url && new RegExp(site.path).test(new URL(url).pathname) && text && published) {
    return { site: site.id, url, title: text, published, dayOnly: false, excerpt: '' }
  }
}
const hnBase = 'https://hacker-news.firebaseio.com/v0'
const hnStory = z.object({
  id: z.number().int().positive(), type: z.literal('story'), title: z.string(), time: z.number().int().positive(),
  text: z.string().optional(), url: z.string().optional(), dead: z.boolean().optional(), deleted: z.boolean().optional(),
})
async function hnItem(http: Transport, id: number) {
  const story = hnStory.safeParse(await api(http, hnBase + '/item/' + id + '.json'))
  if (story.success && story.data.id === id && !story.data.dead && !story.data.deleted) return story.data
}
const feed = z.object({ data: z.array(z.unknown()) })
const dailyPost = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), title: z.string(), commentsPermalink: z.string(),
  url: z.string().nullish(), type: z.string(), summary: z.string().nullish(),
  publishedAt: z.string().nullish(), createdAt: z.string(),
})
const redditListing = z.object({ kind: z.literal('Listing'), data: z.object({ children: z.array(z.unknown()) }) })
const redditLink = z.object({ kind: z.literal('t3'), data: z.object({
  title: z.string(), permalink: z.string(), subreddit: z.string(), created_utc: z.number(),
  is_self: z.literal(false), over_18: z.literal(false), stickied: z.boolean().optional(),
  removed_by_category: z.string().nullish(), url: z.string(),
}) })

export class CommunityFeeds {
  constructor(private http: Transport, private env: CommunitySettings, private ledger: Ledger) {}

  async hackerNews(site: Site) {
    const data = await api(this.http, hnBase + '/topstories.json')
    const ids = [...new Set(z.array(z.number().int().positive()).parse(data))].slice(0,12)
    const items: Candidate[] = []
    // 1一覧＋最大12投稿、同時2接続。投稿URLをAPIの接続先に使わない。
    for (let i=0; i<ids.length; i+=2) {
      const pair = await Promise.all(ids.slice(i,i+2).map(id => hnItem(this.http,id)))
      for (const story of pair) {
        if (!story) continue
        const c = candidate(site, 'https://news.ycombinator.com/item?id=' + story.id, story.title, dateUtc(story.time))
        if (!c) continue
        c.dateKind = 'submitted'
        if (story.url) c.linkedUrl = normalize(story.url) ?? undefined
        if (!story.url && story.text) {
          c.nativeId = String(story.id)
          c.excerpt = plain(story.text).slice(0,360)
        }
        items.push(c)
      }
    }
    return items
  }
  async hnText(id: string) {
    if (!/^[1-9]\d{0,14}$/.test(id)) return ''
    const story = await hnItem(this.http, Number(id))
    return story && !story.url ? plain(story.text || '').slice(0,6000) : ''
  }

  private async dailyRequest(path: string) {
    const day = jstDay(Date.now())
    const previous = await this.ledger.get<{day:string; calls:number}>('dailyDevQuota')
    const calls = previous?.day === day ? previous.calls : 0
    if (calls >= 4) throw new AccessError('daily.devの日次API上限')
    await this.ledger.put({dailyDevQuota:{day,calls:calls+1}})
    try {
      return await api(this.http, 'https://api.daily.dev/public/v1/' + path, {headers:{Authorization:'Bearer ' + this.env.DAILY_DEV_TOKEN}})
    } catch (error) {
      if (error instanceof OfficialApiError && [401,403,429].includes(error.status)) {
        await this.ledger.put({dailyDevQuota:{day,calls:4}})
      }
      throw error
    }
  }
  async daily(site: Site) {
    const { data } = feed.parse(await this.dailyRequest('feeds/popular?limit=16'))
    const items: Candidate[] = []
    for (const row of data.slice(0,16)) {
      const result = dailyPost.safeParse(row)
      if (!result.success) continue
      const post = result.data
      const published = publication(post.publishedAt || post.createdAt)
      const c = candidate(site, post.commentsPermalink, post.title, published.published)
      if (!c) continue
      c.dayOnly = published.dayOnly
      if (!post.publishedAt) c.dateKind = 'submitted'
      c.excerpt = clean(post.summary || '').slice(0,360)
      if (post.url) c.linkedUrl = normalize(post.url) ?? undefined
      if (post.type === 'freeform' || post.type === 'collection') c.nativeId = post.id
      items.push(c)
    }
    if (data.length && !items.length) throw new AccessError('daily.devの一覧に有効な記事がありません')
    return items
  }
  async dailyText(id: string) {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return ''
    const result = z.object({data:z.object({ id:z.string(), content:z.string().nullish() })}).parse(await this.dailyRequest('posts/' + id))
    return result.data.id === id ? plain(result.data.content || '').slice(0,6000) : ''
  }

  async reddit(site: Site) {
    const sub = site.subreddit
    if (!sub || !/^[a-z0-9_]{2,21}$/i.test(sub)) throw new AccessError('subredditの設定が不正')
    const headers = new Headers({ 'User-Agent': this.env.REDDIT_USER_AGENT! })
    headers.set('Authorization', 'Basic ' + btoa(this.env.REDDIT_CLIENT_ID + ':' + this.env.REDDIT_CLIENT_SECRET))
    headers.set('Content-Type','application/x-www-form-urlencoded')
    const auth = await api(this.http,'https://www.reddit.com/api/v1/access_token',{ method:'POST',headers,body:'grant_type=client_credentials' })
    const token = z.object({access_token:z.string().min(1), token_type:z.string().regex(/^bearer$/i)}).parse(auth).access_token
    const data = await api(this.http,'https://oauth.reddit.com/r/' + sub + '/new?limit=16&raw_json=1',{
      headers:{ 'User-Agent':this.env.REDDIT_USER_AGENT!, Authorization:'Bearer '+token },
    })
    const items: Candidate[] = []
    for (const row of redditListing.parse(data).data.children.slice(0,16)) {
      const result = redditLink.safeParse(row)
      if (!result.success) continue
      const post = result.data.data
      if (post.stickied || post.removed_by_category || post.subreddit.toLowerCase() !== sub.toLowerCase()
        || !post.permalink.toLowerCase().startsWith('/r/' + sub.toLowerCase() + '/comments/')) continue
      const c = candidate(site,'https://www.reddit.com' + post.permalink,post.title,dateUtc(post.created_utc))
      if (c) {
        c.dateKind = 'submitted'
        c.linkedUrl = normalize(post.url) ?? undefined
        items.push(c)
      }
    }
    return items
  }
}
