import { describe, expect, it } from 'vitest'
import { extractListing, extractPage, publication, restricted } from '../src/extractor'
import { allowed, fresh, normalize } from '../src/utils/core'
import { analysisSchema, unpack } from '../src/ai'
import { select } from '../src/pipeline'
import { groupStories, keysFor } from '../src/deduplication'
import { splitMessage, formatStory } from '../src/discord'
import { config } from '../src/config'
import { sites } from '../src/config/sites'
import { item, body, aSite, summary, now } from './support'

describe('収集と新着判定', () => {
  it('媒体ごとの設定で一覧からタイトル・URL・概要・暦日を抽出する', () => {
    const site = sites[1]
    const html = '<li data-path="/news/"><h3><a href="/news/2026/12/compiler/?utm_source=abc">Compiler</a></h3><span class="card__date">on Dec 02, 2026</span><p>Release</p></li>'
    expect(extractListing(html,site)).toMatchObject([{ title: 'Compiler', url: 'https://www.infoq.com/news/2026/12/compiler/', excerpt: 'Release', published: '2026-12-02', dayOnly: true }])
    expect(extractListing(html.replace('/news/2026','https://foreign.example/news/2026'),site)).toEqual([])
  })
  it('リンク全体が記事カードでも抽出する', () => {
    expect(extractListing('<a class="latest-post-link-wrap" href="/a-release/" aria-label="Title"><div class="post-date">Dec 1st, 2026 11:30am</div></a>', sites[3])[0]).toMatchObject({ title: 'Title', published: '2026-12-01', dayOnly: true })
  })
  it('本文、canonical、構造化公開日時を取り出して広告を除く', () => {
    const html = '<link rel="canonical" href="/news/core"><script type="application/ld+json">{"@graph":[{"@type":"NewsArticle","datePublished":"2026-12-01T01:00:00Z"}]}</script><article><p>' + body + '</p><aside><p>AD</p></aside></article>'
    expect(extractPage(html,aSite,item.url)).toEqual({ body: body.trim(), canonical: 'https://a.example/news/core', published:'2026-12-01T01:00:00.000Z' })
  })
  it('有料記事の構造化本文、CAPTCHAを利用しない', () => {
    expect(extractPage('<script>{"isAccessibleForFree":false}</script><article><p>'+body+'</p></article>',aSite,item.url).body).toBe('')
    expect(restricted('<title>Just a moment...</title>')).toBe(true)
  })
  it('新着区間は前回正常時刻より後かつ今回の基準時刻以下', () => {
    expect(fresh(new Date(now).toISOString(),false,now-1000,now)).toBe(true)
    expect(fresh(new Date(now-1000).toISOString(),false,now-1000,now)).toBe(false)
    expect(fresh(new Date(now+1).toISOString(),false,now-1000,now)).toBe(false)
    expect(fresh(null,false,now-1000,now)).toBe(false)
    expect(publication('not a date').published).toBeNull()
  })
})
it('URLの追跡引数・フラグメントを除去し、資格情報・ポート・類似ドメインを拒否する', () => {
  expect(normalize('https://A.example:443/p?z=3&utm_medium=x&a=1#top')).toBe('https://a.example/p?a=1&z=3')
  for (const u of ['https://a.example.bad/p','http://a.example/','https://name@a.example/','https://a.example:8443/','javascript:alert(1)']) expect(allowed(u,aSite.hosts)).toBeNull()
})
it('構造化JSONの範囲、カテゴリ、余計な操作指示・URLを検証する', () => {
  expect(analysisSchema.parse(summary)).toEqual(summary)
  for (const override of [{score:110},{score:-1},{category:'架空'},{tool:'navigate'},{summary:'https://invented.example'},{points:[123]}]) expect(analysisSchema.safeParse({...summary,...override}).success).toBe(false)
  expect(() => unpack({ response: 'invalid' })).toThrow()
})
it('スコアと閾値・件数上限で本文取得対象を決定する', () => {
  expect(select([1,70,95,85].map(score=>({item,score})),config({MAX_ARTICLES_PER_RUN:'2',MIN_IMPORTANCE_SCORE:'75'})).map(r=>r.score)).toEqual([95,85])
})
it('canonical・タイトル・本文・出来事の署名を使い、媒体間の出典を統合する', async () => {
  const base = { source: item, sources:[item], score:95, full:true, analysis:summary, keys: await keysFor(item,{body,canonical:'https://a.example/news/official'},summary.event) }
  const related = {...item, url:'https://b.example/news/other', title:'Faster builds with the new compiler', site:'bb'}
  const groups = groupStories([base,{...base,source:related,sources:[related],keys:await keysFor(related,{body:'Different report'},summary.event)}])
  expect(groups).toHaveLength(1)
  expect(groups[0].sources).toHaveLength(2)
  expect(base.keys).toHaveLength(5)
})
it('Discordの上限内で改行と絵文字を保ち、本文のメンションとリンクを無害化する', () => {
  const chunks = splitMessage('あ'.repeat(1949)+'🌞'+'次'.repeat(100)+'\n終')
  expect(chunks.every(c=>c.length<=1950)).toBe(true)
  expect(chunks.join('')).toContain('🌞')
  const text = formatStory({ source:{...item,title:'@everyone https://evil.invalid'},sources:[item],score:-1,keys:[],full:false },[aSite])
  expect(text).not.toMatch(/@everyone|evil\.invalid/)
  expect(text).toContain(item.url)
})
