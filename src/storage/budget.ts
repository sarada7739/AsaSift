import type { Ledger } from '../types'
import { jstDay } from '../utils/core'

interface Daily {
  day: string
  articles: number
  posts: number
  neurons: number
  browser: number
  research: number
  usd: number
  openaiStopped: boolean
  summaryStopped?: boolean
  aiStopped: boolean
  browserStopped: boolean
}
export class Budget {
  constructor(private ledger: Ledger, private clock: () => number = Date.now) {}
  async read(): Promise<Daily> {
    const day = jstDay(this.clock())
    const stored = await this.ledger.get<Daily>('budget')
    return stored?.day === day ? stored : { day, articles: 0, posts: 0, neurons: 0, browser: 0, research: 0, usd: 0, openaiStopped: false, aiStopped: false, browserStopped: false }
  }
  async reserve(field: 'articles' | 'neurons' | 'browser', amount: number, limit: number) {
    const b = await this.read()
    if (b[field] + amount > limit) return false
    b[field] += amount
    await this.ledger.put({ budget: b })
    return true
  }
  async reserveResearch(limit: number, usd: number, maxUSD: number) {
    const b = await this.read()
    if (b.openaiStopped || !usd || b.research >= limit || b.usd + usd > maxUSD + 1e-9) return false
    await this.ledger.put({ budget: { ...b, research: b.research + 1, usd: b.usd + usd } })
    return true
  }
  async stop(field: 'openaiStopped' | 'summaryStopped' | 'aiStopped' | 'browserStopped') {
    await this.ledger.put({ budget: { ...await this.read(), [field]: true } })
  }
}
