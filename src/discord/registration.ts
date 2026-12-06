import { z } from 'zod'
import { webhookUrl } from './index'
import { limitedText } from '../utils/core'
import type { Bindings } from '../types'

const snowflake = z.string().regex(/^[1-9]\d{0,19}$/)
const token = z.string().regex(/^[\w-]{16,200}$/)
export const incoming = z.object({ id: snowflake, guild_id: snowflake, channel_id: snowflake, token })
export type Incoming = z.infer<typeof incoming>
const discordHook = incoming.extend({ type: z.literal(1) })
const cookie = '__Host-asasift_state'
const flags = '; Path=/; HttpOnly; Secure; SameSite=Lax'
const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" }
const startLink = '<p><a href="/subscribe">登録ページに戻る</a></p>'

function page(heading: string, body: string, status = 200) {
  return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${heading} | AsaSift</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;background:#171613;color:#f4ecdd;font:1rem/1.85 system-ui,sans-serif}
main{width:min(38rem,100%);margin:auto;padding:clamp(2rem,9vh,6rem) 1.4rem}header{border-bottom:1px solid #8a7d69;font:2rem Georgia,serif;padding-bottom:.6rem}
h1{font:600 clamp(1.55rem,5vw,2rem)/1.45 serif}a{color:#eaca8e}label,input,button{display:block}input{width:100%;padding:.65rem;font-size:1rem}
button,.action{display:inline-block;margin:1rem 0;padding:.55rem 1.1rem;background:#efdbb5;border:0;border-radius:.2rem;color:#201b14;font:inherit;text-decoration:none;cursor:pointer}
details{margin:1rem 0}summary{cursor:pointer}small{color:#d8cbb7}</style>
<main><header>AsaSift</header><h1>${heading}</h1>${body}</main></html>`, {
    status, headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
  })
}

export function subscriptionsEnabled(env: Bindings) {
  return env.COMMUNITY_AUDIENCE === 'public' && !!env.SUBSCRIPTIONS && /^[A-Za-z0-9+/]{43}=$/.test(env.WEBHOOK_ENCRYPTION_KEY ?? '')
}

export function subscriptions(env: Bindings) {
  const ns = env.SUBSCRIPTIONS!
  return ns.get(ns.idFromName('discord-subscriptions'))
}

const encoder = new TextEncoder()
const bytes = (b64: string) => Uint8Array.from(atob(b64), c => c.charCodeAt(0))
const base64 = (buffer: Uint8Array) => btoa(String.fromCharCode(...buffer))
const keyFor = (secret: string) => crypto.subtle.importKey('raw', bytes(secret), 'AES-GCM', false, ['encrypt', 'decrypt'])
const additionalData = (channel: string, id: string) => encoder.encode(channel + '/' + id)

export async function sealHook(key: string, hook: Incoming) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: additionalData(hook.channel_id, hook.id) },
    await keyFor(key), encoder.encode(hook.token))
  return base64(iv) + '.' + base64(new Uint8Array(encrypted))
}

export async function hookEndpoint(key: string, channel: string, id: string, sealed: string) {
  const [iv, cipher] = sealed.split('.')
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv), additionalData: additionalData(channel, id) },
    await keyFor(key), bytes(cipher))
  return 'https://discord.com/api/v10/webhooks/' + id + '/' + new TextDecoder().decode(clear)
}

const manualForm = `<p>Discordの受信先テキストチャンネルで「チャンネルの編集」→「連携サービス」→「ウェブフック」を開き、朝刊専用のWebhookを作成してURLをコピーしてください。</p>
<form method="post" action="/subscribe/webhook"><label for="hook">朝刊専用のWebhook URL</label>
<input id="hook" type="password" name="webhook" required maxlength="400" autocomplete="off" spellcheck="false">
<small>URLは投稿用の秘密情報です。AsaSiftで暗号化して保存します。</small><br><button type="submit">このチャンネルで朝刊を受け取る</button></form>`

const failed = () => page('登録を完了できませんでした', '<p>Discordの設定を確認して、登録ページからやり直してください。</p>' + startLink, 400)
async function register(env: Bindings, hook: Incoming) {
  const response = await subscriptions(env).fetch('https://internal.invalid/register', { method: 'POST', body: JSON.stringify(hook) })
  if (!response.ok) throw new Error('購読先の保存失敗')
  return new Response(null, { status: 303, headers: { ...headers, Location: '/subscribe/complete', 'Set-Cookie': cookie + '=; Max-Age=0' + flags } })
}

async function exchange(request: Request, url: URL, env: Bindings) {
  const state = url.searchParams.get('state') ?? ''
  const saved = request.headers.get('Cookie')?.split(';').map(s => s.trim()).find(s => s.startsWith(cookie + '='))?.slice(cookie.length + 1)
  if (!/^[\da-f-]{36}$/.test(state) || state !== saved) return failed()
  if (url.searchParams.get('error') === 'access_denied') return page('登録をキャンセルしました', startLink)
  const code = url.searchParams.get('code'), issuer = url.searchParams.get('iss')
  if (!code || code.length > 256 || (issuer && issuer !== 'https://discord.com')) return failed()
  const response = await fetch('https://discord.com/api/v10/oauth2/token', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(10000),
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: env.DISCORD_APPLICATION_ID!,
      client_secret: env.DISCORD_CLIENT_SECRET!, code, redirect_uri: url.origin + '/subscribe/callback' }),
  })
  if (!response.ok) { await response.body?.cancel(); return failed() }
  const data = JSON.parse(await limitedText(response, 24000))
  const parsed = discordHook.safeParse(data?.webhook)
  if (!parsed.success || data.webhook.application_id !== env.DISCORD_APPLICATION_ID) return failed()
  return register(env, parsed.data)
}

async function registerUrl(request: Request, url: URL, env: Bindings) {
  if (request.headers.get('Origin') !== url.origin || !request.headers.get('Content-Type')?.startsWith('application/x-www-form-urlencoded')) return failed()
  const value = new URLSearchParams(await limitedText(request, 2048)).get('webhook')?.trim()
  const address = webhookUrl(value)
  const [id, secret] = address.pathname.split('/').slice(-2)
  if (address.search || address.hash || !snowflake.safeParse(id).success || !token.safeParse(secret).success) return failed()
  // Discordだけに照会し、返された配信先と種類を確認する。登録時の投稿は不要。
  const response = await fetch('https://discord.com/api/v10/webhooks/' + id + '/' + secret, { redirect: 'manual', signal: AbortSignal.timeout(8000) })
  if (!response.ok) { await response.body?.cancel(); return failed() }
  const data = JSON.parse(await limitedText(response, 16000))
  const parsed = discordHook.safeParse({ ...data, token: secret })
  return parsed.success && parsed.data.id === id ? register(env, parsed.data) : failed()
}

export async function handleRegistration(request: Request, env: Bindings) {
  const url = new URL(request.url), path = url.pathname
  if (!subscriptionsEnabled(env) || !path.startsWith('/subscribe')) return new Response(null, { status: 404 })
  const oauth = snowflake.safeParse(env.DISCORD_APPLICATION_ID).success && !!env.DISCORD_CLIENT_SECRET
  const manual = env.WEBHOOK_URL_REGISTRATION === 'true'
  if (request.method === 'GET' && path === '/subscribe') {
    if (!oauth && !manual) return page('朝刊の登録受付は準備中です', '<p>受付開始後に、このページで登録できます。</p>', 503)
    const pick = oauth ? '<a class="action" href="/subscribe/discord">Discordでチャンネルを選ぶ</a>' : ''
    const form = manual && oauth ? '<details><summary>作成済みのWebhookで登録する</summary>' + manualForm + '</details>' : manual ? manualForm : ''
    return page('Discordで朝刊を受け取る', '<p>毎朝7時（日本時間）から収集する海外のIT・AIニュースを、指定したテキストチャンネルに届けます。各号の全記事とトレンドが届きます。</p>' + pick + form)
  }
  if (request.method === 'GET' && path === '/subscribe/complete') return page('配信先を登録しました', '<p>次号から、このチャンネルに朝刊の全記事とトレンドを届けます。掲載記事がない日はお休みです。</p><p>停止するときはDiscordのチャンネル設定で、登録したWebhookを削除してください。</p>')
  if (oauth && request.method === 'GET' && path === '/subscribe/discord') {
    const state = crypto.randomUUID()
    const auth = new URL('https://discord.com/oauth2/authorize')
    auth.search = new URLSearchParams({ client_id: env.DISCORD_APPLICATION_ID!, response_type: 'code', scope: 'webhook.incoming',
      redirect_uri: url.origin + '/subscribe/callback', state, prompt: 'consent' }).toString()
    return new Response(null, { status: 302, headers: { ...headers, Location: auth.href, 'Set-Cookie': cookie + '=' + state + '; Max-Age=600' + flags } })
  }
  try {
    if (oauth && request.method === 'GET' && path === '/subscribe/callback') return await exchange(request, url, env)
    if (manual && request.method === 'POST' && path === '/subscribe/webhook') {
      if (env.REGISTRATION_LIMIT && !(await env.REGISTRATION_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'local' })).success) {
        return page('少し待ってからお試しください', startLink, 429)
      }
      return await registerUrl(request, url, env)
    }
  } catch { return failed() }
  return new Response(null, { status: 404 })
}
