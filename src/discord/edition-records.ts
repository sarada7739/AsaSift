import { dayMs } from '../utils/core'

export function createEditionRecords(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS edition_run (issue INTEGER PRIMARY KEY, articles TEXT);
    CREATE TABLE IF NOT EXISTS edition_target (issue INTEGER, channel TEXT, outcome TEXT NOT NULL DEFAULT 'active',
      paper_at INTEGER, link_at INTEGER, PRIMARY KEY(issue,channel));
    CREATE TABLE IF NOT EXISTS edition_message (issue INTEGER, part INTEGER, channel TEXT, hook TEXT NOT NULL, message TEXT NOT NULL,
      revision INTEGER NOT NULL, digest TEXT, edit_due INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
      failed_revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(issue,part,channel));
    CREATE TABLE IF NOT EXISTS edition_edit (issue INTEGER, part INTEGER, revision INTEGER NOT NULL, digest TEXT NOT NULL,
      content TEXT, png BLOB, title TEXT, confirmation TEXT NOT NULL, PRIMARY KEY(issue,part));
    CREATE TABLE IF NOT EXISTS webhook_wait (channel TEXT PRIMARY KEY, until_ms INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS edition_target_link ON edition_target(issue,link_at);
    CREATE INDEX IF NOT EXISTS edition_target_active ON edition_target(issue,channel) WHERE outcome='active';
    CREATE INDEX IF NOT EXISTS edition_delivery_issue ON webhook_delivery(issue,channel);`)
}

export function recordTargets(sql: SqlStorage, issue: number, articles?: number[]) {
  sql.exec('INSERT INTO edition_run VALUES (?,?)', issue, articles ? JSON.stringify(articles) : null)
  sql.exec('INSERT INTO edition_target(issue,channel) SELECT issue,channel FROM webhook_delivery WHERE issue=?', issue)
}

export function skipStale(sql: SqlStorage, now: number) {
  // 翌朝は未着手の号を送らない。紙面の後はトップ記事、分割中ならその記事の最後までを届ける。
  sql.exec(`UPDATE edition_target SET outcome='skipped' WHERE outcome='active' AND issue<=?
    AND (issue,channel) IN (SELECT d.issue,d.channel FROM webhook_delivery d JOIN edition_run e USING(issue)
      JOIN edition_target t USING(issue,channel) WHERE d.issue<=? AND
      (d.part=-1 OR (d.part=0 AND t.paper_at IS NULL) OR (d.part>0 AND
        json_extract(e.articles,'$['||d.part||']') != json_extract(e.articles,'$['||(d.part-1)||']'))))`, now - dayMs, now - dayMs)
  sql.exec(`DELETE FROM webhook_delivery WHERE issue<=? AND (issue,channel) IN
    (SELECT issue,channel FROM edition_target WHERE issue<=? AND outcome='skipped')`, now - dayMs, now - dayMs)
  // 旧版で予約された号でも、送信位置から未着手と断定できるものだけを取り消す。
  sql.exec(`DELETE FROM webhook_delivery WHERE issue<=? AND NOT EXISTS (SELECT 1 FROM edition_run e WHERE e.issue=webhook_delivery.issue)
    AND (part=-1 OR (part=0 AND NOT EXISTS (SELECT 1 FROM edition_paper p WHERE p.issue=webhook_delivery.issue)))`, now - dayMs)
}

export function releaseExpired(sql: SqlStorage, now: number) {
  sql.exec('DELETE FROM webhook_wait WHERE until_ms<=?', now)
  for (const table of ['edition_message', 'edition_edit', 'edition_target', 'edition_run']) {
    sql.exec('DELETE FROM ' + table + ' WHERE issue<=?', now - 7 * dayMs)
  }
}

export function editionStats(sql: SqlStorage, issue: number) {
  if (!sql.exec('SELECT 1 FROM edition_run WHERE issue=?', issue).toArray().length) return null
  const counts = sql.exec<{ targeted: number; completed: number; pending: number; retrying: number; skipped: number; unavailable: number; linked: number; paired: number }>(`
    SELECT count(*) AS targeted, count(*) FILTER(WHERE outcome='done') AS completed,
      count(*) FILTER(WHERE outcome='active' AND d.attempts=0) AS pending,
      count(*) FILTER(WHERE outcome='active' AND d.attempts>0) AS retrying,
      count(*) FILTER(WHERE outcome='skipped') AS skipped, count(*) FILTER(WHERE outcome='unavailable') AS unavailable,
      count(t.link_at) AS linked, count(*) FILTER(WHERE t.link_at IS NOT NULL AND t.paper_at IS NOT NULL) AS paired
    FROM edition_target t LEFT JOIN webhook_delivery d USING(issue,channel) WHERE t.issue=?`, issue).one()
  const rank = Math.ceil(counts.targeted * .95)
  const linkP95Ms = rank && counts.linked >= rank ? sql.exec<{ elapsed: number }>(`
    SELECT link_at-issue AS elapsed FROM edition_target WHERE issue=? AND link_at IS NOT NULL ORDER BY link_at LIMIT 1 OFFSET ?`,
    issue, rank - 1).one().elapsed : null
  const paperToLinkP95Ms = counts.paired ? sql.exec<{ elapsed: number }>(`
    SELECT link_at-paper_at AS elapsed FROM edition_target WHERE issue=? AND link_at IS NOT NULL AND paper_at IS NOT NULL
    ORDER BY elapsed LIMIT 1 OFFSET ?`, issue, Math.ceil(counts.paired * .95) - 1).one().elapsed : null
  return { ...counts, linkP95Ms, paperToLinkP95Ms }
}

export function markUnavailable(sql: SqlStorage, channel: string) {
  sql.exec("UPDATE edition_target SET outcome='unavailable' WHERE channel=? AND outcome='active'", channel)
}
// 通常配信と訂正の両方で、同じWebhookに対する待機指定を守る。
export function waitForWebhook(sql: SqlStorage, channel: string, until: number) {
  sql.exec(`INSERT INTO webhook_wait VALUES (?,?) ON CONFLICT(channel)
    DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)`, channel, until)
}
export type EditionStats = NonNullable<ReturnType<typeof editionStats>>
