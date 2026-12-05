import type { Story, Site, Candidate } from '../types'
import type { Transport } from '../crawler/http'
import { limitedText } from '../utils/core'
import { mentionsPublisher, readerText } from './editorial'

const safe = (s: string) => s.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/@/g, '＠').replace(/[<>\x60*_~|\\[\]]/g, '').replace(/(?:https?:\/\/|www\.)\S+/gi, '').trim()
function citation(c: Candidate, sites: Site[]) {
  const date = !c.published ? '公開日時不明' : c.dayOnly ? c.published + '（時刻不明）' : new Date(c.published).toISOString().replace('T', ' ').replace('.000Z', ' UTC')
  const site = sites.find(s => s.id === c.site)
  const source = safe(site?.name || c.site) + ' ｜ ' + (c.dateKind === 'submitted' ? '投稿 ' : '') + date
  if (site?.provider === 'headline-rss') {
    const label = c.title.replace(/[\\[\]*_~|\x60<>]/g, '\\$&')
    return source + '\n[' + label + '](<' + c.url + '>)'
  }
  return source + '\n<' + c.url + '>'
    + (c.linkedUrl && c.linkedUrl !== c.url ? '\n元記事 <' + c.linkedUrl + '>' : '')
}
export function formatStory(story: Story, sites: Site[]) {
  const a = story.analysis, lines: string[] = []
  if (a) {
    const title = safe(readerText(a.titleJa))
    lines.push('🔥 重要度 ' + a.score + '/100 ｜ ' + safe(a.category))
    if (title) lines.push('**' + title + '**')
    lines.push('原題　' + safe(story.source.title))
    if (!story.full) lines.push('※ 本文未取得。見出し・概要のみを使用。')
    const summary = safe(readerText(a.summary))
    const points = a.points.map(p => safe(readerText(p))).filter(Boolean)
    const impact = safe(readerText(a.impact))
    const outlook = safe(readerText(a.outlook))
    if (summary) lines.push('【概要・記事の事実】', summary)
    if (points.length) lines.push('【注目ポイント】', ...points.map(p => '・' + p))
    if (impact) lines.push('【エンジニアへの影響・AIの考察】', impact)
    if (outlook) lines.push('【今後の影響・AIの考察】', outlook)
  } else if (sites.find(site => site.id === story.source.site)?.provider === 'headline-rss') lines.push('【公式RSS・見出し配信】')
  else lines.push('【AI要約なし・見出し配信】', safe(story.source.title))
  if (story.research) {
    const text = safe(readerText(story.research.text))
    if (text) lines.push('【追加調査】', text, ...story.research.urls.map(url => '<' + url + '>'))
  }
  lines.push('【出典】', ...story.sources.map(c => citation(c, sites)))
  return lines.join('\n')
}
export function splitMessage(text: string, limit = 1950) {
  const chunks: string[] = []
  let chunk = ''
  for (const line of text.split('\n')) {
    if (chunk && chunk.length + line.length + 1 > limit) { chunks.push(chunk); chunk = '' }
    if (chunk) chunk += '\n'
    for (const char of line) {
      if (chunk.length + char.length > limit) { chunks.push(chunk); chunk = '' }
      chunk += char
    }
  }
  if (chunk) chunks.push(chunk)
  return chunks
}
export function trends(stories: Story[], analysis?: string) {
  if (analysis && !mentionsPublisher(analysis)) return '📊 今日の技術トレンド・AIの考察\n' + safe(analysis)
  const counts = new Map<string, number>()
  for (const s of stories) if (s.analysis) counts.set(s.analysis.category, (counts.get(s.analysis.category) || 0) + 1)
  if (!counts.size) return '📊 今日の技術トレンド\nAI分析済みの記事がないため、傾向の集計を省略しました。'
  const top = [...counts].sort((a,b) => b[1]-a[1]).slice(0,3)
  return '📊 今日の技術トレンド\n' + top.map(([c,n]) => c + 'が' + n + '件').join('、') + '。'
}
export async function postDiscord(secret: string | undefined, content: string, http: Transport = fetch) {
  if (!secret) throw new Error('Webhookが未設定です')
  let url: URL
  try { url = new URL(secret) } catch { throw new Error('Webhookの形式が不正です') }
  if (url.origin !== 'https://discord.com' || url.username || url.password || !/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/.test(url.pathname)) throw new Error('Webhookの形式が不正です')
  url.search = '?wait=true'
  const response = await http(url.href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, allowed_mentions: { parse: [] }, flags: 4 }) })
  if (!response.ok) { await response.body?.cancel(); throw new Error('Discord HTTP ' + response.status) }
  const ack = JSON.parse(await limitedText(response, 50000))
  if (typeof ack.id !== 'string' || !/^\d+$/.test(ack.id)) throw new Error('Discord受領確認なし')
  return ack.id as string
}
