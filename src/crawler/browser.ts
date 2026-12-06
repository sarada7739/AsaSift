import puppeteer, { type Browser, type HTTPRequest } from '@cloudflare/puppeteer'
import type { Config } from '../config'
import type { Ledger } from '../types'
import { Budget } from '../storage/budget'
import { allowed, deadline, log } from '../utils/core'
import { SiteAccess } from './http'
import { restricted } from '../extractor'
import { paperHtml, maxPaperBytes, type Paper } from '../discord/paper'

// セッションのネットワークを閉じ、取得済み文書と検査済みの同一媒体スクリプトだけを提供する。
export class RenderSession {
  private browser?: Browser
  private end = 0
  private exhausted = false
  private timer?: ReturnType<typeof setTimeout>
  constructor(private binding: Fetcher, private cfg: Config, private budget: Budget, private ledger: Ledger, private paperReserve = 0) {}
  private async open(waitForSlot = false) {
    if (this.browser) return this.browser
    if (this.exhausted || !this.binding || (await this.budget.read()).browserStopped) return
    const last = await this.ledger.get<number>('browserStart') || 0
    const wait = last + 20000 - Date.now()
    if (wait > 0) {
      if (!waitForSlot || wait > 20000) return
      await new Promise(resolve => setTimeout(resolve,wait + 1))
    }
    const limit = waitForSlot ? this.cfg.browserSeconds : this.cfg.browserSeconds - this.paperReserve
    const seconds = Math.min(waitForSlot ? 20 : 40, limit - (await this.budget.read()).browser)
    if (seconds < 8 || !await this.budget.reserve('browser', seconds, limit)) return
    await this.ledger.put({ browserStart: Date.now() })
    this.end = Date.now() + seconds * 1000
    const launch = puppeteer.launch(this.binding, { guardrails: { allowedDomains: [] } })
    // 起動完了が期限を過ぎても後から返ったセッションを閉じる。
    void launch.then(b => { if (this.exhausted) return b.close() }).catch(() => {})
    this.browser = await deadline(launch, Math.min(10000, seconds * 1000))
    this.timer = setTimeout(() => { void this.close() }, Math.max(1, this.end - Date.now()))
    return this.browser
  }
  async newspaper(paper: Paper): Promise<ArrayBuffer | undefined> {
    try {
      const browser = await this.open(true)
      if (!browser) return
      const draw = async () => {
        const page = await browser.newPage()
        try {
          await page.setViewport({width:360,height:760,deviceScaleFactor:2})
          await page.setContent(paperHtml(paper), {waitUntil:'load'})
          const height = await page.evaluate(() => Math.ceil(document.body.getBoundingClientRect().height))
          const png = await page.screenshot({type:'png',clip:{x:0,y:0,width:360,height}})
          if (png.length <= maxPaperBytes) return Uint8Array.from(png).buffer
        } finally { await page.close().catch(() => {}) }
      }
      return await deadline(draw(),Math.max(1,this.end-Date.now()))
    } catch { return undefined }
  }
  async render(pageData: { text: string; url: string }, access: SiteAccess) {
    try {
      const browser = await this.open()
      if (!browser || Date.now() + 1000 >= this.end) return ''
      const render = async () => {
        const page = await browser.newPage()
        let scripts = 0, busy = false, documentSent = false
        const handle = async (req: HTTPRequest) => {
          if (req.method() !== 'GET' || Date.now() >= this.end) return req.abort()
          if (!documentSent && req.isNavigationRequest() && req.url() === pageData.url) {
            documentSent = true
            return req.respond({ status: 200, contentType: 'text/html', headers: {
              'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'",
            }, body: pageData.text })
          }
          if (busy || scripts >= 4 || req.resourceType() !== 'script' || !allowed(req.url(), access.site.hosts)) return req.abort()
          busy = true
          scripts++
          try {
            const script = await access.get(req.url(), true)
            return await req.respond({ status: 200, contentType: 'application/javascript', body: script.text })
          } finally { busy = false }
        }
        try {
          await page.setBypassServiceWorker(true)
          await page.setRequestInterception(true)
          page.on('request', r => { void handle(r).catch(() => r.abort().catch(() => {})) })
          await page.goto(pageData.url, { waitUntil: 'networkidle2', timeout: Math.min(12000, Math.max(1, this.end - Date.now())) })
          const html = await page.content()
          return html.length <= 2400000 && !restricted(html) ? html : ''
        } finally { await page.close().catch(() => {}) }
      }
      return await deadline(render(), Math.max(1, this.end - Date.now()))
    } catch {
      this.exhausted = true
      await this.budget.stop('browserStopped')
      log(this.cfg.logLevel, 'browser_unavailable')
      await this.close()
      return ''
    }
  }
  async close() {
    clearTimeout(this.timer)
    this.exhausted = true
    const browser = this.browser
    this.browser = undefined
    if (browser) await deadline(browser.close(), 5000).catch(() => { log(this.cfg.logLevel, 'browser_close_timeout') })
  }
}
