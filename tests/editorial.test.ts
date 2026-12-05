import { expect, it } from 'vitest'
import { formatStory, trends } from '../src/discord'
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
