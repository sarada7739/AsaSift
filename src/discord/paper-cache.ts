import { hash } from '../utils/core'
import { executePaper } from './index'
import type { Paper, PaperImage } from './paper'

type Saved = { key: string; png: ArrayBuffer | null; title: string; date: string; sent: number }
// ジョブのJSONと画像を別々に保存する。本文送信の再開や複数チャンネルへの配信で画像生成を繰り返さない。
export class PaperCache {
  constructor(private sql: SqlStorage) {
    sql.exec('CREATE TABLE IF NOT EXISTS morning_paper (slot INTEGER PRIMARY KEY, key TEXT, png BLOB, title TEXT, date TEXT, sent INTEGER)')
  }
  private find(key: string) {
    return this.sql.exec<Saved>('SELECT * FROM morning_paper WHERE slot=1 AND key=?',key).toArray()[0]
  }
  image(key: string): PaperImage {
    const row = this.find(key)
    if (!row?.png) throw new Error('予約した紙面を確認できません')
    return {png:row.png,title:row.title,date:row.date}
  }
  async prepare(paper: Paper, time: number, draw: (paper: Paper) => Promise<ArrayBuffer | undefined>, primary?: string) {
    const key = await hash(JSON.stringify([time,paper]))
    let row = this.find(key)
    if (!row) {
      const png = await draw(paper)
      this.sql.exec('INSERT OR REPLACE INTO morning_paper VALUES (1,?,?,?,?,0)',key,png ?? null,paper.title,paper.date)
      if (!png) console.warn(JSON.stringify({event:'morning_paper_unavailable'}))
      row = this.find(key)
    }
    if (!row.png) return
    if (primary && !row.sent) {
      const response = await executePaper(primary,{png:row.png,title:row.title,date:row.date})
      if (response.ok) {
        const ack = await response.json<{id?:string}>()
        if (!ack.id || !/^\d+$/.test(ack.id)) throw new Error('紙面の受領を確認できません')
      } else if (![400,403,413].includes(response.status)) throw new Error('Discord HTTP '+response.status)
      else console.warn(JSON.stringify({event:'morning_paper_rejected',status:response.status}))
      this.sql.exec('UPDATE morning_paper SET sent=1 WHERE key=?',key)
    }
    return key
  }
}
