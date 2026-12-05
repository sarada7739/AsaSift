import type { Candidate, PageData, Story } from '../types'
import { clean, hash, normalize } from '../utils/core'

const words = (s: string) => clean(s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}.]+/gu, ' '))
export async function keysFor(item: Candidate, page: PageData, event?: string) {
  const keys = ['url:' + normalize(item.url), 'title:' + words(item.title)]
  if (item.linkedUrl) keys.push('url:' + normalize(item.linkedUrl))
  if (page.canonical) keys.push('url:' + normalize(page.canonical))
  if (page.body) keys.push('body:' + words(page.body))
  if (event && words(event).split(' ').length >= 3) keys.push('event:' + words(event))
  const signatures = await Promise.all([...new Set(keys)].map(k => hash(k)))
  if (item.linkedKey) signatures.push(item.linkedKey)
  return signatures
}
function similar(a: string, b: string) {
  const split = (s: string) => new Set(words(s).split(' ').filter(w => w.length > 2 && !['with','the','and','for','from'].includes(w)))
  const left = split(a), right = split(b)
  if (Math.min(left.size, right.size) < 4) return false
  const overlap = [...left].filter(w => right.has(w)).length
  return overlap / new Set([...left, ...right]).size >= 0.78
}
export function groupStories(stories: Story[]): Story[] {
  const groups: Story[] = []
  for (const s of [...stories].sort((a, b) => Number(!!b.analysis) - Number(!!a.analysis) || b.score - a.score)) {
    const match = groups.find(g => g.keys.some(k => s.keys.includes(k)) || similar(g.source.title, s.source.title)
      || (g.analysis && s.analysis && similar(g.analysis.event, s.analysis.event)))
    if (!match) groups.push({ ...s, keys: [...s.keys], sources: [...s.sources] })
    else {
      match.keys = [...new Set([...match.keys, ...s.keys])]
      for (const ref of s.sources) if (!match.sources.some(r => r.url === ref.url)) match.sources.push(ref)
    }
  }
  return groups.sort((a,b) => b.score - a.score)
}
