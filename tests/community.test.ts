import { describe, expect, it, vi } from 'vitest'
import { Crawler } from '../src/crawler'
import type { RenderSession } from '../src/crawler/browser'
import type { CommunitySettings } from '../src/crawler/community'
import type { Transport } from '../src/crawler/http'
import { sites } from '../src/config/sites'
import { keysFor } from '../src/deduplication'
import { formatStory } from '../src/discord'
import { newJob, step, type Job } from '../src/pipeline'
import { body, fixture, Memory, now, run } from './support'

const site = (id: string) => sites.find(s => s.id === id)!
const personal = { COMMUNITY_AUDIENCE: 'personal' }
const approved = { REDDIT_APPROVED:'true', REDDIT_CLIENT_ID:'example-id', REDDIT_CLIENT_SECRET:'example-secret', REDDIT_USER_AGENT:'test:asasift:1 (by /u/test)' }
const render = { render: vi.fn(async () => '') } as unknown as RenderSession
const json = (data: unknown) => Response.json(data)
const html = (text: string, status=200) => new Response(text, {status, headers:{'content-type':'text/html'}})
const make = (http: Transport, settings: CommunitySettings = {}, ledger = new Memory()) => new Crawler(ledger, render, http, settings)
const devUrl = 'https://dev.to/demo/compiler-2'
const stamp = '2026-12-01T21:00:00Z'
const devPost = {title:'New compiler',url:devUrl,description:'Build improvements',published_at:stamp}
const devList = '<div class="crayons-story"><h2 class="crayons-story__title"><a href="'+devUrl+'">New compiler</a></h2><time datetime="'+stamp+'"></time></div>'
const dailyPost = {id:'abc',title:'Example',type:'freeform',publishedAt:null,createdAt:stamp,commentsPermalink:'https://app.daily.dev/posts/abc',summary:'概要'}
const hnStory = {type:'story',title:'Tool release',time:Date.parse(stamp)/1000}

