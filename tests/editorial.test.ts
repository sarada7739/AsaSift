import { expect, it } from 'vitest'
import { formatContents, formatStory, trends } from '../src/discord'
import { sites } from '../src/config/sites'
import { readableAmounts } from '../src/discord/editorial'
import type { Story } from '../src/types'
import { aSite, item, summary } from './support'

const story: Story = { source: item, sources: [item], full: true, analysis: summary, keys: [], score: summary.score }

it('配信元への感想を除き、同じ文に含まれる製品の利用条件は残す', () => {
  const requirement = '自分のCloudflare環境へのデプロイにはWorkers Paidが必要'
  const text = formatStory({ ...story, analysis: {
    ...summary, summary: requirement + 'で、無料運用を重視するAsaSiftにとっても気になる話題です。',
    impact: 'ローカルではWranglerで検証できます。この配信サービスにも便利です。',
    points: ['RustとWebAssemblyで実装されています。', '本プロジェクトにとって参考になります。'],
    outlook: '当ボットでも採用を検討できます。',
  } }, [aSite])
  expect(text).toContain(requirement + 'です。')
  expect(text).toContain('ローカルではWranglerで検証できます。')
  expect(text).toContain('・RustとWebAssemblyで実装されています。')
  expect(text).not.toMatch(/AsaSift|この配信サービス|本プロジェクト|当ボット|【今後の影響/)
})

it('記事中の技術・コスト・第三者のニュース配信についての説明を残す', () => {
  const fact = 'ニュース配信サービスの開発者は、Discord APIの無料枠で検証できます。'
  expect(formatStory({ ...story, analysis: { ...summary, summary: fact } }, [aSite])).toContain(fact)
  expect(trends([story], 'クラウド上での推論コストを比較する報道が重なりました。')).toContain('推論コスト')
})

it('追加調査から自己言及だけを取り除き、空の欄や引用だけを配信しない', () => {
  const urls = ['https://github.blog/example']
  const format = (text: string) => formatStory({ ...story, research: { text, urls } }, [aSite])
  expect(format('実行には有料プランが必要です。本朝刊の無料運用でも気になります。')).toContain('【追加調査】\n実行には有料プランが必要です。\n<' + urls[0] + '>')
  expect(format('私たちの配信にも関係します。')).not.toMatch(/【追加調査】|github\.blog|私たちの配信/)
})

it('トレンドが配信元自身に言及した場合は記事のカテゴリ集計を返す', () => {
  expect(trends([story], '当サービスにとっても運用費が重要です。')).toBe('📊 今日の技術トレンド\n開発ツールが1件。')
})

it('原題・日本語見出し・本文・トレンドにある識別子をDiscordで文字どおり表示する', () => {
  const title = 'Claude stop_reason and tool_use'
  const fact = 'stop_reason が tool_use ならツールの結果を返す。'
  const text = formatStory({ ...story, source: { ...item, title },
    analysis: { ...summary, titleJa: 'Claudeのstop_reason', summary: fact } }, [aSite])
  expect(text).toContain('**Claudeのstop\\_reason**')
  expect(text).toContain('原題　Claude stop\\_reason and tool\\_use')
  expect(text).toContain('stop\\_reason が tool\\_use')
  expect(trends([story], fact)).toContain('stop\\_reason が tool\\_use')
})

it('事実が1つのときは金額を日本語で1回だけ伝え、詳報の原題は原語で保つ', () => {
  const title = 'Binance botou US$ 10 milhões contra a IA'
  const source = { ...item, title }
  const fact = 'Binanceは対策にUS$ 10 Miを投じる。'
  const analysis = { ...summary, titleJa: 'Binanceが対策にUS$ 10 milhões', summary: fact, points: ['Binanceは対策に1,000万米ドルを投じる。'] }
  const text = formatStory({ ...story, source, analysis }, [aSite])
  expect(text).toContain('【短報】\nBinanceは対策に1,000万米ドルを投じる。\n【出典】')
  expect(text.match(/1,000万米ドル/g)).toHaveLength(1)
  expect(text).not.toMatch(/注目ポイント|AIの考察|US\$/)
  expect(formatStory({ ...story, source, analysis: { ...analysis, points: ['チームが試験結果を公開した。'] } }, [aSite])).toContain('原題　' + title)
  expect(readableAmounts('USD 1.25 million、US$ 1,5 milhão')).toBe('125万米ドル、150万米ドル')
  const other = 'R$ 10 milhões、US$ 1,500 million、$0.175/s、US$ 10 minimum'
  expect(readableAmounts(other)).toBe(other)
})

it('本文未取得の記事は保存済みの分析に推測や追加調査があっても見出しからの短報にする', () => {
  const text = formatStory({ ...story, full: false, research: { text: '追加の背景', urls: [] } }, [aSite])
  expect(text).toContain('【見出しから｜本文未取得】\n' + summary.summary + '\n【出典】')
  expect(text).toContain(item.url)
  expect(text).not.toMatch(/注目ポイント|AIの考察|追加の背景|今後の影響/)
})

it('Expoの実行時間と各レーンが残した記録はそれぞれ詳報に載せる', () => {
  const points = ['全レーンが16分で合格した。', '各レーンに画面録画と性能指標が残る。']
  const text = formatStory({ ...story, analysis: { ...summary, summary: 'ExpoがQAを並列化した。', points } }, [aSite])
  expect(text).toContain('【注目ポイント】\n・' + points.join('\n・'))
  expect(text).toContain('AIの考察')
})

it('12月6日号の掲載内訳は件数順に並び、同数なら最初に掲載した順にする', () => {
  const issue = ['daily', 'dev', 'dev', 'dev', 'dev', 'dev', 'dev', 'hn', 'dev', 'dev']
    .map(site => ({ ...story, source: { ...item, site } }))
  expect(formatContents(issue, sites)).toBe('掲載10件｜DEV Community 8件・daily.dev 1件・Hacker News 1件')
})
