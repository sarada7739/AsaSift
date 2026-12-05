import { z } from 'zod'
import type { Candidate, Site } from '../types'
import { allowed, clean } from '../utils/core'
import { publication, restricted } from '../extractor'
import { SiteAccess } from './http'
import { plain } from './community'

const article = z.object({ url: z.string(), title: z.string(), published_at: z.string(), description: z.string().nullish() })
export async function foremListing(site: Site, access: SiteAccess): Promise<Candidate[]> {
  const tag = new URL(site.listing).pathname.match(/^\/t\/([a-z0-9]+)\/latest\/?$/)?.[1]
  if (!tag) throw new Error('DEVタグ一覧の設定が不正')
  const rows = z.array(z.unknown()).parse(await access.json('https://dev.to/api/articles?tag=' + tag + '&top=1&per_page=16'))
  const items: Candidate[] = []
  for (const row of rows.slice(0,16)) {
    const parsed = article.safeParse(row)
    if (!parsed.success) continue
    const {url:raw,title,description,published_at} = parsed.data
    const url = allowed(raw,site.hosts)
    const date = publication(published_at)
    if (url && new RegExp(site.path).test(new URL(url).pathname) && clean(title) && date.published) {
      items.push({site:site.id,url,title:clean(title).slice(0,240),excerpt:clean(description || '').slice(0,360), ...date})
    }
  }
  return items
}
export async function foremPage(site: Site, item: Candidate, access: SiteAccess) {
  const url = allowed(item.url,site.hosts)
  if (!url || !new RegExp(site.path).test(new URL(url).pathname)) return {body:''}
  const path = new URL(url).pathname.replace(/\/$/,'')
  const data = await access.json('https://dev.to/api/articles' + path)
  const post = article.extend({body_html:z.string()}).parse(data)
  if (allowed(post.url,site.hosts)?.replace(/\/$/,'') !== url.replace(/\/$/,'') || restricted(post.body_html)) return {body:''}
  return { body: plain(post.body_html).slice(0,6000), published: publication(post.published_at).published || undefined, canonical:url }
}
