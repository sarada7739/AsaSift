import type { Site, Story } from '../types'
import type { Job } from '../pipeline'
import { hash } from '../utils/core'
import { readableAmounts } from '../discord/editorial'
import type { EditionStats } from '../discord/edition-records'

export interface ArticlePlan {
  title: string
  site: string
  urls: string[]
  headlineOnly: boolean
  identifiers: string[]
  amounts: string[]
}
export interface Audit {
  time: number
  subscriptionChannel?: string
  sites: number
  plan: ArticlePlan[]
  parts: { article: number; digest: string; id?: string; original?:string }[]
}
export interface Snapshot {
  state: 'missing' | 'running' | 'stopped' | 'finished'
  audit?: Audit
  delivery?: EditionStats
}
export function planArticle(story: Story, sites: Site[]): ArticlePlan {
  const source = story.source
  const evidence = source.title + ' ' + source.excerpt
  return {
    title: (story.analysis?.titleJa || source.title).slice(0, 100),
    site: sites.find(s => s.id === source.site)?.name ?? source.site,
    urls: story.sources.map(s => s.url),
    headlineOnly: !!story.analysis && !story.full,
    identifiers: [...new Set(evidence.match(/\b[a-zA-Z]\w*_\w+\b/g) ?? [])],
    amounts: readableAmounts(source.title).match(/[\d,.]+[万億兆]?米ドル/g) ?? [],
  }
}
export async function planParts(audit: Audit, article: number, chunks: string[]) {
  const digests = await Promise.all(chunks.map(hash))
  audit.parts.push(...digests.map(digest => ({ article, digest })))
}
export function snapshot(day: string, job?: Job, finished?: Audit): Snapshot {
  const morning = (time: number) => new Date(time + 9 * 3600000).toISOString().startsWith(day + 'T07:00:')
  if (job && morning(job.time)) return { state: job.failures >= 3 ? 'stopped' : 'running', audit: job.audit }
  if (finished && morning(finished.time)) return { state: 'finished', audit: finished }
  return { state: 'missing' }
}
