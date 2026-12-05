import { afterEach, expect, it, vi } from 'vitest'
import { SiteAccess, type Transport } from '../src/crawler/http'
import { Crawler } from '../src/crawler'
import { RenderSession } from '../src/crawler/browser'
import { config } from '../src/config'
import { Budget } from '../src/storage/budget'
import { aSite, Memory, item } from './support'
import puppeteer from '@cloudflare/puppeteer'

vi.mock('@cloudflare/puppeteer', () => ({ default: { launch: vi.fn() } }))
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })
const html = (body: string) => new Response(body,{ headers: { 'content-type':'text/html' } })
function access(get: Transport) {
  return new SiteAccess(aSite, new Memory(), get)
}
it('robotsと本文のfetchをWorkersで許される呼び出し方で実行する', async () => {
  const http: Transport = async function (this: unknown, url) {
    expect(this).toBeUndefined()
    return url.endsWith('/robots.txt') ? new Response('User-agent: *\nAllow: /') : html('<p>公開記事</p>')
  }
  expect((await access(http).get(item.url)).text).toContain('公開記事')
})
it('robots拒否・規約停止時は対象ページに接続しない', async () => {
  const http = vi.fn(async () => new Response('User-agent: *\nDisallow: /'))
  await expect(access(http).get(item.url)).rejects.toThrow('robots')
  expect(http).toHaveBeenCalledTimes(1)
  expect(http.mock.calls.flat().length).toBeGreaterThan(0)
  await expect(new SiteAccess({...aSite,policy:'停止'},new Memory(),http).get(item.url)).rejects.toThrow('対象外')
  expect(http).toHaveBeenCalledTimes(1)
})
it.each([401,403,429,503])('robots.txtがHTTP %iなら安全に停止する', async status => {
  const http = vi.fn(async () => new Response('', {status}))
  await expect(access(http).get(item.url)).rejects.toThrow('robots')
  expect(http).toHaveBeenCalledTimes(1)
})
it('リダイレクトごとに許可ホストとrobotsの対象パスを検証する', async () => {
  for (const location of ['https://foreign.example/','https://a.example/private/']) {
    const calls: string[] = []
    const gate = access(async url => {
      calls.push(url)
      if (url.endsWith('/robots.txt')) return new Response('User-agent: *\nDisallow: /private/')
      return new Response(null,{status:302,headers:{ location }})
    })
    await expect(gate.get(item.url)).rejects.toThrow()
    expect(calls).toEqual(['https://a.example/robots.txt',item.url])
  }
})
it('公開HTMLの不足時にだけブラウザを試し、403やチャレンジは引き継がない', async () => {
  const render = vi.fn(async () => '<article><h2><a href="/news/test">Rendered</a></h2></article>')
  const renderer = { render } as unknown as RenderSession
  for (const status of [403,429,200]) {
    const crawler = new Crawler(new Memory(),renderer,async u => u.endsWith('robots.txt') ? new Response('User-agent: *\nAllow: /') :
      status === 200 ? html('<title>Just a moment...</title>') : new Response('',{status}))
    await expect(crawler.list(aSite)).rejects.toThrow()
  }
  expect(render).not.toHaveBeenCalled()
  const crawler = new Crawler(new Memory(),renderer, async u=>u.endsWith('robots.txt')?new Response('',{status:404}):html('<main></main>'))
  expect((await crawler.list(aSite))[0].title).toBe('Rendered')
  expect(render).toHaveBeenCalledOnce()
})
it('ブラウザ秒数の予算0では起動せず、上限エラー時は当日の再起動を止める', async () => {
  const ledger = new Memory(), budget = new Budget(ledger)
  const zero = new RenderSession({} as Fetcher,config({MAX_BROWSER_SECONDS:'0'}),budget,ledger)
  const data = {text:'<main></main>',url:item.url}, gate = access(vi.fn())
  expect(await zero.render(data,gate)).toBe('')
  expect(puppeteer.launch).not.toHaveBeenCalled()
  vi.mocked(puppeteer.launch).mockRejectedValue(new Error('429'))
  const session = new RenderSession({} as Fetcher,config({LOG_LEVEL:'silent'}),budget,ledger)
  expect(await session.render(data,gate)).toBe('')
  expect((await budget.read()).browserStopped).toBe(true)
  expect(await session.render(data,gate)).toBe('')
  expect(puppeteer.launch).toHaveBeenCalledOnce()
})
it('再利用したセッションが全てのページとともに終了する', async () => {
  const close = vi.fn(async () => {})
  const page = { close:vi.fn(async()=>{}), goto:vi.fn(), setBypassServiceWorker:vi.fn(), setRequestInterception:vi.fn(), on:vi.fn(), content:vi.fn(async()=>'<p>ok</p>') }
  vi.mocked(puppeteer.launch).mockResolvedValue({close,newPage:async()=>page} as unknown as Awaited<ReturnType<typeof puppeteer.launch>>)
  const ledger = new Memory(), session = new RenderSession({} as Fetcher,config(),new Budget(ledger),ledger)
  try {
    for (let i=0;i<2;i++) expect(await session.render({text:'<main></main>',url:item.url},access(vi.fn()))).toContain('ok')
  } finally { await session.close() }
  expect(puppeteer.launch).toHaveBeenCalledOnce()
  expect(puppeteer.launch).toHaveBeenCalledWith(expect.anything(),{guardrails:{allowedDomains:[]}})
  expect(page.close).toHaveBeenCalledTimes(2)
  expect(close).toHaveBeenCalledOnce()
})
