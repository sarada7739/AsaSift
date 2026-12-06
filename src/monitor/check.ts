import { hash } from '../utils/core'
import type { ArticlePlan, Snapshot } from './audit'

export interface Check { issues: string[]; retry?: boolean }

// 非公開記事の見出しやURLを外部の修正ジョブに渡さず、検証できる症状だけを残す。
export function repairHints(issues: string[]) {
  return [...new Set(issues.map(issue => {
    const detail = issue.split('：').at(-1) ?? ''
    if (/^識別子の表記を要確認（[A-Za-z]\w{0,79}）$/.test(detail)) return detail
    if (/^原題と金額が異なる可能性（[\d,.万億兆米ドル →]{1,100}）$/.test(detail)) return detail
    const known = ['出典が不足','本文未取得の短報形式が不一致','冒頭の掲載件数または媒体別内訳が不一致','掲載予定の記事が重複しています。',
      '送信予定文と実投稿が不一致','受領IDが重複','受領記録なし','送信記録がありません。','Discord上に見当たりません','Discordの投稿を確認できません',
      'すべての媒体で一覧を取得できませんでした。','配信処理が途中で停止しました。','朝7時の配信開始記録がありません。']
    return known.includes(detail) ? detail : '監視が配信状態の異常を検知。コード原因を再現できるか確認する'
  }))].slice(0,12)
}
type Read = (id: string) => Promise<string | null>

function checkArticle(plan: ArticlePlan, text: string) {
  const issues: string[] = []
  if (!text.includes('【出典】') || plan.urls.some(url => !text.includes('<' + url + '>'))) issues.push('出典が不足')
  if (plan.headlineOnly && (!text.includes('【見出しから｜本文未取得】') || /【(?:注目ポイント|今後の影響|エンジニアへの影響|追加調査)/u.test(text))) issues.push('本文未取得の短報形式が不一致')
  const prose = text.split('【出典】')[0].replace(/^原題\u3000.*$/gm, '').replaceAll('\\_', '_')
  const words = new Set(prose.match(/[a-zA-Z0-9_]+/g))
  for (const name of plan.identifiers) {
    if (words.has(name.replaceAll('_', ''))) issues.push('識別子の表記を要確認（' + name + '）')
  }
  // 原題と日本語見出しに単一の米ドル額がある場合に限り、異なる数値を確認候補にする。
  const title = text.match(/^\*\*(.+)\*\*$/m)?.[1] ?? text.match(/【短報】\n([^\n]+)/)?.[1] ?? ''
  const amounts = title.match(/[\d,.]+[万億兆]?米ドル/g) ?? []
  const value = (s: string) => Number(s.replace(/[万億兆]?米ドル$/, '').replaceAll(',', '')) *
    (s.includes('兆') ? 1e12 : s.includes('億') ? 1e8 : s.includes('万') ? 1e4 : 1)
  if (plan.amounts.length === 1 && amounts.length === 1 && value(amounts[0]) !== value(plan.amounts[0])) issues.push('原題と金額が異なる可能性（'+plan.amounts[0]+' → '+amounts[0]+'）')
  return issues
}

export async function inspect(issue: Snapshot, read: Read, final: boolean): Promise<Check> {
  const issues: string[] = []
  if (issue.state === 'missing') return { issues: ['朝7時の配信開始記録がありません。'] }
  if (issue.state === 'running' && !final) return { issues, retry: true }
  if (issue.state === 'running') issues.push('8:10の再確認でも処理が完了していません。')
  if (final && issue.delivery && issue.delivery.pending + issue.delivery.retrying > 0) {
    issues.push('購読先'+issue.delivery.targeted+'件中、配信待ち'+issue.delivery.pending+'件、再試行中'+issue.delivery.retrying+'件です。')
  }
  if (issue.state === 'stopped') issues.push('配信処理が途中で停止しました。')
  const a = issue.audit
  if (!a) return { issues: issues.length ? issues : ['配信予定の記録を確認できません。'] }
  if (!a.sites) issues.push('すべての媒体で一覧を取得できませんでした。')
  const count = new Map<string, number>()
  const seenUrls = new Set<string>()
  for (const p of a.plan) {
    count.set(p.site, (count.get(p.site) ?? 0) + 1)
    if (p.urls.some(url => seenUrls.has(url))) issues.push('掲載予定の記事が重複しています。')
    p.urls.forEach(url => seenUrls.add(url))
  }
  const header = '掲載' + a.plan.length + '件｜' + [...count].sort((a,b) => b[1]-a[1]).map(([s,n]) => s + ' ' + n + '件').join('・')
  const seenIds = new Set<string>()
  const groups = a.plan.map((p, i) => ({ index: i, title: p.title }))
  if (a.plan.length) groups.push({ index: -1, title: '技術トレンド' })
  for (const { index, title } of groups) {
    const parts = a.parts.filter(p => p.article === index)
    if (!parts.length) { issues.push(title + '：送信記録がありません。'); continue }
    const contents: string[] = []
    for (const [n, part] of parts.entries()) {
      const label = title + '（' + (n+1) + '/' + parts.length + '投稿目）'
      if (!part.id) { issues.push(label + '：受領記録なし'); continue }
      if (seenIds.has(part.id)) issues.push(label + '：受領IDが重複')
      seenIds.add(part.id)
      let content: string | null
      try { content = await read(part.id) } catch {
        if (!final) return { issues, retry: true }
        issues.push(label + '：Discordの投稿を確認できません')
        // 通信障害やレート制限時は同じ宛先への照会を重ねない。
        return { issues }
      }
      if (content === null) { issues.push(label + '：Discord上に見当たりません'); continue }
      if (await hash(content) !== part.digest) issues.push(label + '：送信予定文と実投稿が不一致')
      // 訂正済みの本文は上で承認済みハッシュと照合する。収集時の出典・見出し計画は当初の本文に対して検査する。
      contents.push(part.original ?? content)
    }
    if (contents.length !== parts.length || index < 0) continue
    const text = contents.join('\n')
    if (!index && !text.split('\n').includes(header)) issues.push('冒頭の掲載件数または媒体別内訳が不一致')
    for (const detail of checkArticle(a.plan[index], text)) issues.push(title + '：' + detail)
  }
  return { issues }
}
