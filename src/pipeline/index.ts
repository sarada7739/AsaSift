import type { Config } from '../config'
import type { Analysis, Candidate, Ledger, PageData, Site, Story } from '../types'
import type { Budget } from '../storage/budget'
import type { Delivered } from '../storage/history'
import { groupStories, keysFor } from '../deduplication'
import { formatContents, formatStory, splitMessage, trends } from '../discord'
import { allowed, fresh, jstDay, log } from '../utils/core'
import { AccessError } from '../crawler/http'
import { summaryContext } from '../ai'
import { planArticle, planParts, type Audit } from '../monitor/audit'
import { topPaper, type Paper } from '../discord/paper'

export interface Services {
  sites: Site[]
  cfg: Config
  ledger: Ledger
  budget: Budget
  history: Delivered
  list(site: Site): Promise<Candidate[]>
  page(site: Site, item: Candidate): Promise<PageData>
  rank(items: Candidate[]): Promise<{ id: number; score: number }[] | undefined>
  analyze(item: Candidate, data: PageData): Promise<Analysis | undefined>
  research(story: Story): Promise<Story['research']>
  trend(stories: Story[]): Promise<string | undefined>
  send(message: string): Promise<string | { id: string; channel?: string }>
  preparePaper?(paper: Paper, time: number, primary: boolean): Promise<string | undefined>
  subscriptionChannel?: string
  distribute?(edition: SharedEdition): Promise<void>
  now(): number
}
type Ranked = { item: Candidate; score: number }
export interface SharedEdition { time: number; parts: string[]; articles?: number[]; primary?: string; auditChannel?: string; paperKey?: string }
export interface Job {
  audit?: Audit
  shared?: SharedEdition
  subscriptionChannel?: string
  queued?: boolean
  time: number
  phase: 'list' | 'rank' | 'read' | 'prepare' | 'send' | 'mirror' | 'finish'
  siteIds: string[]
  ok: string[]
  since: Record<string, number>
  candidates: Candidate[]
  ranked: Ranked[]
  stories: Story[]
  done: Story[]
  chunks: string[]
  part: number
  delivery?: 'story' | 'trend'
  receipt?: { keys: string[]; at: number }
  failures: number
}
export async function newJob(s: Services, time: number): Promise<Job> {
  const sites = s.sites.filter(i => i.enabled)
  const cursors = await s.ledger.get<Record<string, number>>('cursors') ?? {}
  const morning = new Date(time + 9 * 3600000).toISOString().slice(11, 16) === '07:00'
  return { time, phase: 'list', siteIds: sites.map(i => i.id), ok: [],
    ...(s.distribute && morning ? { shared: { time, parts: [], auditChannel: s.subscriptionChannel }, subscriptionChannel: s.subscriptionChannel } : {}),
    since: Object.fromEntries(sites.map(i => [i.id, cursors[i.id] ?? time - s.cfg.lookback * 3600000])),
    candidates: [], ranked: [], stories: [], done: [], chunks: [], part: 0, failures: 0 }
}
export function select(ranked: Ranked[], cfg: Config) {
  return ranked.filter(r => r.score === -1 || r.score >= cfg.min).sort((a,b) => b.score - a.score || (b.item.published ?? '').localeCompare(a.item.published ?? '')).slice(0, cfg.maxArticles)
}
// 再開時に個人用から公開用へ変更された場合も、保存済みの本文・生成済みの断片を持ち出さない。
function applySourcePolicy(job: Job, sites: Site[]) {
  const enabled = sites.filter(s => s.enabled && !s.policy)
  const eligible = ({site,linkedUrl}: Candidate) => enabled.some(s => s.id === site) &&
    (!linkedUrl || enabled.some(s => allowed(linkedUrl,s.hosts)))
  const publishable = (story: Story) => story.sources.every(eligible)
  if (job.subscriptionChannel && job.audit && job.stories.some(story => !publishable(story))) delete job.shared
  if (job.done.some(story => !publishable(story))) delete job.shared
  job.candidates = job.candidates.filter(eligible)
  job.ranked = job.ranked.filter(r => eligible(r.item))
  if (job.phase === 'send' && (job.delivery === 'story' ? !publishable(job.stories[0]) : !job.done.every(publishable))) {
    if (job.part > 0) delete job.shared
    job.chunks = []
    job.part = 0
    job.phase = 'prepare'
  }
  job.stories = job.stories.filter(publishable)
  job.done = job.done.filter(publishable)
}
// 各段階の出力・送信位置は同じストレージ書き込みで確定する。
export async function step(s: Services, job: Job) {
  if (!s.distribute) delete job.shared
  if (!job.queued) applySourcePolicy(job, s.sites)
  if (job.subscriptionChannel && !job.queued && !job.shared) {
    if (!s.distribute) throw new Error('購読配信の設定を確認してください')
    // 共有条件が変わった号は、許可が続いている記事だけで見出し・本文・トレンドを作り直す。
    job.shared = { time: job.time, parts: [], auditChannel: job.subscriptionChannel }
    job.stories.unshift(...job.done)
    job.done = []; job.chunks = []; job.part = 0; delete job.audit
    job.phase = 'prepare'
  }
  const { cfg, ledger, budget, history } = s
  const extra: Record<string, unknown> = {}
  const siteFor = (id: string) => s.sites.find(site => site.id === id)
  switch (job.phase) {
    case 'list': {
      const id = job.siteIds.shift()
      if (!id) { job.phase = 'rank'; break }
      const site = siteFor(id)
      if (!site || !site.enabled) break
      if (site.policy) {
        log(cfg.logLevel, 'listing_skipped', { site: id, reason: site.policy }, 'info')
        break
      }
      let items: Candidate[]
      try { items = await s.list(site) } catch (error) {
        log(cfg.logLevel, 'listing_skipped', { site: id, reason: error instanceof AccessError ? error.message : '一覧抽出または通信の失敗' })
        break
      }
      for (const item of items) {
        if (item.published && !fresh(item.published, item.dayOnly, job.since[id], job.time)) continue
        if (await history.known(await keysFor(item, { body: '' }))) continue
        if (site.provider === 'headline-rss') job.ranked.push({ item, score: -1 })
        else job.candidates.push(item)
      }
      job.ok.push(id)
      break
    }
    case 'rank': {
      const batch = job.candidates.splice(0, 8)
      if (!batch.length) {
        job.ranked = select(job.ranked, cfg)
        job.phase = 'read'
        break
      }
      const ranks = await s.rank(batch)
      for (const [id,item] of batch.entries()) job.ranked.push({ item, score: ranks?.find(r => r.id === id)?.score ?? -1 })
      break
    }
    case 'read': {
      // 2件ずつ処理して同じブラウザを再利用し、呼び出し当たりの通信量を抑える。
      for (const { item, score } of job.ranked.splice(0, 2)) {
        const site = siteFor(item.site)
        if (!site || !site.enabled || site.policy) continue
        let page: PageData = { body: '' }
        const aiState = await budget.read()
        const stopped = cfg.summaryModel ? aiState.summaryStopped : aiState.aiStopped
        if (!item.metadataOnly && (!stopped || !item.published) && await budget.reserve('articles', 1, cfg.maxArticles)) {
          try { page = await s.page(site, item) } catch { log(cfg.logLevel, 'article_metadata_only', { site: site.id }) }
        }
        if (page.published) { item.published = page.published; item.dayOnly = page.published.length === 10 }
        if (!fresh(item.published, item.dayOnly, job.since[site.id], job.time)) continue
        if (stopped && site.provider !== 'headline-rss') {
          log(cfg.logLevel, cfg.summaryModel ? 'openai_skipped' : 'workers_ai_skipped', { ...await summaryContext(item), attempt: 0, reason: 'ai_stopped' })
        }
        const analysis = stopped || site.provider === 'headline-rss' ? undefined : await s.analyze(item, page)
        if (analysis && analysis.score < cfg.min) continue
        const keys = await keysFor(item, page, analysis?.event)
        if (await history.known(keys)) continue
        job.stories.push({ source: item, sources: [item], analysis, score: analysis?.score ?? score, full: !!page.body, keys })
      }
      if (!job.ranked.length) { job.stories = groupStories(job.stories); job.phase = 'prepare' }
      break
    }
    case 'prepare': {
      const remaining = Math.max(0, cfg.maxPosts - (await budget.read()).posts - (job.subscriptionChannel ? job.done.length : 0))
      job.stories = job.stories.slice(0, remaining)
      job.audit ??= { time: job.time, subscriptionChannel: job.subscriptionChannel, sites: job.ok.length, plan: job.stories.map(story => planArticle(story, s.sites)), parts: [] }
      const story = job.stories[0]
      job.part = 0
      if (story) {
        story.research = await s.research(story)
        const header = !job.done.length ? '☀️ 本日の海外IT・AIニュース\n📅 ' + jstDay(job.time).replaceAll('-', '/') +
          '\n' + formatContents(job.stories, s.sites) +
          '\n対象 ' + s.sites.filter(x => x.enabled).length + '媒体 ｜ 一覧取得成功 ' + job.ok.length + '媒体\n\n' : ''
        let lead = ''
        if (!job.done.length && s.preparePaper && new Date(job.time + 9 * 3600000).toISOString().slice(11,16) === '07:00') {
          const paper = topPaper(story,s.sites,job.time)
          const key = await s.preparePaper(paper, job.time, !job.subscriptionChannel)
          if (job.shared) job.shared.paperKey = key
          const original = story.source.linkedUrl || story.source.originalUrl
          const label = !original && story.source.linkedKey ? '掲載元の投稿' : '原文'
          lead = label + ' <' + (original || story.source.url) + '>\n\n'
        }
        job.chunks = splitMessage(header + lead + formatStory(story, s.sites, !!lead))
        await planParts(job.audit, job.done.length, job.chunks)
        job.delivery = 'story'
        job.phase = 'send'
      } else if (job.done.length) {
        job.chunks = splitMessage(trends(job.done, await s.trend(job.done)))
        await planParts(job.audit, -1, job.chunks)
        job.delivery = 'trend'
        job.phase = 'send'
      } else job.phase = 'finish'
      break
    }
    case 'send': {
      const content = job.chunks[job.part]
      // 購読配信は号を一度だけ保存し、Discordの受領は各配信先で記録する。
      if (!job.subscriptionChannel) {
        const ack = await s.send(content)
        const messageId = typeof ack === 'string' ? ack : ack.id
        if (job.shared && typeof ack !== 'string' && ack.channel) job.shared.primary = ack.channel
        const part = job.audit?.parts.at(job.part - job.chunks.length)
        if (part) part.id = messageId
        log(cfg.logLevel, 'discord_acknowledged', { messageId, jobTime: job.time, kind: job.delivery ?? 'story', part: job.part + 1 }, 'info')
      }
      job.shared?.parts.push(content)
      job.part++
      if (job.part === job.chunks.length) {
        job.chunks = []
        if (job.delivery === 'trend') { job.phase = 'finish'; break }
        const story = job.stories.shift()!
        job.done.push(story)
        if (job.subscriptionChannel) { job.phase = 'prepare'; break }
        extra.recent = await history.recentWith(story.keys)
        const b = await budget.read()
        extra.budget = { ...b, posts: b.posts + 1 }
        job.receipt = { keys: [...story.keys], at: s.now() }
        job.phase = 'mirror'
      }
      break
    }
    case 'mirror': {
      const receipt = job.receipt!
      const keys = receipt.keys.splice(0, 8)
      await history.mirror(keys, receipt.at)
      if (!receipt.keys.length) { delete job.receipt; job.phase = job.queued ? 'finish' : 'prepare' }
      break
    }
    case 'finish': {
      if (!job.queued && job.shared?.parts.length && s.distribute) {
        if (job.audit?.parts.length === job.shared.parts.length) job.shared.articles = job.audit.parts.map(p => p.article)
        await s.distribute(job.shared)
        if (job.subscriptionChannel) {
          // 予約の応答を失っても同じ号を再受付できる。予約成功後に日次枠と既配信履歴を確定する。
          const keys = job.done.flatMap(story => story.keys)
          extra.recent = await history.recentWith(keys)
          const b = await budget.read()
          extra.budget = { ...b, posts: b.posts + job.done.length }
          job.receipt = { keys, at: s.now() }
          job.queued = true
          job.phase = 'mirror'
          break
        }
      }
      const cursors = await ledger.get<Record<string, number>>('cursors') ?? {}
      for (const [id, start] of Object.entries(job.since)) cursors[id] ??= start
      for (const site of job.ok) cursors[site] = Math.max(cursors[site] ?? 0, job.time)
      const morning = new Date(job.time + 9 * 3600000).toISOString().slice(11, 16) === '07:00'
      await ledger.put({ cursors, lastFinished: job.time, job: null, ...(morning && job.audit ? { morningAudit: job.audit } : {}) })
      log(cfg.logLevel, 'digest_finished', { sites: job.ok.length, posted: job.done.length }, 'info')
      return true
    }
  }
  job.failures = 0
  await ledger.put({ job, ...extra })
  return false
}
