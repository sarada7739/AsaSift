import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { vi } from 'vitest'
import { DiscordSubscriptions } from '../src/discord/subscriptions'
import type { Bindings } from '../src/types'
import type { SharedEdition } from '../src/pipeline'

export function registry() {
  const db = new DatabaseSync(':memory:')
  const values = new Map<string, unknown>()
  const state = { storage: {
    sql: { exec(query: string, ...args: SQLInputValue[]) {
      if (query.includes('CREATE TABLE')) { db.exec(query); return }
      const rows = db.prepare(query).all(...args.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v))
      return { toArray: () => rows, one: () => rows[0] }
    } },
    setAlarm: vi.fn(), get: (key: string) => values.get(key), put: (key: string, value: unknown) => values.set(key, value),
    transactionSync<T>(fn: () => T) {
      db.exec('BEGIN')
      try { const result = fn(); db.exec('COMMIT'); return result }
      catch (error) { db.exec('ROLLBACK'); throw error }
    },
  } } as unknown as DurableObjectState
  const request = (path: string, data: unknown) => target.fetch(new Request('https://internal.invalid/' + path, {
    method: 'POST', body: data instanceof FormData ? data : JSON.stringify(data),
  }))
  const stub = { fetch: (url: string, init: RequestInit) => target.fetch(new Request(url, init)) }
  const env = { COMMUNITY_AUDIENCE: 'public', DISCORD_APPLICATION_ID: '123', DISCORD_CLIENT_SECRET: 'local-client',
    WEBHOOK_ENCRYPTION_KEY: 'A'.repeat(43) + '=', WEBHOOK_URL_REGISTRATION: 'true', SUBSCRIPTIONS: { idFromName: () => 'id', get: () => stub } } as unknown as Bindings
  let target = new DiscordSubscriptions(state, env)
  return {
    env, db, state, request, call: (path: string, init?: RequestInit) => target.fetch(new Request('https://internal.invalid'+path,init)), restart: () => { target = new DiscordSubscriptions(state, env) }, alarm: () => target.alarm(),
    change: (guild: string, channel: string, id = channel) => request('register', { guild_id: guild, channel_id: channel, id, token: 'test-only-token-01234567' }),
    publish: (issue: SharedEdition) => request('edition', issue),
  }
}
