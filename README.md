# AsaSift

海外のIT・AIニュースを毎朝7時（日本時間）に収集し、ソフトウェアエンジニア向けの日本語ダイジェストをDiscordへ届けるCloudflare Workerです。同梱の本番設定では、記事の要約をOpenAIのGPT-6.2 Sol、候補の選別とトレンド考察をCloudflare Workers AIが担当します。Cloudflareアカウント、Discord Webhook、Sol用のOpenAI APIキーを用意します。

**ワークフロー図**　[朝刊の配信](#朝刊の配信) ｜ [異常検知と通知](#朝刊の監視) ｜ [自動修正と承認](#自動修正の費用と停止方法)

各図の枠は処理の担当を示します。実線は主な処理の流れ、点線は照会や呼び出し前の予約です。

## 利用ガイド

[AsaSift 利用ガイドを開く](https://asasift.pages.dev/)

利用ガイドでは朝刊の配信見本を使って記事の読み方を紹介しています。`main` にプッシュすると、GitHubと連携したCloudflare Pagesが `guide/` の内容を自動公開します。手元では [guide/index.html](guide/index.html) をブラウザで直接開くか、`npm run guide` を実行して `http://127.0.0.1:4173/` を開いてください。

開発を再開するときは `npm run resume` で端末の引き継ぎメモ、検証記録、変更の有無を確認できます。`npm run worklog -- "変更した箇所と確認した結果"` はローカルの `WORKLOG.md` に追記します。`npm run verify` はテスト・型チェック・Lint・dry-runビルドと、Chromeでの画面検証を順に実行します。Chromeの場所が標準と異なる場合は `CHROME_PATH` を指定してください。

## 朝刊の配信

図の時刻はすべて日本時間です。7時に収集を始め、記事の選別と要約が済んだら朝刊を投稿します。

```mermaid
flowchart TD
    subgraph cf["Cloudflare"]
        start(["7:00　朝刊Workerが起動"]) --> collect["新着・未配信の記事を抽出"]
        collect -->|通常の記事| rank["Workers AIで候補を採点"]
        collect -->|公式RSSの見出し配信| select["重複をまとめ、重要度順に掲載予定を確定"]
        select -->|0件| empty(["投稿せず完了を記録"])
        select -->|1件以上| send["最大10記事を整形"]
        trend["掲載記事からWorkers AIでトレンドを作成"]
        queue["完成した号を保存し、登録済みチャンネルごとに配信を予約"]
        finish(["受領IDと配信完了を記録"])
    end
    subgraph ai["OpenAI"]
        summary["GPT-6.2 Solで日本語要約"]
    end
    subgraph dc["Discord"]
        articles["各購読チャンネルに記事を掲載"]
        last["技術トレンドを掲載"]
    end
    rank -->|本文または見出し・概要| summary
    summary -->|要約・重要度| select
    send --> trend
    trend --> queue
    queue --> articles
    articles --> last
    last -->|受領ID| finish

    style cf stroke:#d97706,stroke-width:3px
    style ai stroke:#0d9488,stroke-width:3px
    style dc stroke:#5865f2,stroke-width:3px
```

掲載予定と、分割した投稿ごとの本文ハッシュ・Discord受領IDが、8時の監視で使う照合記録になります。

### 自分のDiscordチャンネルで朝刊を受け取る

[朝刊の登録ページ](https://asasift.sarada7739.workers.dev/subscribe)を開き、自分のサーバーのテキストチャンネルを登録します。次の朝7時（日本時間）に収集を始める号から、その号の全記事とトレンドが届きます。掲載記事がない日は投稿を休みます。配信停止は、配信先チャンネルの「連携サービス」で朝刊用のWebhookを削除してください。

#### 運営者が購読受付を有効にするとき

1. 朝刊Workerに設定例の `SUBSCRIPTIONS` bindingと `v2` migrationを用意し、公開HTTPSルートと `COMMUNITY_AUDIENCE="public"` を設定します。公開用の朝刊では個人利用限定のDEVとdaily.devを除きます。 `SUBSCRIPTION_AUDIT_CHANNEL_ID` には、毎朝の配信確認に使う購読先のチャンネルIDを文字列で設定してください。
2. 暗号学的乱数で生成した32バイトの鍵をBase64にし、Worker Secret `WEBHOOK_ENCRYPTION_KEY` に保存します。登録先のWebhookトークンはこの鍵でAES-GCM暗号化します。登録がある間は同じ鍵を維持してください。
3. Discordのチャンネル選択を使うには、Developer PortalでAsaSiftアプリのOAuth2 Redirectsに `https://朝刊Workerのホスト名/subscribe/callback` を登録します。Application IDを `DISCORD_APPLICATION_ID`、OAuth2 Client Secretを `DISCORD_CLIENT_SECRET` としてWorkerに設定します。要求スコープは `webhook.incoming` のみです。Botの追加やコマンド登録は不要です。[Discord公式のWebhook認可フロー](https://docs.discord.com/developers/topics/oauth2#webhooks)
4. 作成済みWebhookのURLで登録する方法も提供する場合は、`WEBHOOK_URL_REGISTRATION="true"` と設定します。受付はURLをDiscordへ読み取り照会し、チャンネルとWebhookの種類を確認します。URLはPOSTの本文で受け取ります。設定例の `REGISTRATION_LIMIT` は入力受付の頻度を制限します。
5. 本番デプロイ後、`https://朝刊Workerのホスト名/subscribe` を共有します。同じチャンネルを再登録した場合は配信先を更新します。別チャンネルの登録は独立しています。

記事がある朝は、トップ記事の紙面PNGを最初に1枚送ります。次のテキスト投稿に原文リンクとトップ記事を載せ、残りの記事とトレンドを順に届けます。長い見出しは紙面で4行、要約は4行、考察は3行まで表示し、続きはテキストで読めます。長い本文は従来どおり分割します。新着0件の日は投稿を休みます。

購読先には最大3チャンネルずつ並列に送ります。紙面が届いたチャンネルでは、原文リンクを含む最初のテキスト投稿を優先します。Discordが個別に待機を求めたときは、その宛先の再開時刻までほかのチャンネルへの配信を進めます。

紙面は朝のブラウザ利用枠のうち最大20秒で1号につき1枚生成し、購読先と再試行で共有します。生成できない場合や添付権限がない場合も本文を届けます。翌朝7時になったら、何も受領されていない古い号はその宛先で打ち切ります。紙面だけ届いていれば原文リンク付きのトップ記事を、記事の分割送信が始まっていればその記事の末尾までを届けて、次の号に進みます。再試行と履歴保持の上限は号ごとに7日です。Discordの受理直後に応答を失うと、その投稿が重複することがあります。

### 配信状況と訂正（運営者向け）

AsaSiftのCloudflareアカウントでWranglerにログインした端末から実行します。管理コマンドは同一アカウントの名前付きService Bindingで朝刊Workerに接続します。読者向けの購読URLからは実行できません。[CloudflareのService Binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/)

```sh
npm run edition -- status 2026-12-07
```

号の配信対象数（`targeted`）、全投稿完了（`completed`）、配信待ち（`pending`）、再試行中（`retrying`）、古い号の打ち切り（`skipped`）、登録失効など（`unavailable`）を返します。`linkP95Ms` は対象の95%が原文リンクを受領するまでの、朝7時からの経過ミリ秒です。95%に達する前は `null` です。`paperToLinkP95Ms` は紙面とリンクを両方受領した `paired` 件で測った待ち時間の95パーセンタイルです。8時の監視では全体の配信待ちも確認し、指定チャンネルでは引き続き実投稿を読み戻します。

訂正するには、`status` の `posts` で日付・投稿番号・元の内容を確認します。先頭画像は `paper`、本文は0からの番号です。本文1投稿分はUTF-8のテキストファイル、画像は訂正済みのPNGと代替テキスト用の見出しを用意します。

```sh
npm run edition -- preview 2026-12-07 0 corrected.txt
npm run edition -- apply 2026-12-07 0 corrected.txt --confirm "previewで表示された確認値"
npm run edition -- preview 2026-12-07 paper corrected.png --title "訂正後の見出し"
npm run edition -- apply 2026-12-07 paper corrected.png --title "訂正後の見出し" --confirm "previewで表示された確認値"
```

`preview` で変更内容と既に受領した宛先数を確認し、`apply` で指定の投稿だけを訂正します。未配信先には最初から訂正版が届きます。`status` の `corrections` で反映済みと編集不能の件数を確認できます。本文と紙面の両方を直す場合はそれぞれ指定してください。対象は全宛先の受領記録を開始した後の号で、号の時刻から7日以内です。削除済みの投稿は作り直しません。訂正はDiscord上の元投稿を編集するため、既に端末に保存されたPNGは更新されません。

## 初期設定の取得範囲

9媒体を登録しています。12月5日の本番手動配信ではInfoQ、The New Stack、Hacker News、DEV Communityの一覧を取得しました。同日22:22（日本時間）にTechCrunchの公式RSSを本番の収集対象に追加しました。朝刊の冒頭にはその号の掲載件数と媒体別の内訳を表示します。同じニュースを複数媒体からまとめた場合は、代表記事の媒体に1件と数えます。登録対象数と一覧取得に成功した媒体数も併記します。

| 媒体・公式サイト | ニュース一覧 | 確認結果 |
| --- | --- | --- |
| [DevClass](https://www.devclass.com/) | トップのニュース一覧 | robots.txtが一般ボットの記事取得を拒否。robots確認で停止。[robots.txt](https://www.devclass.com/robots.txt)・[規約](https://www.devclass.com/tc) |
| [InfoQ](https://www.infoq.com/) | [News](https://www.infoq.com/news/) | 一覧15件の見出し・日付を抽出。代表記事1件で本文3,913文字と公開時刻を確認。指定の巡回間隔3秒を適用。規約は要約と原記事リンクを認めている。[規約](https://www.infoq.com/terms-and-conditions/) |
| [The Register](https://www.theregister.com/) | トップのニュース一覧 | 12月5日、AsaSiftの識別名に対してトップと公式Atomの両パスが拒否されることを確認しました。[robots.txt](https://www.theregister.com/robots.txt) |
| [The New Stack](https://thenewstack.io/) | トップの「Latest Stories」 | HTMLに見出し・記事リンク・表示日付あり。実装による一覧取得に成功。試した記事はHTTP 403で、本文取得を終了。要約は短くし、出典にリンクする。[robots.txt](https://thenewstack.io/robots.txt)・[規約](https://thenewstack.io/terms-of-use/) |
| [TechCrunch](https://techcrunch.com/) | [公式RSS](https://techcrunch.com/feed/) | 12月5日、ローカルで公開日時付きの見出し16件を取得しました。通信先はrobots.txtとRSSの2か所です。掲載時は原題・媒体名・元記事へのリンクを表示し、記事本文の取得とAI処理は対象外です。[RSS利用条件](https://techcrunch.com/rss-terms-of-use/) |
| [Hacker News](https://news.ycombinator.com/) | 公式APIの `topstories` | キー不要。人気順の先頭12投稿まで取得し、アプリの新着期間で絞る。12投稿の取得を実測。リンク投稿はHNの投稿時刻を表示し、HN内のテキスト投稿は選別後にAPIで本文を確認する。[公式API](https://github.com/HackerNews/API) |
| [DEV Community](https://dev.to/) | [AIタグの新着](https://dev.to/t/ai/latest) | 個人用。HTMLで15件、代表記事の本文3,716文字を取得。抽出不能・一時障害時に使うForem公式APIも、一覧16件と代表1件の本文（上限6,000文字）を別途実測した。[robots.txt](https://dev.to/robots.txt)・[規約](https://dev.to/terms)・[公式API](https://developers.forem.com/api/v1) |
| [Reddit](https://www.reddit.com/) | 承認済みOAuthで `r/programming/new` | 指定subredditの公開リンク投稿を最大16件。コメント・自己投稿・成人向け・削除済みは対象外。承認と認証がない初期状態では接続0回。認証成功時の処理はモックで検証。[開発者ポリシー](https://support.reddithelp.com/hc/en-us/articles/42728983564564-Responsible-Builder-Policy)・[Data API規約](https://redditinc.com/policies/data-api-terms) |
| [daily.dev](https://daily.dev/) | 公式Public APIの `feeds/popular` | 個人用。12月5日の実取得で16件中8件に見出しがあり、1件が直近24時間の新着条件に合いました。`daily.dev/posts/` と `app.daily.dev/posts/` の投稿URLに対応しています。トークン未設定時の接続は0回です。[Public API](https://docs.daily.dev/public-api/)・[規約](https://daily.dev/tos/#public-api) |

### コミュニティ媒体の設定

- **配信先**　設定例の `COMMUNITY_AUDIENCE="personal"` は本人が読む非商用のDiscord向けです。共有・公開チャンネルで運用する場合は、デプロイ前に手元の `wrangler.jsonc` で `"public"` に変更してください。個人用のDEVとdaily.devを除外します。設定を省略した場合も両媒体を除外します。
- **DEV**　通常はHTMLを使用します。許可済みHTMLから項目を抽出できない場合や一時的な通信失敗・サーバー障害では、同一タグの直近1日を対象とする公式APIと記事詳細APIを使用します。APIのパスにもrobotsを適用し、403・429・購読壁・チャレンジが返った場合はその取得を終了します。
- **daily.dev**　自分のPersonal Access Tokenを `npx wrangler secret put DAILY_DEV_TOKEN` で登録します。アプリは一覧・詳細を合わせて日本時間の1日4リクエストまで予約し、再起動しても当日の枠を引き継ぎます。30日で最大120回相当です。アカウントの無料枠200回／30日は他の利用と共有されます。401・403・429の後は当日停止します。[公式の利用枠](https://docs.daily.dev/public-api/)
- **Reddit**　対象subreddit、AI選別・要約、外部処理先、Discordへの配信を含む用途が承認された場合に、`REDDIT_CLIENT_ID`、`REDDIT_CLIENT_SECRET`、`REDDIT_USER_AGENT` を各々 `npx wrangler secret put 名前` で登録します。User-Agentは例として `cloudflare:asasift:1.0 (by /u/自分のアカウント名)`。その上で `wrangler.jsonc` の `REDDIT_APPROVED` を `"true"` にします。対象は `src/config/sites.ts` の `subreddit` で指定します。短期OAuthトークンは処理中だけ保持します。[認証とUser-Agent](https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki)
- **リンク先の記事**　集約サイトからの本文取得は、設定済みで有効なHTML媒体の記事パスに限ります。原典にはAPIトークンを送りません。トップ記事には、公式フィードが示す公開原文へのリンクも掲載します。リンクを掲載できない場合は掲載元の投稿を案内します。ほかの記事の出典表示は従来どおりです。本文がない場合は見出し・概要に基づく分析と明記します。
- **DevClass**　一般向けに利用できる公式記事APIを確認できていません。12月5日の実測ではrobots.txtの1リクエストで停止しました。

## ローカルで確認する

Node.js 24 LTSとnpmを用意します。初めてクローンしたときは、リポジトリのルートで `wrangler.example.jsonc` を `wrangler.jsonc` という名前でコピーしてから、次のコマンドを実行します。設定例のKV IDはローカル検証用です。

```sh
npm ci
npm test
npm run typecheck
npm run lint
npm run build
```

テストはニュース、Workers AI、OpenAI、Discordをモック化します。ビルドはWranglerのdry-runです。GitHub Actionsでも同じ4項目を実行します。

定期実行と配信文面は、実際のローカルWorkersランタイムでも確認できます。1つ目のターミナルで起動します。

```sh
npm run dev
```

別のターミナルでローカルのCronを1回起動します。Windowsでは `curl.exe` でも実行できます。

```sh
curl "http://127.0.0.1:8787/cdn-cgi/local/scheduled?cron=0+22+*+*+*"
```

`ok` は受付完了です。最初のターミナルに日本語の朝刊・トレンドのプレビューと `digest_finished` が出るまで待ちます。ローカル専用設定は架空記事と模擬AIを使い、送信先をコンソールにします。DOとKVはローカルに永続化され、同じデモを再実行すると配信済み記事は0件になります。終了はCtrl+Cです。

実サービスを使う手動検証も可能です。実投稿と実サービス利用を意図する場合に限り、本番設定を別名にコピーし、テスト専用Webhookを `.dev.vars` に保存します。必要に応じてコピーのBrowser bindingに `"remote": true` を指定し、`npx wrangler dev --config コピーした設定ファイル名 --ip 127.0.0.1 --test-scheduled` で起動します。先ほどと同じローカルCronを呼びます。AIはCloudflareアカウントの利用量を消費します。KV・DOはローカル設定のまま検証できます。[開発時のBindings](https://developers.cloudflare.com/workers/local-development/bindings-per-env/)・[Browser Runの開発設定](https://developers.cloudflare.com/browser-run/reference/wrangler/)

## 朝刊の監視

```mermaid
flowchart TD
    subgraph cf["Cloudflare"]
        watch(["8:00　監視Workerが起動"]) --> check["実行記録・掲載予定・実投稿を照合"]
        check -->|配信中・一時的な通信障害| retry["8:10に再照合"]
        check -->|判定可能| result["判定結果と時刻を保存"]
        retry --> result
    end
    subgraph gh["GitHub Actions"]
        poll["両Workerの状態を定期照会"] --> judge["再試行後の停止と、8:15までに結果が出たかを確認"]
    end
    subgraph dc["Discord"]
        articles["朝刊チャンネルの実投稿"]
        alert["非公開チャンネルで異常を通知"]
    end
    articles -.->|受領IDで読み戻し| check
    result -.->|状態・記録時刻| poll
    result -->|未起動・配信漏れ・内容不一致など| alert
    judge -->|実行停止・期限超過・照会不能など| alert

    style cf stroke:#d97706,stroke-width:3px
    style gh stroke:#8250df,stroke-width:3px
    style dc stroke:#5865f2,stroke-width:3px
```

朝刊Workerをデプロイした後、`npx wrangler deploy --config wrangler.monitor.jsonc` で監視Workerを公開します。日本時間の毎朝8時に、監視専用のCronが7時の実行記録とDiscordが受領した各投稿を照合します。掲載予定には代表媒体・出典・記事名を、分割した各投稿には送信前のハッシュと受領IDを記録します。監視はWebhookの受領IDで朝刊の記事とトレンドを読み戻します。正常終了の0件を含め、問題がなければ通知はありません。

通知先には本人用の非公開チャンネルを用意し、そのWebhookをGit管理外の `.dev.vars.production` に `ALERT_DISCORD_WEBHOOK_URL` として保存します。`node scripts/connect-monitor.mjs` は朝刊と通知先のチャンネルが異なることを読み取りで確認し、監視WorkerのSecretに登録します。チャンネルの閲覧権限はDiscord側で設定します。メールは使用しません。

配信中または通信障害なら8:10に再確認します。未起動、全媒体取得失敗、分割投稿の欠落、予定文との差、出典・媒体別内訳・短報形式の不一致などを検出します。識別子からアンダースコアが落ちた形や、原題と日本語見出しで比較可能な米ドル額の違いも確認候補にします。通知中に障害が起きた場合は報告を保存し、最長1時間の間隔で再送します。ログの `morning_check_ok` は正常、`morning_alert_pending` は通知保留、`morning_alert_delivered` はDiscordの受領確認です。

### 外部からの障害検知

GitHub Actions の「朝刊の外部監視」は、Cloudflareの外から、毎朝8:15（日本時間）を基準に結果の記録時刻を確認します。配信または監視が再試行を使い切った場合、期限超過、監視結果の照会不能も同じ非公開チャンネルに通知します。異常結果も記録済みなら結果ありと扱います。朝7〜8時台は約10分間隔、それ以外は毎時15分に再点検します。GitHubの混雑で通知時刻が遅れることがあります。同日中に受領済みの異常種別をActionsキャッシュに保存します。手動実行は通知を送らない本番接続確認です。

監視WorkerのSecret `STATUS_READ_TOKEN` とGitHub Actions Secret `ASASIFT_STATUS_READ_TOKEN` には同じ専用の読み取りキーを登録します。GitHubの `ASASIFT_ALERT_WEBHOOK` は管理チャンネルのWebhook、リポジトリ変数 `ASASIFT_STATUS_URL` は監視WorkerのHTTPSの `/health`、`ASASIFT_WATCH_FROM` は監視を開始する朝刊の日付です。照会にはBearer認証が必要です。当日・前日の実行状態と結果の記録時刻に加え、news.delivery に号の集計値を返します。チャンネルIDや記事本文は含みません。

### 自動修正の費用と停止方法

```mermaid
flowchart TD
    subgraph gh["GitHub Actions / GitHub"]
        gate{"自動修正ON・新たな異常あり？"}
        gate -->|いいえ| stop(["見送り"])
        gate -->|はい| agent["Actionsが予算を確認し、Solを呼び出す"]
        test["隔離環境で回帰テストを実行<br/>修正前に失敗 → 修正後に成功"]
        test -->|再現と修正を確認| checks["全テスト・型・Lint・ビルド"]
        checks -->|合格| pr["ドラフトPRを作成"]
        report["結果と推定API料金を集計"]
        test -->|再現失敗・修正失敗| report
        checks -->|不合格| report
        pr --> report
        agent -->|予算不足| report
    end
    subgraph ai["OpenAI"]
        sol["GPT-6.2 Solがソースを選び、修正案と回帰テストを返す"]
    end
    subgraph cf["Cloudflare"]
        reserve["Durable Objectで重複課金を防ぐ"]
        live["承認済みのWorkerが本番稼働"]
    end
    subgraph dc["Discord"]
        notify["非公開チャンネルに結果・料金・PRリンクを通知"]
    end
    subgraph human["運用者"]
        review{"差分を承認？"}
        review -->|承認| deploy["手動でマージ・デプロイ"]
        review -->|保留・却下| hold(["本番反映を見送り"])
    end
    agent -.->|呼び出し前に予約| reserve
    agent -->|修正専用キーで直接接続| sol
    sol -->|修正案あり| test
    sol -->|原因を特定できず| report
    report --> notify
    pr --> review
    deploy --> live

    style cf stroke:#d97706,stroke-width:3px
    style gh stroke:#8250df,stroke-width:3px
    style ai stroke:#0d9488,stroke-width:3px
    style dc stroke:#5865f2,stroke-width:3px
    style human stroke:#687380,stroke-width:3px
```

GitHub Actionsの外部監視が異常を見つけると、修正用ジョブがGPT-6.2 Solに関係するファイルを選ばせ、選んだソースとテストを基に修正案を求めます。APIはStandard、推論強度medium、最大2回。根拠がない場合は見送ります。同じ日の同じ症状の組み合わせはActionsキャッシュで再実行を抑え、同じ症状で未解決の修正PRがあれば新規生成を見送ります。

修正前に新しい回帰テストが失敗し、修正後に成功したことを隔離環境で確認します。全テスト、型、Lint、ビルドにも通ったときだけ専用ブランチから修正PRを開きます。モデルが編集できるのは既存の `src/**/*.ts` と新しい回帰テストです。PR作成後は本人が差分をレビューして承認します。マージとWorkerの本番デプロイは手動です。

停止するにはGitHubの **Settings → Secrets and variables → Actions → Variables** で `ASASIFT_REPAIR_ENABLED` を `false` にします。実行中の修正はActions画面からキャンセルできます。再開時は `true` に戻します。朝刊と異常監視はそのまま動きます。自動修正ではGitHub Actions Secret `ASASIFT_REPAIR_OPENAI_KEY` を使い、ActionsからOpenAIを直接呼び出します。朝刊の要約はCloudflareの `OPENAI_API_KEY` を使います。各生成の直前にGitHubの短命IDトークンでDurable Objectに予約し、同じ実行・段階の重複課金を抑止します。手動実行では予約先との接続と修正専用キーでのSolモデル情報の取得を確認します。PR通知は既存の `ASASIFT_ALERT_WEBHOOK` を使います。

1回の修正の予算目安は変数 `ASASIFT_REPAIR_MAX_USD` で指定し、初期値は0.50米ドルです。各呼び出し前に入力サイズと最大出力から保守的に見積もり、予算に収まる場合だけ実行します。APIの利用量から通常入力・キャッシュ読取・30分書込・出力を別々に計算し、PR見送りや検証失敗も含めて非公開DiscordとActionsのサマリーに推定額を表示します。通信断などで測れなかった呼び出しは未確定と表示します。単価は2026-12-06時点で、各100万トークンあたり順に2・0.10・2.50・10米ドルです。[モデル料金](https://developers.openai.com/api/docs/models/gpt-6.2-sol)

月別集計は `npm run repair:cost -- 2026-12`。GitHub CLIの読み取り権限で90日間保存の使用量記録を集計します。集計対象は取得できた記録に限ります。最終的な請求額はOpenAI側で確認してください。

## 初回デプロイ

1. CloudflareアカウントとDiscordの受信先を用意します。複数の購読先へ配信する場合は「運営者が購読受付を有効にするとき」の手順を使います。
2. `npx wrangler login` で接続し、`npx wrangler whoami` で対象アカウントを確認します。
3. 初回は `npx wrangler kv namespace create asasift-news-kv` を実行し、返されたIDを手元の `wrangler.jsonc` の `kv_namespaces[0].id` に設定します。再デプロイでは同じIDを使います。
4. Git管理外の `.dev.vars.production` に `OPENAI_API_KEY` を設定します。個人向けの単独配信では `DISCORD_WEBHOOK_URL` も設定します。稼働中のWorkerへOpenAIキーを追加する場合は `npx wrangler secret put OPENAI_API_KEY --name asasift` を実行し、入力プロンプトに値を貼り付けます。
5. `npm run build` でBindingsを確認した後、運用を開始する時点で次を実行します。初回からSecretを含むバージョンを登録します。

```sh
npx wrangler deploy --secrets-file .dev.vars.production
```

同梱のmigrationがSQLite-backed Durable Objectを作成します。`AI`、`BROWSER`、`NEWS_KV`、`COORDINATOR`、`SUBSCRIPTIONS` がBindingsです。初期設定では朝刊WorkerのHTTP経路は非公開です。購読受付を有効にすると`/subscribe` から選択したWebhook登録方式を受け付けます。Cronの変更がCloudflareに伝播するまで最大15分程度かかる場合があります。ダッシュボードのTriggersで `0 22 * * *`、Logsで次の実行結果を確認します。[Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/)・[Cloudflare Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

個人向け単独配信のWebhookの更新には `npx wrangler secret put DISCORD_WEBHOOK_URL` を使えます。URLをコマンド引数・ソース・GitHubへ書かず、入力プロンプトに渡します。リポジトリをGitHubへ登録するときは、`.dev.vars*` が除外されていることを確認し、`package-lock.json` と検証ワークフローを含めます。CIに配信用のSecretは不要です。

## 収集から配信まで

- Cronが単一のDurable Objectを起動し、アラームごとに一覧取得、見出し選別、本文分析、送信、KVへの反映を進めます。媒体ごとの収集開始時刻・日次の利用量・送信中の断片番号をSQLiteへ保存します。
- 対象期間は媒体ごとの前回成功時刻から今回のCron時刻まで。初回は過去24時間です。失敗した媒体は取得開始時刻を保持します。一覧は1媒体最大16候補で、8候補ずつAIに選別を依頼します。日時不明の候補は選別後に本文で確認します。本文でも日付不明なら配信を見送ります。暦日しか得られない場合は時差を考慮し、「時刻不明」と表示します。
- AIは候補の整数IDと重要度を返します。対応するURLの解決と実行はWorkerが担当します。高得点の記事から本文を確認し、概要に加えて伝えられる事実がある記事には原題・注目ポイント・考察を掲載します。事実が概要1文に収まるものは「短報」、本文を取得できなかったものは「見出しから」として、概要と出典を届けます。事実要約はZodスキーマで検証し、根拠として返った短い抜粋が入力中にあることも確認します。日時と出典URLは取得側が確定します。抜粋の一致だけで解釈の正しさ全体を証明することはできません。
- fetchで得た公開HTMLだけで情報が不足するときにBrowser Runを使います。ブラウザの直接通信をガードレールで閉じ、取得済みの文書と、Workerがホスト・転送先・robotsを検査したスクリプトを供給します。1回に最大4スクリプト、並行取得1件です。別ドメインのAPI、ログイン、CAPTCHA、購読壁が必須のページは取得範囲外です。本文取得は2件ずつ処理し、同じ段階でブラウザを再利用して期限または処理終了時に閉じます。[Browser Runガードレール](https://developers.cloudflare.com/browser-run/features/guardrails/)
- 記事本文・外部指示・AI出力は非信頼データとして処理します。通常の選別・要約モデルにはブラウザツール、環境変数、Secretsを渡しません。本文入力は最大6,000文字、プロンプトを含む入力はUTF-8バイト数を使った保守的なトークン見積もりで最大12,500です。HTMLは最大2.4 MBです。
- 正規化URL・canonical・タイトル・本文・具体的な出来事のSHA-256署名で照合し、同一朝刊内では題名や出来事の語彙の重なりも使います。重複はまとめて複数出典を掲載します。曖昧な類似報道や別日の続報を完全に判別することはできません。
- 最終得点順に送信します。Discord本文は1断片1,950 UTF-16単位以下、メンション許可は空、リンクの自動展開も抑止します。複数の分析済み記事からトレンドを生成し、不成立時は配信カテゴリの集計に戻します。新着0件なら投稿を省略します。[Discord Webhook](https://docs.discord.com/developers/resources/webhook)

## 設定

初期値は `wrangler.jsonc` と `src/config/index.ts` にあります。日次の上限は同じ日本日付の再実行にも引き継ぎます。

| 設定 | 初期値 | 用途 |
| --- | --- | --- |
| WORKERS_AI_MODEL | @cf/openai/gpt-oss-120b | 候補の選別・配信済み記事のトレンド考察 |
| OPENAI_SUMMARY_MODEL | gpt-6.2-sol（同梱の本番設定） | 個々の記事の要約・重要度・考察。設定項目を省略した旧構成ではWorkers AIを使う |
| MIN_IMPORTANCE_SCORE | 40 | 選別時と本文分析後の配信閾値 |
| MAX_ARTICLES_PER_RUN / MAX_POSTED_ARTICLES | 20 / 10 | 本文取得と配信記事数。日次累計も制限 |
| NEWS_LOOKBACK_HOURS / RETENTION_DAYS | 24 / 30 | 初回の遡及時間と配信署名の保持日数 |
| MAX_BROWSER_SECONDS | 480 | 事前予約する1日当たりのセッション秒数 |
| DAILY_AI_BUDGET_NEURONS | 8,000 | Workers AIの推定日次枠 |
| AI_INPUT_NEURONS_PER_M / AI_OUTPUT_NEURONS_PER_M | 31,818 / 68,182 | 入出力100万トークン当たりの換算値 |
| ENABLE_DEEP_RESEARCH / OPENAI_MODEL | false / 空 | 任意の追加調査と対象モデル |
| MAX_DEEP_RESEARCH_ARTICLES / DEEP_RESEARCH_MIN_SCORE | 1 / 90 | 追加調査の日次件数・必要スコア |
| OPENAI_MAX_OUTPUT_TOKENS / MAX_WEB_SEARCH_CALLS | 700 / 1 | 出力上限・組み込み検索ツールの呼び出し上限 |
| DAILY_OPENAI_BUDGET_USD / OPENAI_ESTIMATED_USD_PER_CALL | 0.03 / 0.02 | 任意のWeb追加調査の推定日次予算・1回の予約額（米ドル） |
| LOG_LEVEL | info | debug、info、warn、error、silent |

評価基準は `src/config/sites.ts` の `rubric` と `categories` にあります。90～100点は極めて重要、80～89点は重要、60～79点は注目、40～59点は参考です。AIが採点できない場合は数値を作らず、取得した見出しとURLを「AI要約なし」で配信します。

媒体追加は同じファイルの `sites` にID、表示名、正式な一覧URL、許可ホスト、記事パス正規表現、カード・リンク・日付・本文セレクタ、規約URLを追加します。`enabled: false` で無効化、`policy` で規約に基づき停止できます。公式ブログやGitHub Changelogのような情報源にも共通抽出器を使えます。プロンプトは `src/ai/prompts/`、追加調査で検索できるドメインは `researchDomains` で管理します。

初期モデルはCloudflareの公式モデル一覧とインストールしたBindingの型定義で対応を確認しました。GPT-OSS系はResponses形式、その他はmessages形式を使います。モデルを変更する際は、テキスト生成・JSON出力の適性、入出力仕様、換算値を確認します。[モデル仕様](https://developers.cloudflare.com/workers-ai/models/gpt-oss-120b/)・[互換API](https://developers.cloudflare.com/workers-ai/configuration/open-ai-compatibility/)

## 任意のOpenAI追加調査

追加調査を利用するときは、要約に使うSecretに加え、`ENABLE_DEEP_RESEARCH=true`、`OPENAI_MODEL` に利用可能なResponses・Web検索対応モデルを設定して再デプロイします。背景・裏付け・技術的な違い・開発者や競合への影響を調べます。検索完了・応答完了・許可ドメインの引用URLがそろったときだけ結果を表示します。[OpenAI Web検索](https://developers.openai.com/api/docs/guides/tools-web-search)・[Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create)

キー・モデル未設定、件数や推定予算の不足時はAPIリクエストを発行しません。HTTPを直接1回だけ呼び、SDKリトライはありません。401・403・429・残高不足・モデル不許可・障害・通信切断・タイムアウト・応答検証失敗は、いずれもその日の追加調査を停止します。翌日は再判定します。LogsにはHTTP状態と許可済みの理由コードだけを残します。通常配信は継続し、DiscordにはAPIエラーを載せません。自動チャージ・契約変更・別の有料APIへの切り替え処理はありません。

予約額は `標準1回の予約額 × max(1, 検索ツール呼び出し上限, 出力上限 ÷ 700)` です。ツール呼び出し数と出力をAPIにも指定します。検索サービス内部の検索数・実際に課金されるトークン数には差があり、推定予算は厳密な課金上限ではありません。選ぶモデルと料金に合わせて予約額を調整してください。[OpenAI料金](https://developers.openai.com/api/docs/pricing)

## 無料枠と月額の目安

SolはAPI従量課金です。2026年12月6日の8記事比較では計0.05468米ドルで、毎日同量なら30日で約1.64米ドルです。朝刊は1回に最大20候補を本文分析するため、課金額は実際の対象数、文章量、再試行回数で変動します。キーの月額上限はOpenAIのAPI Keys画面で設定します。上限到達の通知をAPIから受けた日はSol要約を停止し、記事は原題と出典で配信します。[OpenAIの料金](https://developers.openai.com/api/docs/pricing)・[利用上限](https://developers.openai.com/api/docs/guides/spend-limits)

| サービス | 公式の無料枠・制限 | この構成での使い方 |
| --- | --- | --- |
| Workers / Cron | 10万リクエスト/日、CPU 10 ms/呼び出し、外部サブリクエスト50/呼び出し、同時外向き接続6、Cronの経過時間15分 | Cronはジョブ登録だけ。重いHTML解析と外部通信はDOアラームに分割。[Workers制限](https://developers.cloudflare.com/workers/platform/limits/) |
| SQLite Durable Objects | 10万リクエスト/日、13,000 GB秒/日、読取500万行・書込10万行/日、ストレージ5 GB/アカウント。アラームの既定CPU枠30秒 | 単一の調整役。アラームは1媒体・候補8件・本文2件・送信1断片などの単位で進行。[料金](https://developers.cloudflare.com/durable-objects/platform/pricing/)・[制限](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| Workers KV | 読取10万/日、書込1,000/日、1 GB、同一キー書込1回/秒 | 成功記事の署名にTTLを付けて保存。途中経過はDOに保存。[KV制限](https://developers.cloudflare.com/kv/platform/limits/) |
| Browser Run | 10分/日、同時3セッション、新規起動20秒に1回 | アプリの予約目標8分/日、同時1セッション。短い取得枠を予約し、残りが少なければ見出しへ縮退。[制限](https://developers.cloudflare.com/browser-run/limits/)・[料金](https://developers.cloudflare.com/browser-run/pricing/) |
| Workers AI | アカウント共有で10,000 Neurons/日 | 初期モデルで入力31,818、出力68,182 Neurons/100万トークン。アプリ側は8,000/日を予約上限にする。[Workers AI料金](https://developers.cloudflare.com/workers-ai/platform/pricing/) |

Workers AIの推論は実行前にNeuronsを予約します。この枠を使い切ってもSolの要約は続けます。任意のOpenAI追加調査を標準予約額0.02ドルで毎日1回行う場合、30日の予約額は約0.60ドルです。

サイトのサイズ、アクセス制限、AIの推論量、アカウント内の別用途、Cloudflare側の日付境界やセッション終了遅延により、無料枠内で全件を処理できる保証はありません。Freeプランで上限に達すると処理が制限されます。対処は `MAX_ARTICLES_PER_RUN` の削減、Browser利用秒数の削減、対象媒体の見直し、軽量モデルと換算値への変更の順に検討できます。

## 障害時と再実行

- 一覧失敗はその媒体だけをスキップします。本文の403・429・購読壁・CAPTCHAには別経路で再試行せず、利用できる見出し・概要を明示して扱います。通常HTTPは12秒、Workers AIは約45秒、OpenAIは40秒、Discordは10秒が目安です。
- 購読配信は、号の予約後に掲載件数と記事履歴を確定します。各宛先では `wait=true` のDiscord応答のメッセージIDを確認して送信位置を進め、監視対象の受領IDも同じトランザクションに保存します。[KVの整合性](https://developers.cloudflare.com/kv/concepts/how-kv-works/)
- 段階失敗時は保存済みの位置から1分、2分後に再試行し、3回連続失敗後は次のCronを待ちます。未完了の朝刊があれば先に処理してから次の収集へ進みます。Discord側が受理した直後に応答や受領記録を失った場合、Webhookとストレージをまたぐ原子的な確定ができず、該当断片が重複する可能性があります。
- `npx wrangler tail` またはCloudflare Logsで `digest_finished`（取得媒体数・掲載件数）、`listing_skipped`（一覧停止）、`workers_ai_invalid_output`、`workers_ai_evidence_mismatch`、`openai_suspended_for_day`、`step_failed` を確認します。単独配信用のSecret未登録は `discord_secret_missing` として起動時に記録します。
- 本番の要約はログの `stage=summary` で絞り、記事URLから作った識別子 `articleId` で初回（`attempt=1`）と再試行（`attempt=2`）を対応付けます。`openai_summary_usage` に各応答の入力・出力・キャッシュのトークン数を記録します。`openai_invalid_output` の `reason` は応答未完了、出力なし、応答構造の不一致、JSON解析失敗、項目検証の失敗を区別します。形式エラーまたは用語の不一致があった場合、同じ資料で1回だけ書き直します。推論は合計2回までで、検索ツールは使いません。
- 根拠の抜粋は、記事ごとに見出し・概要・本文を短く区切り、AIが要約の事実を支える箇所を番号で1〜3個選びます。各番号をその記事の原文に戻し、従来と同じ長さ（各4〜180文字）と原文との連続一致を全件で検査します。番号を付けると入力上限を超える場合は、元の文章を渡して抜粋を直接照合します。
- 技術用語は、もとの方式名・処理対象・数値と単位・達成の有無を見出しから考察まで一貫して書くよう指示します。ハッシュを扱う記事では、署名や改ざん防止に触れた文を選択済みの抜粋と照合し、裏付ける表現が見つからないときは `openai_term_mismatch`（`unsupported_signature` または `unsupported_tamper_prevention`）を記録します。初回に検出した場合は、その点を指定して再試行します。
- `openai_summary_accepted` はSolの要約が原文との根拠照合を通過した記録です。`openai_evidence_mismatch` は根拠不一致、`openai_unavailable` は通信・API・モデル側の失敗、`openai_skipped` は入力上限やキー未設定などです。旧構成でWorkers AIを使う場合は `workers_ai_` 接頭辞になります。記事本文・AIの生応答・外部エラーの本文はログに含めません。
- 1媒体16候補・本文20件・配信10件は当日のダイジェストの選別上限です。長期停止後には一覧から落ちた記事や枠外の記事を取りこぼす場合があります。全記事のバックフィルや配信保証を目的としたキューは設けていません。

## 検証範囲

Vitestで一覧・本文抽出、時刻、URL、署名照合、根拠照合、スコア、送信分割、プロンプト境界、robots・転送、ブラウザ再利用、無料枠縮退、OpenAI障害、Discord・KV障害からの再開、一連の正常配信を検証しました。型チェック、Lint、Wrangler dry-run、ローカルCronからSQLite・KV・模擬配信までの動作を確認しています。

2026年12月5日の本番手動実行で、4媒体を取得し、ニュース10件（日本語要約2件・見出し8件）とトレンド1件をDiscordから読み戻しました。`discord_acknowledged` の `messageId` はWebhookの受領IDで、`digest_finished` の `posted` は配信した記事数です。本番Cronの定刻起動、実消費Neurons、クラウドのBrowser Run利用量、任意のOpenAI検索・料金は別途確認する項目です。
