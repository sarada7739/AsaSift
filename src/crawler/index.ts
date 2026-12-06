import { extractListing, extractPage } from '../extractor'
import type { Candidate, Ledger, PageData, Site } from '../types'
import { AccessError, SiteAccess, TemporarySourceError, type Transport } from './http'
import type { RenderSession } from './browser'
import { sites } from '../config/sites'
import { allowed, hash } from '../utils/core'
import { CommunityFeeds, unavailable, type CommunitySettings } from './community'
import { foremListing, foremPage } from './forem'
import { rssHeadlines } from './rss'

export class Crawler {
  private feeds: CommunityFeeds
  constructor(private ledger: Ledger, private render: RenderSession, private http: Transport = fetch,
    private settings: CommunitySettings = {}, private sources: Site[] = sites) {
    this.feeds = new CommunityFeeds(http, settings, ledger)
  }
  private publisher(url: string) {
    return this.sources.find(s => (!s.provider || s.provider === 'forem') && !unavailable(s, this.settings)
      && allowed(url, s.hosts) && new RegExp(s.path).test(new URL(url).pathname))
  }
  async list(site: Site) {
    const reason = unavailable(site, this.settings)
    if (reason) throw new AccessError(reason)
    let items: Candidate[]
    switch (site.provider) {
      case 'headline-rss': return rssHeadlines(await new SiteAccess(site, this.ledger, this.http).rss(), site)
      case 'hackernews': items = await this.feeds.hackerNews(site); break
      case 'daily': items = await this.feeds.daily(site); break
      case 'reddit': items = await this.feeds.reddit(site); break
      default: return this.listHtml(site)
    }
    for (const item of items) {
      if (item.linkedUrl && !this.publisher(item.linkedUrl)) {
        // 原文リンクの掲載と本文の取得可否を分ける。認証情報や個人用媒体は公開しない。
        const hostname = new URL(item.linkedUrl).hostname
        if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(hostname) && !/\.(?:local|localhost|internal|test|invalid)$/i.test(hostname) &&
          !this.sources.some(s => unavailable(s,this.settings) && s.hosts.some(h => hostname === h || hostname.endsWith('.'+h)))) item.originalUrl = item.linkedUrl
        item.linkedKey = await hash('url:' + item.linkedUrl)
        delete item.linkedUrl
      }
      item.metadataOnly = !item.linkedUrl && !item.nativeId
    }
    return items
  }
  private async listHtml(site: Site) {
    const access = new SiteAccess(site, this.ledger, this.http)
    let page
    try { page = await access.get(site.listing) } catch (error) {
      if (site.provider === 'forem' && error instanceof TemporarySourceError) return foremListing(site, access)
      throw error
    }
    let items = extractListing(page.text, site, page.url)
    if (!items.length && site.provider === 'forem') return foremListing(site, access)
    if (!items.length) items = extractListing(await this.render.render(page, access), site, page.url)
    if (!items.length) throw new Error('一覧から候補を抽出できません')
    return items
  }
  async page(site: Site, item: Candidate): Promise<PageData> {
    const reason = unavailable(site, this.settings)
    if (reason) throw new AccessError(reason)
    if (item.site !== site.id || !allowed(item.url, site.hosts) || !new RegExp(site.path).test(new URL(item.url).pathname)) {
      throw new AccessError('記事が対象媒体の範囲外')
    }
    if (site.provider === 'headline-rss') return { body: '' }
    if (!site.provider || site.provider === 'forem') return this.htmlPage(site,item)
    const publisher = item.linkedUrl && this.publisher(item.linkedUrl)
    if (publisher && item.linkedUrl) {
      const article = await this.htmlPage(publisher, { ...item, site: publisher.id, url: item.linkedUrl })
      // 原典の記事の公開日時でコミュニティへの投稿日時を上書きしない。
      return { body: article.body, canonical: article.canonical }
    }
    if (item.nativeId && site.provider === 'daily') return { body: await this.feeds.dailyText(item.nativeId) }
    if (item.nativeId && site.provider === 'hackernews' && new URL(item.url).searchParams.get('id') === item.nativeId) {
      return { body: await this.feeds.hnText(item.nativeId) }
    }
    return { body: '' }
  }
  private async htmlPage(site: Site, item: Candidate): Promise<PageData> {
    const access = new SiteAccess(site, this.ledger, this.http)
    let page
    try { page = await access.get(item.url) } catch (error) {
      if (site.provider === 'forem' && error instanceof TemporarySourceError) return foremPage(site, item, access)
      throw error
    }
    const path = new URL(page.url).pathname
    if (!new RegExp(site.path).test(path) || /\/(?:login|signin|subscribe|paywall)(?:\/|$)/i.test(path)) return { body: '' }
    const data = extractPage(page.text, site, page.url)
    if (data.body) return data
    if (site.provider === 'forem') return foremPage(site, item, access)
    const rendered = await this.render.render(page, access)
    return rendered ? extractPage(rendered, site, page.url) : data
  }
}