describe('媒体ごとの取得方法', () => {
  it('DEVは一覧も本文もHTMLを優先する', async () => {
    const http = vi.fn<Transport>(async u => u.endsWith('robots.txt') ? new Response('User-agent: *\nAllow: /') :
      html(u === devUrl ? '<div id="article-body"><p>'+body+'</p></div>' : devList))
    const c = make(http,personal)
    const items = await c.list(site('dev'))
    expect(items[0]).toMatchObject({site:'dev',url:devUrl,published:'2026-12-01T21:00:00.000Z'})
    expect((await c.page(site('dev'),items[0])).body).toContain(body.trim())
    expect(http.mock.calls.map(([u])=>u)).toEqual(['https://dev.to/robots.txt',site('dev').listing,devUrl])
  })
  it.each([200,502])('DEVは抽出不能または一時障害 HTTP %i のときだけ公式APIで補完する', async status => {
    const http = vi.fn<Transport>(async url => {
      if (url.endsWith('robots.txt')) return new Response('User-agent: *\nAllow: /')
      if (url.includes('/api/articles?')) return json([devPost,{ ...devPost,url:'https://foreign.invalid/post' }])
      if (url.includes('/api/articles/demo/')) return json({...devPost,body_html:'<p>'+body+'</p>'})
      return html('<main></main>',status)
    })
    const c = make(http,personal)
    const items = await c.list(site('dev'))
    expect(items).toHaveLength(1)
    expect((await c.page(site('dev'),items[0])).body).toContain(body.trim())
    expect(http.mock.calls.filter(([u])=>u.includes('/api/articles'))).toHaveLength(2)
  })
  it.each([403,429,503])('DEVのアクセス制限 HTTP %i をAPIで迂回しない', async status => {
    const http = vi.fn<Transport>(async u => u.endsWith('robots.txt') ? new Response('User-agent: *\nAllow: /') : html('<title>Just a moment...</title>',status))
    await expect(make(http,personal).list(site('dev'))).rejects.toThrow()
    expect(http.mock.calls.some(([u])=>u.includes('/api/'))).toBe(false)
  })
  it('DEVのrobotsが公式APIを拒否していればHTML構造変更時も停止する', async () => {
    const http = vi.fn<Transport>(async u => u.endsWith('robots.txt') ? new Response('User-agent: *\nDisallow: /api/') : html('<main></main>'))
    await expect(make(http,personal).list(site('dev'))).rejects.toThrow('robots')
    expect(http).toHaveBeenCalledTimes(2)
  })
  it('Hacker Newsは公式JSONだけから投稿を選び、同一リンクを署名化し、原典の無制限取得を防ぐ', async () => {
    const ext = 'https://outside.example/new'
    const http = vi.fn<Transport>(async url => {
      if (url.endsWith('topstories.json')) return json([1,1,2,3,4])
      if (url.endsWith('1.json')) return json({...hnStory,id:1,url:ext+'?utm_source=x'})
      if (url.endsWith('2.json')) return json({...hnStory,id:2,text:'<p>Ask HN details</p>'})
      if (url.endsWith('3.json')) return json({...hnStory,id:3,dead:true})
      return json({...hnStory,id:4,type:'job'})
    })
    const c = make(http)
    const items = await c.list(site('hn'))
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({dateKind:'submitted',url:'https://news.ycombinator.com/item?id=1',metadataOnly:true})
    expect(items[0].linkedUrl).toBeUndefined()
    expect(items[0].originalUrl).toBe(ext)
    const original = await keysFor({...items[0],linkedKey:undefined,url:ext},{body:''})
    expect(original).toContain(items[0].linkedKey)
    expect(await c.page(site('hn'),items[0])).toEqual({body:''})
    expect((await c.page(site('hn'),items[1])).body).toBe('Ask HN details')
    expect(http.mock.calls.every(([u,i]) => new URL(u).hostname === 'hacker-news.firebaseio.com' && i?.redirect === 'error')).toBe(true)
  })
  it('daily.devのアクセストークンを登録媒体の本文取得やリダイレクト先へ送らない', async () => {
    const original = 'https://www.infoq.com/news/2026/12/compiler/'
    const http = vi.fn<Transport>(async (u,init) => {
      const auth = new Headers(init?.headers).get('authorization')
      if (u.startsWith('https://api.daily.dev/')) {
        expect(auth).toBe('Bearer example')
        expect(init?.redirect).toBe('error')
        return json({data:[{...dailyPost,type:'article',url:original}]})
      }
      expect(auth).toBeNull()
      if (u.endsWith('robots.txt')) return new Response('User-agent: *\nAllow: /')
      expect(u).toBe(original)
      return html('<article><p>'+body+'</p></article>')
    })
    const c = make(http,{...personal,DAILY_DEV_TOKEN:'example'})
    const [item] = await c.list(site('daily'))
    const page = await c.page(site('daily'),item)
    expect(page.body).toContain(body.trim())
    expect(page.published).toBeUndefined()
    expect(formatStory({source:item,sources:[item],score:-1,keys:[],full:true},sites)).toContain('元記事 <'+original+'>')
  })
  it('daily.devの新旧投稿URLを受理し、別ホスト・記事以外の項目を除く', async () => {
    const urls = [
      'https://daily.dev/posts/new-tool-abc', 'https://app.daily.dev/posts/def',
      'https://daily.dev.example/posts/fake', 'https://daily.dev/settings/api',
    ]
    const http = vi.fn<Transport>(async () => json({data:urls.map(commentsPermalink => ({...dailyPost,commentsPermalink}))}))
    const results = await make(http,{...personal,DAILY_DEV_TOKEN:'test'}).list(site('daily'))
    expect(results.map(c => c.url)).toEqual(urls.slice(0,2))
    expect(http).toHaveBeenCalledOnce()
  })
  it('daily.devの空フィードと、全件を読み取れなかった場合を区別する', async () => {
    const http = vi.fn<Transport>()
      .mockResolvedValueOnce(json({data:[]}))
      .mockResolvedValueOnce(json({data:[{...dailyPost,commentsPermalink:'https://external.example/posts/abc'}]}))
    const crawler = make(http,{...personal,DAILY_DEV_TOKEN:'test'})
    expect(await crawler.list(site('daily'))).toEqual([])
    await expect(crawler.list(site('daily'))).rejects.toThrow('有効な記事がありません')
  })
  it('daily.devは原文投稿の本文をAPIで取り、同日再起動しても一覧と詳細の合計4回で止める', async () => {
    const ledger = new Memory(), settings = {...personal,DAILY_DEV_TOKEN:'test'}
    const http = vi.fn<Transport>(async u => u.includes('/feeds/') ? json({data:[dailyPost]}) : json({data:{id:'abc',content:'<p>APIによる原文</p>'}}))
    const [item] = await make(http,settings,ledger).list(site('daily'))
    for (let i=0;i<3;i++) expect((await make(http,settings,ledger).page(site('daily'),item)).body).toBe('APIによる原文')
    await expect(make(http,settings,ledger).list(site('daily'))).rejects.toThrow('日次')
    expect(http).toHaveBeenCalledTimes(4)
  })
  it('daily.devの429の後は同日の呼び出しを停止する', async () => {
    const http = vi.fn<Transport>(async()=>new Response('',{status:429}))
    const c = make(http,{...personal,DAILY_DEV_TOKEN:'test'})
    await expect(c.list(site('daily'))).rejects.toThrow('429')
    await expect(c.list(site('daily'))).rejects.toThrow('日次')
    expect(http).toHaveBeenCalledOnce()
  })
  it('Redditは承認済みOAuthで指定subredditの公開リンクだけを扱う', async () => {
    const row = {subreddit:'programming',created_utc:Date.parse(stamp)/1000,title:'Example release',permalink:'/r/programming/comments/abc/example/',url:'https://outside.example/',over_18:false,is_self:false}
    const http = vi.fn<Transport>(async (u,init) => {
      const headers = new Headers(init?.headers)
      expect(headers.get('user-agent')).toBe(approved.REDDIT_USER_AGENT)
      expect(init?.redirect).toBe('error')
      if (u==='https://www.reddit.com/api/v1/access_token') {
        expect(init?.method).toBe('POST')
        expect(headers.get('authorization')).toBe('Basic '+btoa('example-id:example-secret'))
        return json({token_type:'bearer',access_token:'temp'})
      }
      expect(u).toBe('https://oauth.reddit.com/r/programming/new?limit=16&raw_json=1')
      expect(headers.get('authorization')).toBe('Bearer temp')
      return json({kind:'Listing',data:{children:[row,{...row,is_self:true},{...row,over_18:true},{...row,removed_by_category:'deleted'},{...row,subreddit:'different'}].map(data=>({kind:'t3',data}))}})
    })
    const items = await make(http,approved).list(site('reddit'))
    expect(items).toHaveLength(1)
    expect(items[0].url).toBe('https://www.reddit.com'+row.permalink)
    expect(http).toHaveBeenCalledTimes(2)
  })
  it('Redditの承認待ちと認証設定の不足を識別し、設定値を表示せずに停止する', async () => {
    const http = vi.fn<Transport>()
    await expect(make(http).list(site('reddit'))).rejects.toThrow('利用承認が未設定')
    await expect(make(http,{ ...approved, REDDIT_CLIENT_ID: ' ', REDDIT_USER_AGENT: '' }).list(site('reddit')))
      .rejects.toThrow(/^Redditの認証設定が不足 REDDIT_CLIENT_ID、REDDIT_USER_AGENT$/)
    expect(http).not.toHaveBeenCalled()
  })
  it.each(['daily','reddit','dev'])('%sは認証・承認・個人用設定が足りない時に接続しない', async id => {
    const http = vi.fn<Transport>()
    await expect(make(http).list(site(id))).rejects.toThrow()
    if (id==='reddit') await expect(make(http,{...approved,REDDIT_APPROVED:'false'}).list(site(id))).rejects.toThrow()
    if (id==='daily') await expect(make(http,{...personal}).list(site(id))).rejects.toThrow('トークン')
    expect(http).not.toHaveBeenCalled()
  })
})

