export function config(vars: object = {}) {
  const values = vars as Record<string, unknown>
  function str(key: string, fallback = '') {
    return typeof values[key] === 'string' ? (values[key] as string).trim() : fallback
  }
  function num(key: string, fallback: number, max: number, decimal = false) {
    const raw = str(key)
    const n = raw === '' ? fallback : Number(raw)
    if (!Number.isFinite(n) || n < 0 || n > max || (!decimal && !Number.isInteger(n))) throw new Error('設定値が不正です ' + key)
    return n
  }
  return {
    model: str('WORKERS_AI_MODEL', '@cf/openai/gpt-oss-120b'), summaryModel: str('OPENAI_SUMMARY_MODEL'), researchModel: str('OPENAI_MODEL'),
    deep: str('ENABLE_DEEP_RESEARCH') === 'true', maxArticles: num('MAX_ARTICLES_PER_RUN', 20, 40),
    maxPosts: num('MAX_POSTED_ARTICLES', 10, 20), min: num('MIN_IMPORTANCE_SCORE', 40, 100),
    maxDeep: num('MAX_DEEP_RESEARCH_ARTICLES', 1, 10), deepMin: num('DEEP_RESEARCH_MIN_SCORE', 90, 100),
    browserSeconds: num('MAX_BROWSER_SECONDS', 480, 600), neurons: num('DAILY_AI_BUDGET_NEURONS', 8000, 1000000),
    inputRate: num('AI_INPUT_NEURONS_PER_M', 31818, 2e6), outputRate: num('AI_OUTPUT_NEURONS_PER_M', 68182, 2e6),
    usd: num('DAILY_OPENAI_BUDGET_USD', 0.03, 100, true), requestUsd: num('OPENAI_ESTIMATED_USD_PER_CALL', 0.02, 100, true),
    searches: num('MAX_WEB_SEARCH_CALLS', 1, 4), output: num('OPENAI_MAX_OUTPUT_TOKENS', 700, 3000),
    lookback: num('NEWS_LOOKBACK_HOURS', 24, 720), ttl: Math.max(1, num('RETENTION_DAYS', 30, 180)),
    logLevel: str('LOG_LEVEL', 'info'),
  }
}
export type Config = ReturnType<typeof config>
