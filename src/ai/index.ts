import { z } from 'zod'
import { categories } from '../config/sites'
import type { Config } from '../config'
import type { Bindings, Candidate, PageData, Story } from '../types'
import { byteLength, clean, deadline, hash, log } from '../utils/core'
import { Budget } from '../storage/budget'
import { hashTerminology, preventionCorrection, rankPrompt, signatureCorrection, summaryPrompt, summaryRetryPrompt, trendPrompt } from './prompts'
import { discussesHash, maxQuoteLength, prepareEvidence, unsupportedHashClaim } from './evidence'
import type { Transport } from '../crawler/http'
import { requestOpenAISummary, SummaryApiError, summaryUsage } from './openai-summary'

const sentence = (max: number) => z.string().trim().min(1).max(max).refine(s => !/https?:\/\/|www\./i.test(s))
const score = z.number().int().min(0).max(100)
export const analysisSchema = z.strictObject({
  titleJa: sentence(150), summary: sentence(650), score, category: z.enum(categories),
  points: z.array(sentence(200)).max(4), impact: sentence(300).or(z.literal('')), outlook: sentence(300).or(z.literal('')), event: sentence(160),
})
const ranking = z.strictObject({ items: z.array(z.strictObject({ id: z.number().int().nonnegative(), score })).max(16) })
const grounded = analysisSchema.extend({ evidence: z.array(z.string().trim().min(4).max(maxQuoteLength)).min(1).max(3) })
const inputLimit = 12500, requestOverhead = 96
const responseSchema = z.object({ output: z.array(z.object({
  type: z.string(), content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
})) })
type OutputReason = 'incomplete' | 'invalid_json' | 'missing_output' | 'response_shape' | 'schema_mismatch' | 'refused' | 'provider_status'
class OutputError extends Error {
  constructor(readonly reason: OutputReason, readonly field?: string, readonly rule?: string) { super(reason) }
}
function parseText(text: string) {
  if (!text.trim()) throw new OutputError('missing_output')
  try { return JSON.parse(text) as unknown } catch { throw new OutputError('invalid_json') }
}
export function unpack(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && 'status' in raw && raw.status !== 'completed') {
    const details = 'incomplete_details' in raw ? raw.incomplete_details : undefined
    if (details && typeof details === 'object' && 'reason' in details && details.reason === 'content_filter') throw new OutputError('refused')
    throw new OutputError(raw.status === 'incomplete' ? 'incomplete' : 'provider_status')
  }
  const responses = responseSchema.safeParse(raw)
  if (responses.success) {
    const content = responses.data.output.filter(i => i.type === 'message').flatMap(i => i.content ?? [])
    if (content.some(c => c.type === 'refusal')) throw new OutputError('refused')
    return parseText(content.filter(c => c.type === 'output_text').map(c => c.text).join(''))
  }
  const chat = z.object({ choices: z.array(z.object({ finish_reason: z.string().nullish(), message: z.object({ content: z.string().nullish(), refusal: z.string().nullish() }) })).nonempty() }).safeParse(raw)
  if (chat.success) {
    const { finish_reason, message } = chat.data.choices[0]
    if (message.refusal || finish_reason === 'content_filter') throw new OutputError('refused')
    if (finish_reason === 'length') throw new OutputError('incomplete')
    return parseText(message.content ?? '')
  }
  const simple = z.object({ response: z.union([z.string(), z.record(z.string(), z.unknown())]) }).safeParse(raw)
  if (!simple.success) throw new OutputError('response_shape')
  const value = simple.data.response
  return typeof value === 'string' ? parseText(value) : value
}
type Context = {stage:'rank' | 'summary' | 'trend'; site?:string; articleId?:string}
type Answer<T> = {status:'ok'; value:T} | {status:'format' | 'stop'; value?:undefined}
export async function summaryContext(source: Candidate) {
  return { stage: 'summary' as const, site: source.site, articleId: (await hash(source.url)).slice(0,16) }
}
export class Analyst {
  constructor(private ai: Bindings['AI'], private cfg: Config, private budget: Budget, private key?: string, private http: Transport = fetch) {}
  private provider(context: Context) {
    return context.stage === 'summary' && this.cfg.summaryModel ? 'openai' : 'workers_ai'
  }
  private async generate(instructions: string, input: string, max: number, fields: Context & {attempt:number}) {
    const provider = this.provider(fields)
    const skip = (reason: string) => { log(this.cfg.logLevel, provider + '_skipped', { ...fields, reason }) }
    const state = await this.budget.read()
    const stopFlag = provider === 'openai' ? 'summaryStopped' : 'aiStopped'
    if (state[stopFlag]) { skip('ai_stopped'); return }
    // UTF-8バイト数を入力トークン数の保守的な上界として予約する。
    const tokens = byteLength(instructions) + byteLength(input) + requestOverhead
    if (tokens > inputLimit) { skip('input_limit'); return }
    if (provider === 'workers_ai') {
      const cost = Math.ceil((tokens * this.cfg.inputRate + max * this.cfg.outputRate) / 1e6)
      if (!await this.budget.reserve('neurons', cost, this.cfg.neurons)) {
        await this.budget.stop('aiStopped')
        skip('budget_exhausted')
        return
      }
    }
    const signal = AbortSignal.timeout(45000)
    try {
      if (provider === 'openai') {
        const key = this.key?.trim()
        if (!key) { skip('missing_secret'); return }
        const raw = await deadline(requestOpenAISummary(this.http,key,this.cfg.summaryModel,instructions,input,max,signal),46000)
        const usage = summaryUsage(raw)
        if (usage) log(this.cfg.logLevel,'openai_summary_usage',{...fields,model:this.cfg.summaryModel,...usage},'info')
        return {raw}
      }
      const oss = this.cfg.model.startsWith('@cf/openai/gpt-oss-')
      const request = oss ? { instructions, input, reasoning: { effort: 'low' }, max_output_tokens: max }
        : { messages: [{ role: 'system', content: instructions }, { role: 'user', content: input }], max_tokens: max }
      return { raw: await deadline(this.ai.run(this.cfg.model, request, { signal }), 46000) }
    } catch (error) {
      await this.budget.stop(stopFlag)
      const timeout = signal.aborted || (error instanceof Error && (error.name === 'TimeoutError' || error.message === '時間上限'))
      const failure: Record<string,string | number> = error instanceof SummaryApiError
        ? {status:error.status,reason:error.reason} : {reason:timeout ? 'timeout' : 'unavailable'}
      log(this.cfg.logLevel, provider + '_unavailable', { ...fields, ...failure })
      return undefined
    }
  }
  private async ask<T>(instructions: string, data: unknown, schema: z.ZodType<T>, max: number, context: Context, attempt = 1): Promise<Answer<T>> {
    const input = JSON.stringify(data)
    const fields = { ...context, attempt }
    const output = await this.generate(instructions, input, max, fields)
    if (!output) return {status:'stop'}
    try {
      const result = schema.safeParse(unpack(output.raw))
      if (result.success) return {status:'ok', value:result.data}
      // ログには既知の項目名だけを使い、AIが生成した値や未知のキーを出さない。
      const issue = result.error.issues[0]
      const key = issue?.path[0]
      const field = typeof key === 'string' && Object.hasOwn(grounded.shape, key) ? key : undefined
      throw new OutputError('schema_mismatch', field, issue?.code)
    } catch (error) {
      if (!(error instanceof OutputError)) throw error
      const blocked = error.reason === 'refused' || error.reason === 'provider_status'
      log(this.cfg.logLevel, this.provider(context) + (blocked ? '_unavailable' : '_invalid_output'), {
        ...fields, reason: error.reason, ...(error.field ? { field: error.field } : {}), ...(error.rule ? { rule: error.rule } : {}),
      })
      return {status:blocked ? 'stop' : 'format'}
    }
  }
  async rank(items: Candidate[]) {
    const data = items.map((c, id) => ({ id, title: c.title, excerpt: c.excerpt.slice(0, 200) }))
    const {value:result} = await this.ask(rankPrompt, data, ranking, 1400, {stage:'rank'})
    if (!result) return undefined
    const ids = new Set(result.items.map(i => i.id))
    if (ids.size !== items.length || ids.size !== result.items.length || result.items.some(i => i.id >= items.length)) return undefined
    return result.items
  }
  async summarize(source: Candidate, page: PageData) {
    const data = { title: source.title, excerpt: source.excerpt, body: page.body.slice(0, 6000) }
    const context = await summaryContext(source)
    const provider = this.provider(context)
    const fields = Object.values(data).map(clean)
    const hashArticle = discussesHash(fields)
    const note = hashArticle ? '\n' + hashTerminology : ''
    const retry = summaryRetryPrompt + note
    let prompt = summaryPrompt + note
    const correctionBytes = hashArticle ? 1 + Math.max(byteLength(signatureCorrection), byteLength(preventionCorrection)) : 0
    const maxInputBytes = inputLimit - requestOverhead - Math.max(byteLength(prompt), byteLength(retry) + correctionBytes)
    const { input, quotes } = prepareEvidence(data, maxInputBytes)
    // モデルが明示した番号だけをその記事の抜粋に戻し、個数・長さ・原文との一致を従来どおり検査する。
    const schema = grounded.extend({ evidence: z.preprocess(value => {
      if (!Array.isArray(value) || !quotes.size) return value
      return value.map(ref => typeof ref === 'string' && /^E\d+$/.test(ref.trim()) ? quotes.get(ref.trim()) : ref)
    }, grounded.shape.evidence) })
    for (let attempt = 1; attempt <= 2; attempt++) {
      const result = await this.ask(prompt, input, schema, 1500, context, attempt)
      if (result.status !== 'ok') {
        if (result.status === 'stop') return
        prompt = retry
        continue
      }
      const { evidence, ...analysis } = result.value
      const logFields = { ...context, attempt }
      if (!evidence.every(quote => fields.some(field => field.includes(clean(quote))))) {
        log(this.cfg.logLevel, provider + '_evidence_mismatch', { ...logFields, reason: 'evidence_mismatch' })
        return
      }
      const reason = hashArticle && unsupportedHashClaim(analysis, evidence)
      if (reason) {
        log(this.cfg.logLevel, provider + '_term_mismatch', { ...logFields, reason })
        prompt = retry + '\n' + (reason === 'unsupported_signature' ? signatureCorrection : preventionCorrection)
        continue
      }
      log(this.cfg.logLevel, provider + '_summary_accepted', logFields, 'info')
      return analysis
    }
  }
  async trend(stories: Story[]) {
    const items = stories.flatMap(s => s.analysis ? [{ title: s.analysis.titleJa, fact: s.analysis.summary.slice(0, 180) }] : []).slice(0, 10)
    if (items.length < 2) return
    const schema = z.strictObject({ text: sentence(240), ids: z.array(z.number().int().nonnegative()).min(2).max(4) })
    const {value:result} = await this.ask(trendPrompt, items.map((s,id) => ({ id, ...s })), schema, 650, {stage:'trend'})
    if (!result || new Set(result.ids).size < 2 || result.ids.some(id => id >= items.length)) return
    return result.text + '（対象記事　' + [...new Set(result.ids)].map(id => items[id].title).join(' ／ ') + '）'
  }
}
