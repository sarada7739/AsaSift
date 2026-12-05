import { load } from 'cheerio/slim'
import type { Candidate, PageData, Site } from '../types'
import { allowed, clean } from '../utils/core'

export function restricted(html: string) {
  return /<title[^>]*>\s*(?:just a moment|access denied|verify you are human|attention required|captcha)|id=["']challenge-form|["']isAccessibleForFree["']\s*:\s*["']?false\b|(?:id|class)=["'](?:[^"'<>]*\s)?(?:paywall|subscription-wall|metered-paywall)(?:["'\s])|<meta\b[^>]*\b(?:noai|nosnippet)\b[^>]*>/i.test(html)
}

export function publication(raw: string): { published: string | null; dayOnly: boolean } {
  const value = clean(raw)
  // 時差付き時刻だけを確定時刻とする。媒体が暦日しか示さない場合は日付を保つ。
  if (/\d[T ]\d\d:\d\d.*(?:Z|[+-]\d\d:?\d\d|GMT|UTC)$/i.test(value)) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return { published: new Date(ms).toISOString(), dayOnly: false }
  }
  const date = value.match(/\b\d{4}-\d\d-\d\d\b/)?.[0]
    ?? value.match(/\b[A-Z][a-z]{2,8}\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}\b/i)?.[0]?.replace(/(\d)(st|nd|rd|th)/i, '$1')
  const ms = date ? Date.parse(date + ' 00:00:00 GMT') : NaN
  return { published: Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : null, dayOnly: true }
}
export function extractListing(html: string, site: Site, base = site.listing): Candidate[] {
  if (restricted(html) || !site.cards || !site.links) return []
  const $ = load(html)
  const found = new Map<string, Candidate>()
  const pattern = new RegExp(site.path)
  for (const el of $(site.cards).toArray()) {
    const card = $(el)
    const link = card.is('a[href]') ? card : card.find(site.links).first()
    const url = allowed(link.attr('href') || '', site.hosts, base)
    if (!url || !pattern.test(new URL(url).pathname) || url === base || found.has(url)) continue
    const title = clean(link.attr('aria-label') || link.attr('title') || link.text()).slice(0, 240)
    if (!title) continue
    const time = card.find('time').first()
    const stamp = time.attr('datetime') || time.text() || card.find(site.dates || '.date').first().text()
    found.set(url, { url, title, site: site.id, excerpt: clean(card.find('p').first().text()).slice(0, 360), ...publication(stamp) })
    if (found.size >= 16) break
  }
  return [...found.values()]
}
export function extractPage(html: string, site: Site, url: string): PageData {
  if (restricted(html)) return { body: '' }
  const $ = load(html)
  const declared = allowed($('link[rel~="canonical"]').first().attr('href') || url, site.hosts, url)
  const canonical = declared && new RegExp(site.path).test(new URL(declared).pathname) ? declared : undefined
  const metaDate = $('meta[property="article:published_time"], meta[itemprop="datePublished"], meta[name="datePublished"]').first().attr('content')
  let published = metaDate || $('time[datetime]').first().attr('datetime')
  let structuredBody = ''
  function readNode(value: unknown, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 6) return
    if (Array.isArray(value)) { for (const item of value.slice(0, 40)) readNode(item, depth + 1); return }
    const node = value as Record<string, unknown>
    if (String(node['@type']).match(/(?:NewsArticle|Article|BlogPosting)/)) {
      if (typeof node.datePublished === 'string') published = node.datePublished
      if (typeof node.articleBody === 'string') structuredBody = node.articleBody
    }
    readNode(node['@graph'], depth + 1)
  }
  for (const script of $('script[type="application/ld+json"]').toArray().slice(0, 8)) {
    try { readNode(JSON.parse($(script).text())) } catch { /* 壊れた構造化データはHTML本文で補う。 */ }
  }
  $('nav,aside,header,footer,form,script,style,[hidden],.related-posts,.newsletter').remove()
  let body = ''
  for (const selector of [site.body, '[itemprop="articleBody"]', 'article', 'main'].filter(Boolean) as string[]) {
    const paragraphs = $(selector).first().find('p').toArray().map(p => clean($(p).text())).filter(s => s.length >= 30)
    body = paragraphs.join('\n')
    if (body.length >= 140) break
  }
  if (body.length < 140) body = clean(structuredBody)
  return { body: body.length >= 140 ? body.slice(0, 6000) : '', published: published && publication(published).published || undefined, canonical }
}
