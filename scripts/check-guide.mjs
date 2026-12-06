import assert from 'node:assert/strict'
import puppeteer from 'puppeteer-core'
import { serveGuide } from './guide.mjs'

const server = await serveGuide(0)
const origin = 'http://127.0.0.1:' + server.address().port
let browser
try {
  browser = await puppeteer.launch(process.env.CHROME_PATH
    ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
  const page = await browser.newPage()
  const unexpected = []
  await page.setRequestInterception(true)
  page.on('request', req => {
    const url = new URL(req.url())
    if (url.origin === origin || url.protocol === 'data:') void req.continue()
    else { unexpected.push(url.origin); void req.abort() }
  })
  page.on('response', res => { if (res.status() >= 400) unexpected.push(res.url()) })
  for (const width of [320, 375, 768, 825, 1024, 1440, 1920]) {
    await page.setViewport({ width, height: 900 })
    await page.goto(origin, { waitUntil: 'load' })
    await page.evaluate(() => document.fonts.ready)
    const state = await page.evaluate(() => ({
      localFont: [...document.fonts].some(face => face.family.includes('STIX Two Text') && face.status === 'loaded'),
      engraving: document.querySelector('.engraving')?.naturalWidth > 0,
      brandIcon: document.querySelector('.brand-icon')?.naturalWidth === 128,
      subscription: document.querySelector('a.primary')?.href === 'https://asasift.sarada7739.workers.dev/subscribe',
      anchors: [...document.querySelectorAll('a[href^="#"]')].every(a => document.getElementById(a.hash.slice(1))),
      overflow: [...document.querySelectorAll('h1, h2, summary, nav a, .sheet, pre')].filter(el => el.checkVisibility())
        .some(el => el.getBoundingClientRect().right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 2),
    }))
    assert.deepEqual(state, { localFont: true, engraving: true, brandIcon: true, subscription: true, anchors: true, overflow: false }, '表示またはリンク異常 ' + width + 'px')
    await page.click('nav a[href="#setup"]')
    assert.equal(new URL(page.url()).hash, '#setup')
    for (const summary of await page.$$('details > summary')) {
      await summary.focus()
      const open = await summary.evaluate(el => el.parentElement.open)
      await page.keyboard.press('Enter')
      assert.equal(await summary.evaluate(el => el.parentElement.open), !open)
      await page.keyboard.press('Enter')
      assert.equal(await summary.evaluate(el => el.parentElement.open), open)
    }
    console.log(width + 'px  表示、アンカー、キーボード開閉 OK')
  }
  assert.deepEqual(unexpected, [], 'ローカル外への通信またはリソース欠落')
  for (const path of ['/.dev.vars.production', '/.git/config', '/src/index.ts', '/run']) {
    assert.equal((await fetch(origin + path)).status, 404)
  }
} finally {
  try { await browser?.close() } finally { await new Promise(done => server.close(done)) }
}
