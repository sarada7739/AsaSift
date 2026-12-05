import { byteLength } from '../utils/core'
import type { Analysis } from '../types'

type Source = { title: string; excerpt: string; body: string }
export const maxQuoteLength = 180

const hashTerm = /\b(?:sha[-\s]?(?:1|2|3|224|256|384|512)|hash(?:es|ed|ing)?|(?:cryptographic|message) digest)\b|ハッシュ/u
const signingTerm = /署名|シグネチャ|電子サイン|デジタルサイン|\b(?:signatures?|signing|signed|ed25519|ecdsa|rsa-pss)\b|\bsigns?\s+(?:the|each|a|this|that|with|using)\b/u
const preventionTerm = /改(?:ざん|竄|変)(?:自体)?(?:の|を|が|は)?(?:防止|予防|防[ぐぎげ]|できな|不能|不可能|不可)|\btamper[- ]proof\b|\bprevent(?:s|ed|ing)? (?:tampering|(?:unauthorized )?(?:changes|modifications))\b/u
function normalizeTerms(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[‐‑‒–—−]/gu, '-')
}
export function discussesHash(fields: string[]) {
  return fields.some(text => hashTerm.test(normalizeTerms(text)))
}
// 読者向けの各欄と照合用の英語名を、選んだ根拠にある方式・効能と照らし合わせる。
export function unsupportedHashClaim(analysis: Analysis, evidence: string[]) {
  const assertions = [analysis.titleJa, analysis.summary, ...analysis.points, analysis.impact, analysis.outlook, analysis.event]
  const output = assertions.map(normalizeTerms)
  const excerpts = evidence.map(normalizeTerms)
  if (output.some(text => preventionTerm.test(text)) && !excerpts.some(text => preventionTerm.test(text))) return 'unsupported_tamper_prevention'
  if (!output.some(text => signingTerm.test(text))) return
  if (!excerpts.some(text => signingTerm.test(text))) return 'unsupported_signature'
  // 署名しない旨の明記や、符号付き整数の signed を署名したことの根拠にしない。
  const affirmative = (text: string) => signingTerm.test(text.replace(
    /\b(?:not|never)\s+(?:digitally\s+)?signed\b|\b(?:no|without)\s+(?:(?:a|any|digital|cryptographic)\s+)*signatures?\b|\bsigned\s+(?:integers?|ints?|bytes?|numbers?)\b|署名(?:は|を)?(?:行わない|しない|されていない|していない|なし|不要)/gu, ''))
  if (output.some(affirmative) && !excerpts.some(affirmative)) return 'unsupported_signature'
}

// 原文の空白・句読点も残す。長い段落は語の境界を優先し、絵文字の途中では分割しない。
function nextBreak(text: string, start: number) {
  if (text.length - start <= maxQuoteLength) return text.length
  let end = start + maxQuoteLength
  if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--
  const window = text.slice(start, end)
  const breaks = [...window.matchAll(/[。！？]\s*|[.!?]\s+|\s+/gu)]
  const sentence = breaks.filter(match => /[。！？.!?]/u.test(match[0])).at(-1)
  const boundary = sentence ?? breaks.at(-1)
  if (boundary && boundary.index + boundary[0].length >= 4) return start + boundary.index + boundary[0].length
  return end
}

export function prepareEvidence(source: Source, maxInputBytes: number) {
  const quotes = new Map<string, string>()
  function passages(text: string) {
    if (text.trim().length < 4) return text
    const entries: Record<string, string> = {}
    for (let start = 0; start < text.length;) {
      const end = nextBreak(text, start)
      const id = 'E' + (quotes.size + 1)
      const quote = text.slice(start, end)
      entries[id] = quote
      quotes.set(id, quote)
      start = end
    }
    return entries
  }
  const input = { title: passages(source.title), excerpt: passages(source.excerpt), body: passages(source.body) }
  // 番号による増分だけで予算上限を超える場合も、従来どおり全文を渡して直接の抜粋を検証する。
  if (byteLength(JSON.stringify(input)) > maxInputBytes) return { input: source, quotes: new Map<string,string>() }
  return { input, quotes }
}
