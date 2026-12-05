import { z } from 'zod'
import type { Transport } from '../crawler/http'
import { limitedText } from '../utils/core'

const failureCodes = new Set([
  'invalid_api_key', 'model_not_found', 'insufficient_quota', 'rate_limit_exceeded',
  'api_key_spend_limit_exceeded', 'project_spend_limit_exceeded', 'organization_spend_limit_exceeded',
  'organization_usage_limit_exceeded', 'credit_balance_exhausted', 'billing_hard_limit_reached',
])
export class SummaryApiError extends Error {
  constructor(readonly status: number, readonly reason: string) { super('OpenAI要約の呼び出しに失敗しました') }
}
const count = z.number().int().nonnegative()
const usage = z.object({ usage:z.object({
  input_tokens:count, output_tokens:count,
  input_tokens_details:z.object({cached_tokens:count.optional(),cache_write_tokens:count.optional()}).optional(),
}) })
export function summaryUsage(raw: unknown) {
  const result = usage.safeParse(raw)
  if (!result.success) return
  const u = result.data.usage
  return { inputTokens:u.input_tokens, outputTokens:u.output_tokens,
    cachedTokens:u.input_tokens_details?.cached_tokens ?? 0, cacheWriteTokens:u.input_tokens_details?.cache_write_tokens ?? 0 }
}
export async function requestOpenAISummary(http: Transport, key: string, model: string, instructions: string, input: string, max: number, signal: AbortSignal) {
  const response = await http('https://api.openai.com/v1/responses', {
    method:'POST', redirect:'error', signal,
    headers:{Authorization:'Bearer ' + key,'Content-Type':'application/json'},
    body:JSON.stringify({model, instructions, input, store:false, service_tier:'default', reasoning:{effort:'low'},
      max_output_tokens:max, prompt_cache_options:{ttl:'30m'}}),
  })
  if (!response.ok) {
    let reason = 'http_error'
    try {
      const code = JSON.parse(await limitedText(response,16000))?.error?.code
      if (failureCodes.has(code)) reason = code
    } catch { /* 外部のエラー本文は保存しない。 */ }
    throw new SummaryApiError(response.status,reason)
  }
  return JSON.parse(await limitedText(response,128000)) as unknown
}