it('APIの欠落は他媒体の通常配信を止めず、見出しだけの記事は本文取得予算を消費しない', async () => {
  const f = fixture()
  const c = make(async url => url.endsWith('topstories.json') ? json([1]) : json({...hnStory,id:1,url:'https://external.example/'}), personal)
  f.s.sites = [site('hn'),site('daily')]
  f.s.list = s => c.list(s)
  f.s.page = vi.fn(async () => { throw new Error('本文取得不要') })
  await run(f.s)
  expect(f.s.page).not.toHaveBeenCalled()
  expect((await f.budget.read()).articles).toBe(0)
  expect(f.sent[0]).toContain('Hacker News')
  expect(f.sent[0]).toContain('本文未取得')
  expect(f.sent[0]).toContain('一覧取得成功 1媒体')
})
it('公開用に変更して再開すると、保存してあった個人用記事の断片も配信しない', async () => {
  const f = fixture()
  f.s.sites = [site('dev')]
  f.s.list = async () => [{site:'dev',url:devUrl,title:'Personal only',excerpt:'Private digest',dayOnly:false,published:stamp}]
  let job = await newJob(f.s,now)
  for (let i=0;i<20 && job.phase!=='send';i++) {
    await step(f.s,job)
    job=(await f.ledger.get<Job>('job'))!
  }
  expect(job.phase).toBe('send')
  f.s.sites = [{...site('dev'),policy:'個人用配信だけで取得する媒体'}]
  await run(f.s)
  expect(f.sent).toEqual([])
})
