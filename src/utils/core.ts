export const dayMs = 86400000
export const jstDay = (time: number) => new Date(time + 9 * 3600000).toISOString().slice(0, 10)
export const clean = (s: string) => s.replace(/\s+/gu, ' ').trim()
export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
export const byteLength = (s: string) => new TextEncoder().encode(s).length
export function normalize(raw: string, base?: string) {
  try {
    const url = new URL(raw, base)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href.length > 1500) return null
    url.hash = ''
    for (const key of [...url.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$|mc_[ce]id$)/i.test(key)) url.searchParams.delete(key)
    url.searchParams.sort()
    return url.href
  } catch { return null }
}
export function allowed(raw: string, hosts: string[], base?: string) {
  const url = normalize(raw, base)
  return url && hosts.includes(new URL(url).hostname) ? url : null
}
export async function hash(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
}
export function fresh(date: string | null, dateOnly: boolean, since: number, until: number) {
  if (!date) return false
  const t = Date.parse(date)
  // タイムゾーン不明の暦日は広く候補に含め、正確な日時があれば本文で絞る。
  return dateOnly ? t - 14 * 3600000 <= until && t + 36 * 3600000 > since : t > since && t <= until
}
export function log(level: string, event: string, fields: Record<string, string | number> = {}, severity = 'warn') {
  const levels = ['debug', 'info', 'warn', 'error', 'silent']
  if (levels.indexOf(severity) >= levels.indexOf(level)) console.log(JSON.stringify({ level: severity, event, ...fields }))
}
export async function limitedText(response: Pick<Response,'body'>, limit: number) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0, text = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) throw new Error('応答サイズ上限')
      text += decoder.decode(value, { stream: true })
    }
    return text + decoder.decode()
  } finally { await reader.cancel().catch(() => {}) }
}
export async function deadline<T>(task: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('時間上限')), ms) })])
  } finally { clearTimeout(timer) }
}
