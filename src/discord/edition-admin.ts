import { WorkerEntrypoint } from 'cloudflare:workers'
import type { Bindings } from '../types'
import { subscriptions, subscriptionsEnabled } from './registration'

// 名前付きのService Binding専用。公開URLのdefault.fetchとは別の入口に限定する。
export class EditionOperations extends WorkerEntrypoint<Bindings> {
  async fetch(request: Request) {
    const path = new URL(request.url).pathname
    if (!subscriptionsEnabled(this.env) || !['/ops/status', '/ops/preview', '/ops/apply'].includes(path)) return new Response(null, { status: 404 })
    return subscriptions(this.env).fetch(request)
  }
}
