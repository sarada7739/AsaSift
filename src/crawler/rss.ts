import { load } from 'cheerio/slim'
import type { Candidate, Site } from '../types'
import { allowed } from '../utils/core'
import { AccessError } from './http'

export function rssHeadlines(xml: string, site: Site): Candidate[] {
  const $ = load(xml, { xml: true })
  const channel = $.root().children('rss').children('channel')
  if (channel.length !== 1 || !channel.children('title').text().trim()) throw new AccessError('公式RSSの形式が不正')
  const entries = channel.children('item')
  const found = new Map<string, Candidate>()
  const path = new RegExp(site.path)
  for (const element of entries.toArray()) {
    // 本文や概要は取り込まず、媒体が配布した原題とリンクをそのまま保持する。
    const entry = $(element)
    const title = entry.children('title').first().text().trim()
    const url = entry.children('link').first().text().trim()
    const key = allowed(url, site.hosts)
    const date = entry.children('pubDate').first().text().trim()
    const time = Date.parse(date)
    if (!key || !path.test(new URL(key).pathname) || /[\s<>\\]/u.test(url) || found.has(key)) continue
    if (!title || title.length > 240 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(title)) continue
    if (!Number.isFinite(time) || !/(?:GMT|UTC|[+-]\d{4})$/i.test(date)) continue
    found.set(key, { site: site.id, title, url, published: new Date(time).toISOString(), dayOnly: false, excerpt: '', metadataOnly: true })
    if (found.size >= 16) break
  }
  if (entries.length && !found.size) throw new AccessError('公式RSSから有効な見出しを取得できません')
  return [...found.values()]
}
