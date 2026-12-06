import { z } from 'zod'
import type { Config } from '../config'
import { researchDomains } from '../config/sites'
import type { Story } from '../types'
import { Budget } from '../storage/budget'
import type { Transport } from '../crawler/http'
import { limitedText, log, normalize } from '../utils/core'
import { researchPrompt } from '../ai/prompts'
import { detailPoints } from '../discord/editorial'

const result = z.object({
  status: z.literal('completed'),
  output: z.array(z.object({
    type: z.string(), status: z.string().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string().optional(),
      annotations: z.array(z.object({ type: z.string(), url: z.string().optional() })).optional() })).optional(),
  })),
})
const codes = new Set(['invalid_api_key', 'insufficient_quota', 'rate_limit_exceeded', 'model_not_found', 'billing_hard_limit_reached', 'server_error', 'invalid_request_error', 'billing_not_active'])
export async function research(story: Story, cfg: Config, key: string | undefined, budget: Budget, http: Transport = fetch): Promise<Story['research']> {
  if (!key?.trim() || !cfg.deep || !cfg.researchModel || !cfg.searches || cfg.output < 16 || story.score < cfg.deepMin || !detailPoints(story).length) return
  const estimated = Math.ceil(cfg.requestUsd * Math.max(1, cfg.searches, cfg.output / 700) * 1e6) / 1e6
  if (!await budget.reserveResearch(cfg.maxDeep, estimated, cfg.usd)) return
  let status = 0, reason = 'network_or_timeout'
  try {
    const response = await http('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(40000),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: cfg.researchModel, store: false, instructions: researchPrompt,
        input: JSON.stringify({ headline: story.source.title.slice(0, 180) }), max_output_tokens: cfg.output,
        tools: [{ type: 'web_search', search_context_size: 'low', filters: { allowed_domains: researchDomains } }],
        tool_choice: 'required', max_tool_calls: cfg.searches, parallel_tool_calls: false,
      }),
    })
    status = response.status
    reason = response.ok ? 'invalid_response' : 'http_error'
    const data = JSON.parse(await limitedText(response, 120000))
    if (!response.ok) {
      const code = data?.error?.code
      if (codes.has(code)) reason = code
      throw new Error()
    }
    const { output } = result.parse(data)
    if (!output.some(i => i.type === 'web_search_call' && i.status === 'completed')) throw new Error()
    const content = output.filter(i => i.type === 'message').flatMap(i => i.content ?? []).filter(i => i.type === 'output_text')
    const urls = new Set<string>()
    for (const atom of content.flatMap(c => c.annotations ?? [])) {
      const u = atom.type === 'url_citation' && atom.url && normalize(atom.url)
      if (u && u.length < 950 && researchDomains.some(d => new URL(u).hostname === d || new URL(u).hostname.endsWith('.' + d))) urls.add(u)
      else if (atom.type === 'url_citation') throw new Error()
    }
    const text = content.map(c => c.text ?? '').join('\n').replace(/\[([^\]]*)\]\(https?:\/\/[^)\s]+\)/gi, '$1').replace(/https?:\/\/\S+/gi, '').trim().slice(0, 1100)
    if (!urls.size || !text) throw new Error()
    return { text, urls: [...urls].slice(0, 4) }
  } catch {
    await budget.stop('openaiStopped')
    log(cfg.logLevel, 'openai_suspended_for_day', { status, reason })
  }
}
