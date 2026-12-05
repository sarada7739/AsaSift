import robotsParser from 'robots-parser'
import type { Ledger, Site } from '../types'
import { allowed, limitedText, sleep } from '../utils/core'
import { restricted } from '../extractor'

export const agent = 'AsaSiftBot/1.0'
export class AccessError extends Error {}
export class TemporarySourceError extends Error {}
export type Transport = (input: string, init?: RequestInit) => Promise<Response>
type Rules = ReturnType<typeof robotsParser>
export class SiteAccess {
  private rules = new Map<string, Rules>()
  private count = 0
  constructor(readonly site: Site, private ledger: Ledger, private http: Transport = fetch) {}

  private async request(url: string) {
    if (++this.count > 32) throw new AccessError('取得回数上限')
    // Workersの組み込みfetchには、SiteAccessをレシーバーとして渡せない。
    const http = this.http
    return http(url, { method: 'GET', headers: { 'User-Agent': agent, Accept: '*/*' }, redirect: 'manual', signal: AbortSignal.timeout(12000) })
  }
  private async policy(origin: string) {
    let rule = this.rules.get(origin)
    if (rule) return rule
    const robotsUrl = origin + '/robots.txt'
    const cacheKey = 'robots:' + origin
    let cached = await this.ledger.get<{ text: string; at: number }>(cacheKey)
    if (!cached || Date.now() - cached.at >= 3600000) {
      const response = await this.request(robotsUrl)
      if (!(response.ok || [404, 410].includes(response.status))) {
        await response.body?.cancel()
        throw new AccessError('robots.txtを確認できません')
      }
      const text = response.ok ? await limitedText(response, 512000) : ''
      if (!response.ok) await response.body?.cancel()
      if (/<html[\s>]|<!doctype\s+html/i.test(text)) throw new AccessError('robots.txt応答が不正')
      cached = { text, at: Date.now() }
      await this.ledger.put({ [cacheKey]: cached, ['access:' + origin]: cached.at })
    }
    if (/^\s*content-signal:.*\bai-input\s*=\s*no/im.test(cached.text)) throw new AccessError('AI入力の利用制限')
    rule = robotsParser(robotsUrl, cached.text)
    this.rules.set(origin, rule)
    return rule
  }
  async get(raw: string, script = false) {
    return this.read(raw, script ? 'script' : 'html')
  }
  async json(raw: string): Promise<unknown> {
    return JSON.parse((await this.read(raw, 'json')).text)
  }
  async rss() {
    return (await this.read(this.site.listing, 'rss')).text
  }
  private async read(raw: string, kind: 'html' | 'script' | 'json' | 'rss') {
    if (this.site.policy || !this.site.enabled) throw new AccessError('収集対象外')
    let target = allowed(raw, this.site.hosts)
    for (let hop = 0; target && hop <= 3; hop++) {
      if (kind === 'html' && /\/(?:login|signin|sign-in|sign_in|enter|auth|subscribe|paywall|captcha)(?:\/|$)/i.test(new URL(target).pathname)) {
        throw new AccessError('ログインまたは利用制限ページ')
      }
      const origin = new URL(target).origin
      const rule = await this.policy(origin)
      if (rule.isAllowed(target, 'AsaSiftBot') === false) throw new AccessError('robots.txtにより停止')
      const delay = Math.max(0.25, rule.getCrawlDelay('AsaSiftBot') || 0) * 1000
      if (delay > 15000) throw new AccessError('巡回間隔が実行枠を超過')
      const key = 'access:' + origin
      const wait = (await this.ledger.get<number>(key) || 0) + delay - Date.now()
      if (wait > 0) await sleep(wait)
      await this.ledger.put({ [key]: Date.now() })
      let response: Response
      try { response = await this.request(target) } catch (error) {
        if (error instanceof AccessError) throw error
        throw new TemporarySourceError('許可済みページの通信失敗')
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        await response.body?.cancel()
        if (kind === 'rss') throw new AccessError('公式RSSの転送先は取得対象外')
        target = location ? allowed(location, this.site.hosts, target) : null
        continue
      }
      const mime = response.headers.get('content-type') || ''
      const permittedMime = { script: /javascript|ecmascript/i, html: /text\/html|application\/xhtml/i, json: /application\/json/i, rss: /^(?:application\/(?:rss\+xml|xml)|text\/xml)(?:\s*;|$)/i }[kind]
      if (response.status >= 500 && !response.headers.has('cf-mitigated') && !response.headers.has('retry-after')
        && !/noai|nosnippet/i.test(response.headers.get('x-robots-tag') || '')) {
        if (/html/i.test(mime)) {
          if (restricted(await limitedText(response, 128000))) throw new AccessError('記事の利用制限')
        } else await response.body?.cancel()
        throw new TemporarySourceError('許可済みページの一時障害')
      }
      if (!response.ok || response.headers.has('cf-mitigated') || /noai|nosnippet/i.test(response.headers.get('x-robots-tag') || '') || !permittedMime.test(mime)) {
        await response.body?.cancel()
        throw new AccessError('アクセス制限または取得不能 HTTP ' + response.status)
      }
      const text = await limitedText(response, kind === 'html' || kind === 'rss' ? 2400000 : 256000)
      if (kind === 'html' && restricted(text)) throw new AccessError('記事の利用制限')
      return { text, url: target }
    }
    throw new AccessError('許可されていない転送先')
  }
}
