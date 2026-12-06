import artwork from './paper-art.json'
import type { Story, Site } from '../types'
import { jstDay, clean } from '../utils/core'
import { readableAmounts, readerText } from './editorial'

export interface Paper {
  date: string
  title: string
  category: string
  score?: number
  summary: string
  impact: string
  source: string
  headlineOnly: boolean
}

export function topPaper(story: Story, sites: Site[], time: number): Paper {
  const a = story.analysis
  const prose = (s?: string) => clean(readableAmounts(readerText(s ?? '')))
  return { date: jstDay(time), title: prose(a?.titleJa) || story.source.title,
    category: a?.category || '技術ニュース', score: a?.score,
    summary: prose(a?.summary), impact: story.full ? prose(a?.impact) : '',
    headlineOnly: !story.full, source: sites.find(s => s.id === story.source.site)?.name || story.source.site }
}
// 紙面は固定のHTMLに組む。記事中の記号をHTMLや読み込み先として解釈させない。
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]!)
export function paperHtml(p: Paper) {
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>
*{box-sizing:border-box}body{margin:0;width:360px;padding:5px 6px 8px;background:#44392e;color:#261e16;font:550 18px/1.55 "Noto Serif CJK JP","Noto Serif JP","Yu Mincho",serif}
article{padding:14px 16px 12px;background:linear-gradient(#fffaed55,#fffaed55),url(${artwork.paper}) #ebe1cf;background-size:auto,185px auto;box-shadow:2px 3px #c2b59e}
header,.meta,.sub,footer{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
header{border-top:1px solid #867966;border-bottom:4px double;padding:5px 0;align-items:center}
.mast{white-space:nowrap;font:bold 34px/1.3 Georgia,"Noto Serif CJK JP",serif;letter-spacing:-1.2px}.mast b{font-size:27px}
time{font:bold 14px Georgia,serif}.meta{margin:10px 0;font-size:14px}.meta strong{font:700 18px Georgia,serif}
.clamp{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:var(--lines);overflow:hidden;overflow-wrap:anywhere;line-break:strict}
.lead{display:grid;grid-template-columns:minmax(0,1fr) 79px;align-items:center;gap:9px;min-height:106px;margin:7px 0 12px}
h1{--lines:4;font-size:28px;line-height:1.3;letter-spacing:-.7px;margin:0}.lead img{width:79px;max-height:115px;object-fit:contain;mix-blend-mode:multiply}
p{--lines:4;margin:6px 0 0}.sub{border-top:1px solid #93836b;padding-top:9px;margin-top:14px;font-size:15px}.sub span,footer,.note{font-size:13px}
.impact{--lines:3}.note{margin-top:10px}footer{border-top:1px solid #93836b;margin-top:13px;padding-top:7px}
</style><article><header><div class="mast">AsaSift <b>朝刊</b></div><time>${escape(p.date.replaceAll('-','.'))}</time></header>
<div class="meta"><b>${escape(p.category)}</b>${p.score === undefined ? '' : '<span>重要度 <strong>'+p.score+'</strong> / 100</span>'}</div>
<div class="lead"><h1 class="clamp">${escape(p.title)}</h1><img alt="" src="${artwork.engraving}"></div>
${p.headlineOnly ? '<div class="note">見出しから｜本文未取得</div>' : ''}
${p.summary ? '<p class="clamp">'+escape(p.summary)+'</p>' : ''}
${p.impact ? '<div class="sub"><b>エンジニアへの影響</b><span>AIの考察</span></div><p class="clamp impact">'+escape(p.impact)+'</p>' : ''}
<footer>出典&emsp;${escape(p.source)}</footer></article></html>`
}

export interface PaperImage { png: ArrayBuffer; title: string; date: string }
// SQLiteの1行上限に余裕を持たせる。通常の紙面はこの範囲で全量保存できる。
export const maxPaperBytes = 1_800_000
