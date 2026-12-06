import type { Story, Site, Candidate } from '../types'
import type { Transport } from '../crawler/http'
import { limitedText } from '../utils/core'
import { detailPoints, mentionsPublisher, readableAmounts, readerText } from './editorial'
import type { PaperImage } from './paper'

// Discordの装飾記号はエスケープし、画面に出る技術名の綴りを保つ。
const safe = (s: string) => s.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
  .replace(/(?:https?:\/\/|www\.)\S+/gi, '').replace(/@(?=everyone\b|here\b|[!&]?\d+>)/gi, '＠')
  .replace(/[<>\x60*_~|\\[\]]/g, '\\$&').trim()
const japanese = (s: string) => safe(readableAmounts(readerText(s)))

export function formatContents(stories: Story[], sites: Site[]) {
  const counts = new Map<string, number>()
  for (const { source } of stories) counts.set(source.site, (counts.get(source.site) ?? 0) + 1)
  const bySite = [...counts].sort((a, b) => b[1] - a[1]).map(([id, count]) =>
    safe(sites.find(site => site.id === id)?.name ?? id) + ' ' + count + '件')
  return '掲載' + stories.length + '件｜' + bySite.join('・')
}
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
export function formatStory(story: Story, sites: Site[], includeHeadline = false) {
  const a = story.analysis, lines: string[] = []
  const points = detailPoints(story).map(japanese).filter(Boolean)
  if (a) {
    const title = japanese(a.titleJa)
    const summary = japanese(a.summary)
    lines.push('🔥 重要度 ' + a.score + '/100 ｜ ' + safe(a.category))
    if (points.length) {
      if (title) lines.push('**' + title + '**')
      lines.push('原題　' + safe(story.source.title))
      if (summary) lines.push('【概要・記事の事実】', summary)
      lines.push('【注目ポイント】', ...points.map(p => '・' + p))
      const impact = japanese(a.impact), outlook = japanese(a.outlook)
      if (impact) lines.push('【エンジニアへの影響・AIの考察】', impact)
      if (outlook) lines.push('【今後の影響・AIの考察】', outlook)
    } else {
      if (includeHeadline && title && summary && title !== summary) lines.push('**' + title + '**')
      lines.push(story.full ? '【短報】' : '【見出しから｜本文未取得】', summary || title || safe(story.source.title))
    }
  } else if (sites.find(site => site.id === story.source.site)?.provider === 'headline-rss') lines.push('【公式RSS・見出し配信】')
  else lines.push('【AI要約なし・見出し配信】', safe(story.source.title))
  if (points.length && story.research) {
    const text = japanese(story.research.text)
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
  if (analysis && !mentionsPublisher(analysis)) return '📊 今日の技術トレンド・AIの考察\n' + japanese(analysis)
  const counts = new Map<string, number>()
  for (const s of stories) if (s.analysis) counts.set(s.analysis.category, (counts.get(s.analysis.category) || 0) + 1)
  if (!counts.size) return '📊 今日の技術トレンド\nAI分析済みの記事がないため、傾向の集計を省略しました。'
  const top = [...counts].sort((a,b) => b[1]-a[1]).slice(0,3)
  return '📊 今日の技術トレンド\n' + top.map(([c,n]) => c + 'が' + n + '件').join('、') + '。'
}
export function webhookUrl(secret: string | undefined) {
  if (!secret) throw new Error('Webhookが未設定です')
  let url: URL
  try { url = new URL(secret) } catch { throw new Error('Webhookの形式が不正です') }
  if (url.origin !== 'https://discord.com' || url.username || url.password || !/^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+$/.test(url.pathname)) throw new Error('Webhookの形式が不正です')
  return url
}
export const morningAvatarUrl = 'https://cdn.discordapp.com/app-icons/1579067821164466248/e056b2f4bb0192cb055743df29fb8c82.png?size=256'

export function executePaper(secret: string | undefined, paper: PaperImage, http: Transport = fetch, message?: string) {
  const url = webhookUrl(secret)
  if (message) {
    if (!/^\d{1,22}$/.test(message)) throw new Error('紙面の投稿IDが不正です')
    url.pathname += '/messages/' + message
  } else url.search = '?wait=true'
  const filename = 'asasift-' + paper.date + '.png'
  const form = new FormData()
  form.set('payload_json', JSON.stringify({ ...(message ? {} : {username:'AsaSift',avatar_url:morningAvatarUrl}), allowed_mentions:{parse:[]},
    attachments:[{id:0,filename,description:('AsaSift 朝刊　'+paper.date+'　'+paper.title).slice(0,1000)}] }))
  form.set('files[0]',new Blob([paper.png],{type:'image/png'}),filename)
  return http(url.href,{method:message ? 'PATCH' : 'POST',redirect:'manual',signal:AbortSignal.timeout(15000),body:form})
}

export function executeWebhook(secret: string | undefined, content: string, http: Transport = fetch, username?: string, avatarUrl?: string) {
  const url = webhookUrl(secret)
  url.search = '?wait=true'
  return http(url.href, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, username, avatar_url: avatarUrl, allowed_mentions: { parse: [] }, flags: 4 }) })
}
export async function postDiscordMessage(secret: string | undefined, content: string, http: Transport = fetch, avatarUrl?: string) {
  const response = await executeWebhook(secret, content, http, undefined, avatarUrl)
  if (!response.ok) { await response.body?.cancel(); throw new Error('Discord HTTP ' + response.status) }
  const ack = JSON.parse(await limitedText(response, 50000))
  if (typeof ack.id !== 'string' || !/^\d+$/.test(ack.id)) throw new Error('Discord受領確認なし')
  return { id: ack.id as string, channel: typeof ack.channel_id === 'string' ? ack.channel_id : undefined }
}

export async function postDiscord(secret: string | undefined, content: string, http: Transport = fetch) {
  return (await postDiscordMessage(secret, content, http)).id
}

// 同じWebhookが送った受領IDだけを照会する。Webhook自体の失効は記事の削除と区別する。
export async function readDiscord(secret: string | undefined, id: string, http: Transport = fetch, paperFilename?: string) {
  if (!/^\d{1,22}$/.test(id)) throw new Error('受領IDが不正です')
  const url = webhookUrl(secret)
  url.pathname += '/messages/' + id
  url.search = ''
  const res = await http(url.href, { redirect: 'manual', signal: AbortSignal.timeout(8000) })
  const data = JSON.parse(await limitedText(res, 100000))
  if (res.status === 404 && data.code === 10008) return null
  if (!res.ok || data.id !== id || typeof data.content !== 'string') throw new Error('投稿を確認できません')
  if (paperFilename && !(data.attachments?.length === 1 && data.attachments[0].filename === paperFilename &&
    data.attachments[0].content_type === 'image/png' && data.attachments[0].size > 0)) throw new Error('紙面の添付を確認できません')
  return data.content as string
}
