import { z } from 'zod'
import { limitedText } from '../utils/core'
import type { Bindings } from '../types'

export const snowflake = z.string().regex(/^[1-9]\d{0,19}$/)
export const command = z.object({
  guild: snowflake, channel: snowflake, interaction: snowflake,
  action: z.enum(['登録', '解除', '確認']),
})
export type SubscriptionCommand = z.infer<typeof command>

const interaction = z.object({
  id: snowflake, guild_id: snowflake, channel_id: snowflake,
  member: z.object({ permissions: z.string().regex(/^\d+$/) }),
  app_permissions: z.string().regex(/^\d+$/).optional(),
  channel: z.object({ type: z.number() }).optional(),
  data: z.object({ name: z.literal('asasift'), options: z.tuple([z.object({ type: z.literal(1), name: command.shape.action })]) }),
})

const reply = (content: string) => Response.json({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] } } })
const fromHex = (s: string) => Uint8Array.from(s.match(/../g)!, b => parseInt(b, 16))

export function subscriptionsEnabled(env: Bindings) {
  return env.COMMUNITY_AUDIENCE === 'public' && !!env.SUBSCRIPTIONS && !!env.DISCORD_BOT_TOKEN &&
    !!env.DISCORD_APPLICATION_ID && !!env.DISCORD_PUBLIC_KEY
}

export function subscriptions(env: Bindings) {
  const ns = env.SUBSCRIPTIONS!
  return ns.get(ns.idFromName('discord-subscriptions'))
}

export async function handleInteraction(request: Request, env: Bindings) {
  if (request.method !== 'POST' || new URL(request.url).pathname !== '/discord/interactions' || !subscriptionsEnabled(env)) {
    return new Response(null, { status: 404 })
  }
  const sig = request.headers.get('X-Signature-Ed25519') ?? ''
  const stamp = request.headers.get('X-Signature-Timestamp') ?? ''
  const key = env.DISCORD_PUBLIC_KEY!
  if (!/^[\da-f]{128}$/i.test(sig) || !/^[\da-f]{64}$/i.test(key) ||
      !/^\d{10}$/.test(stamp) || Math.abs(Date.now() / 1000 - Number(stamp)) > 300) return new Response(null, { status: 401 })
  let raw: string
  try { raw = await limitedText(request, 128000) } catch { return new Response(null, { status: 413 }) }
  const publicKey = await crypto.subtle.importKey('raw', fromHex(key), 'Ed25519', false, ['verify'])
  if (!await crypto.subtle.verify('Ed25519', publicKey, fromHex(sig), new TextEncoder().encode(stamp + raw))) {
    return new Response(null, { status: 401 })
  }
  let data
  try { data = JSON.parse(raw) } catch { return new Response(null, { status: 400 }) }
  if (data?.application_id !== env.DISCORD_APPLICATION_ID) return new Response(null, { status: 401 })
  if (data.type === 1) return Response.json({ type: 1 })
  const parsed = interaction.safeParse(data)
  if (data.type !== 2 || !parsed.success) return reply('このコマンドはサーバー内で実行してください。')
  const input = parsed.data, action = input.data.options[0].name
  if (!(BigInt(input.member.permissions) & (8n | 32n))) return reply('「サーバー管理」権限が必要です。')
  if (action === '登録') {
    if (input.channel?.type !== 0) return reply('受信したいテキストチャンネルを開いて登録してください。')
    const perms = BigInt(input.app_permissions ?? '0')
    if (!(perms & 8n) && (perms & 3072n) !== 3072n) return reply('このチャンネルでAsaSiftに「チャンネルを見る」と「メッセージを送信」を許可してください。')
  }
  const response = await subscriptions(env).fetch('https://internal.invalid/command', {
    method: 'POST', body: JSON.stringify({ guild: input.guild_id, channel: input.channel_id, interaction: input.id, action }),
  })
  return response.ok ? reply(await response.text()) : reply('登録状況を確認できませんでした。もう一度実行してください。')
}
