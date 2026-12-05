import type { History, Ledger } from '../types'
import { dayMs } from '../utils/core'

export class Delivered {
  constructor(private ledger: Ledger, private kv: History, private ttlDays: number, private clock: () => number = Date.now) {}
  async known(keys: string[]) {
    const recent = await this.ledger.get<Record<string, number>>('recent') ?? {}
    if (keys.some(k => (recent[k] ?? 0) > this.clock())) return true
    for (let i = 0; i < keys.length; i += 4) {
      const records = await Promise.all(keys.slice(i, i + 4).map(k => this.kv.get('sent:' + k)))
      if (records.some(Boolean)) return true
    }
    return false
  }
  async recentWith(keys: string[]) {
    const now = this.clock()
    const recent = Object.fromEntries(Object.entries(await this.ledger.get<Record<string, number>>('recent') ?? {}).filter(([, exp]) => exp > now))
    for (const k of keys) recent[k] = now + Math.min(2, this.ttlDays) * dayMs
    return recent
  }
  async mirror(keys: string[], deliveredAt: number) {
    const ttl = Math.ceil((deliveredAt + this.ttlDays * dayMs - this.clock()) / 1000)
    if (ttl <= 0) return
    for (const k of keys) await this.kv.put('sent:' + k, JSON.stringify({ deliveredAt }), { expirationTtl: Math.max(60, ttl) })
  }
}
