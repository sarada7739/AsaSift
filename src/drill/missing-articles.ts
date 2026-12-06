// 単発検証用。配信予定にあるのに受領できていない記事の数を返す。同一IDは1件と数える。
export function countMissingArticles(expected: readonly string[], received: readonly string[]): number {
  const delivered = new Set(received)
  return [...new Set(expected)].filter(id => !delivered.has(id)).length
}
