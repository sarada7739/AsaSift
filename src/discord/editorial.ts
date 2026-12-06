import type { Story } from '../types'

// この朝刊の発信者を指す言い回しだけを検出する。技術名、料金、無料枠は記事に必要な語なので残す。
export function mentionsPublisher(text: string) {
  const normalized = text.normalize('NFKC')
  const service = /asa[\s-]*sift|アサシフト/i
  const publication = /(?:当|本|この)(?:朝刊|ニュースレター|ニュース配信|配信サービス|ニュース収集システム|ボット|bot)/i
  const operator = /当サービス|(?:私たち|我々|われわれ|弊社)の(?:朝刊|配信|ニュース収集|ボット|サービス)|(?:本|この)(?:サービス|プロジェクト|システム)にとって/
  return service.test(normalized) || publication.test(normalized) || operator.test(normalized)
}

export function readerText(text: string) {
  if (!mentionsPublisher(text)) return text
  return text.split(/(?<=[。！？!?\n])|(?<=\.)(?=\s)/u).map(sentence => {
    if (!mentionsPublisher(sentence)) return sentence
    // 「契約が必要で、〈配信元の感想〉」のように独立して断定できる要件だけは救う。
    const requirement = sentence.match(/^([^、。！？\n]+(?:必要|必須))で[、,]/u)
    return requirement && !mentionsPublisher(requirement[1]) ? requirement[1] + 'です。' : ''
  }).join('').trim()
}

const japaneseMagnitude = new Intl.NumberFormat('ja-JP', {
  notation: 'compact', useGrouping: 'always', maximumFractionDigits: 12,
})

// 通貨と倍率が明示された金額だけを整える。3桁区切りと小数を区別できない表記は原文を保つ。
export function readableAmounts(text: string) {
  return text.replace(/(?<![\w$])(?:US\$|USD)\s*(\d+)(?:[.,](\d{1,2}))?\s*(?:milhões|milhão|millions?|mi)(?![\p{Script=Latin}\d_])/giu,
    (_match, whole: string, fraction = '') => {
      const dollars = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'))
      return japaneseMagnitude.format(dollars) + '米ドル'
    })
}

export function detailPoints(story: Story) {
  if (!story.full || !story.analysis) return []
  const a = story.analysis
  const key = (s: string) => readableAmounts(readerText(s)).normalize('NFKC').replace(/\s+/gu, '').replace(/[。.!！?？]+$/u, '')
  const seen = new Set(['', key(a.titleJa), key(a.summary)])
  return a.points.map(readerText).filter(point => {
    const fact = key(point)
    if (seen.has(fact)) return false
    seen.add(fact)
    return true
  })
}
