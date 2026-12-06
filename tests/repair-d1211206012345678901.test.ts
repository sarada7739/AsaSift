import { expect, it } from 'vitest'
import { countMissingArticles } from '../src/drill/missing-articles'

it('受領の重複と予定外の記事を無視し、未受領の予定記事だけを数える', () => {
  expect(countMissingArticles(['A', 'B', 'C'], ['A', 'C', 'C', 'X'])).toBe(1)
})

it('未受領の記事が予定に重複していても1件と数える', () => {
  expect(countMissingArticles(['A', 'B', 'B', 'C'], ['A', 'C'])).toBe(1)
})
