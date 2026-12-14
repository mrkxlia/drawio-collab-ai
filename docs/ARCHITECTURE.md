# 仕組み

今どう動いているかの説明です。なぜそうしたか・何を捨てたかは [ADR](adr/README.md)、AI 部分の設計は [AI-DESIGN.md](AI-DESIGN.md) にあります。

## 全体像

```
ブラウザ（room.html）
 └─ iframe: draw.io（embed モード、同一オリジン）
     └─ collab-client.js  … Draw.loadPlugin で EditorUi を取得
          │  ui.diffPages() でローカル変更を差分化
          │  ui.patchPages() / file.patch() でリモート差分を適用
          ▼ WebSocket /rt
server.mjs … ルームごとに op に連番を振って全員に中継
             スナップショットを data/<room>.drawio に保存
```

## 整合性モデル

サーバーは図を解釈せず、op に連番を振るだけです。各クライアントは「確定状態（全 op を連番順に適用したもの）」を持ち、画面には確定状態と自分の未確定 op を重ねて表示します。全員が同じ op を同じ順で同じ状態に適用するので、未確定 op がなくなった時点で全員の図が一致します。同じ属性を同時に変えた場合は、後に連番が付いた方が勝ちます。

スタイルだけは例外で、op に「変更前のスタイル」を添えて送り、適用時にその後スタイルが変わっていたら「この op が変えたキーだけ」を反映します（3 方向マージ）。どのクライアントも同じ確定状態に同じ op を当てるので、マージ結果も全員で一致します。

文書は「ページ」と「ファイル全体の属性（変数 `vars`、ページグループ表示 `pageGroups`）」からなり、属性は draw.io 自身のリアルタイム同期と同じく差分の `f`（`EditorUi.DIFF_FILE`）で運びます。

## 競合の扱い

削除と編集の競合は「削除が勝つ」です（全員で同じ結果になる）。自分の未確定の変更が他の人の削除で消えたときは、消える直前の図形を手元に控えておき、通知と「元に戻す」（普通の編集として全員に反映）を出します。

## 大きな図を速くする工夫

編集のたびに図全体を比べたり複製したりすると遅いので、変わった図形だけを比べて送り、届いた差分はそのまま画面に当てます。自分の未確定の変更と順番が関係する場合だけ、確定状態から作り直します。見落としがないかは、手が止まったときに図全体で点検します（[ADR 0025](adr/0025-large-diagrams.md)）。

大きなページを開くときは、先に編集できるようにして、図形は見えているところから少しずつ描きます（[ADR 0026](adr/0026-open-large-pages.md)）。

## 永続化

サーバーは連番を振った op を `DATA_DIR/oplog/<room>.jsonl` に追記し（中継は待たない）、スナップショットを保存できた時点でそれ以前の op をログから消します。起動時は「保存済みスナップショット＋その後の op」から部屋を復元するので、連番も続きから振られ、再接続したクライアントは差分だけを受け取ります。

## 不一致の検出

各クライアントは操作が落ち着いたとき、確定状態のハッシュをサーバーに送ります。同じ連番でハッシュが食い違ったクライアントには、サーバーが再同期を指示します（確定状態を捨ててサーバーから取り直し、未確定の自分の op は送り直す）。リモート差分の適用に失敗したときも同じく再同期します。

draw.io の差分・パッチ関数（`diffPages` / `patchPages`）は、draw.io 自身のリアルタイム同期で使われているものをそのまま使っています。

## ファイルの役割

### 同期サーバー

| ファイル | 役割 |
|---|---|
| `server/server.mjs` | 静的配信（gzip・ETag・CSP・COOP、圧縮しないものはストリーム）、WebSocket（Origin 検査・版の検査・人数上限・部屋の数の上限）、ALB の認証ヘッダー検証、テスト用フック |
| `server/validate.mjs` | 受信メッセージの検証と流量制限 |
| `server/rooms.mjs` | ルーム：連番付与、中継、再接続用の op 保持、重複 op の排除、スナップショット、状態ハッシュの多数決。全部屋の上限（未保存の編集は 1 人ごとにも・送信待ち・スナップショット）と、編集者の枠 |
| `server/storage.mjs` | 保存先：ファイル（既定）／S3 |
| `server/persist.mjs` | op ログ（クラッシュ復旧）と版の履歴（自動・名前付き、間引き） |
| `server/quota.mjs` | 保存量の上限：保存されている部屋の数・保存量・1 人が 1 時間に作る新しい部屋の数（超えたら新しい部屋だけを断る） |
| `server/access.mjs` | 共有リンク（HMAC の鍵で役割を決める。DB 不要） |
| `server/alb.mjs` | ALB の認証（`x-amzn-oidc-data` の署名・署名者・期限を確かめてから名前を使う） |
| `server/ai/logfiles.mjs` | 増え続けるファイルの整理：部屋の AI チャットの書き直し、古い監査ログの削除 |

### AI（サーバー）

| ファイル | 役割 |
|---|---|
| `server/ai/index.mjs` | AI の窓口：ツールを使うモデルの呼び出しを回し（最大 8 回）、依頼者へストリーミング（SSE）、部屋への共有（WebSocket）、チャット保存、監査ログ |
| `server/ai/anthropic.mjs` / `openai-compat.mjs` / `responses.mjs` / `mock.mjs` | モデルの接続先：Claude API・Bedrock・Foundry の Claude（公式 SDK）／OpenAI 互換（fetch）／Foundry の GPT（Responses API、fetch）／テスト用の台本 |
| `server/ai/tools.mjs` / `prompt.mjs` / `shapes.mjs` / `shapes.json` | ツール定義と引数の検査（スタイル・ラベル・ID・件数）、システムプロンプト、図形カタログと検索 |
| `server/ai/layout.mjs` / `custom.mjs` | 提案の配置の点検（重なり・はみ出し）／管理者と部屋の指示、定型の依頼 |
| `server/ai/office.mjs` | Office → PDF の変換コンテナ（Gotenberg）とのやり取り |
| `server/ai/documents.mjs` / `pdf.mjs` | PDF の読み方（全ページの文字、スキャンの判定、`view_pages` の道具）／PDF.js での文字の抽出とページの画像化 |
| `server/ai/limits.mjs` | AI の 1 日の利用上限（全体と 1 人ごと） |
| `server/ai/pricing.mjs` / `converse.mjs` | 料金の見積もり（Claude の単価の表と `AI_PRICE`）／Bedrock の Converse API（Claude 以外のモデル） |
| `server/ai/attachments.mjs` | 添付した資料を AI に渡す形にする（画像・PDF はそのまま、Word / PowerPoint / Excel は文字と図形の位置に、テキストはそのまま。種類はファイルの中身で判定） |
| `server/ai/sandbox.mjs` | 添付の解析を使い捨ての子プロセスで行う（時間・常駐メモリ・同時件数の上限） |

### ブラウザ

| ファイル | 役割 |
|---|---|
| `public/collab-client.js` | draw.io 内で動く同期・プレゼンス処理（同じオリジンの部屋のページの iframe の中でだけ動く） |
| `public/PreConfig.js` / `PostConfig.js` | draw.io の設定ファイルを差し替え（エクスポートサーバー無効化、リンク先を自サーバーに、同期クライアント読み込み） |
| `public/room.html` / `room.js` / `app.css` | 埋め込み親ページ（接続状態、参加者と追従、共有、版の履歴、通知、ダウンロード） |
| `public/index.html` / `lobby.js` | 入口（ルームを開く／新しい図を作成） |
| `public/collab-ai.js` | draw.io 内：AI に渡す図の簡約表記（短い ID）、提案のプレビュー、全員の画面での枠表示、承認後の適用（同時編集との突き合わせ）、提案の線の自動配線と「線を整える」 |
| `public/collab-lazy.js` | 大きなページを開くとき、図形を少しずつ描く（先に編集できるようにする） |
| `public/collab-route.js` | 線の自動配線：図形と他の線を避ける直交の経路（格子上の A*）。draw.io に依存しない関数で、単体テスト `server/route.test.mjs` |

### スクリプト・配備

| ファイル | 役割 |
|---|---|
| `scripts/build-shapes.mjs` | draw.io のサイドバーから図形カタログを作る |
| `DRAWIO_VERSION` | 使う draw.io の版（ここ 1 か所だけ。取得スクリプト・Dockerfile・テストが読む） |
| `scripts/fetch-drawio.mjs` / `upgrade-drawio.mjs` / `check-updates.mjs` / `drawio-version.mjs` | draw.io の取得／版の移行（取得→カタログ→テスト→残すか戻す）／更新と脆弱性の確認／版の読み取りと比較。手順は [docs/UPGRADE.md](UPGRADE.md) |
| `deploy/ecs/` | ECS Fargate のタスク定義とタスクロールの権限のひな形（docs/DEPLOY.md） |
| `scripts/ai-usage.mjs` | 監査ログから AI の利用量と料金を集計（`npm run ai-usage`） |

### テスト

| ファイル | 役割 |
|---|---|
| `tests/e2e/*.spec.mjs` | 複数人 E2E テスト |
| `server/storage.test.mjs` | 保存先の単体テスト（偽の S3 で図と版の履歴） |
| `server/review-fixes.test.mjs` | コードレビュー（2026-12-07）で直した点の単体テスト（保存先が読めない部屋、保存の同時実行、細工した Office ファイル・PDF、入れ子の循環、閲覧者の照合、溜められる編集と版の上限） |
| `server/ai/ai.test.mjs` / `layout.test.mjs` | AI 部分の単体テスト（`npm run test:unit`。モデルの接続部分は偽のサーバーで検査）／配置の点検と指示・定型 |
| `tests/fixtures/ai/` | 添付のテストに使う資料（pptx・docx・xlsx と、LibreOffice で変換した PDF・PNG・pptx）。`make.py` で作り直せます |

## 既知の制限

- 不一致の判定は同じ連番で報告されたハッシュの多数決です。2 人だけで食い違ったときは先に報告した側が正とされるので、先に報告したクライアントが壊れていると正常な側が再同期されます
- 大きな図の 1 操作の反映は、図形 1,500 個で約 60 ms、4,500 個で約 110〜140 ms です（[ADR 0025](adr/0025-large-diagrams.md)）。同時の追加や削除が重なったときは図全体を作り直すので、これより遅くなります
- 画像の別保存は未実装です（[ADR 0018](adr/0018-images.md)）
- 同時に「削除」と「編集」が起きると削除が勝ちます。消えた側には通知と「元に戻す」が出ますが、自動では復活しません（draw.io 本体は編集側を自動で復活させる設計）。復元できるのは今表示しているページの図形だけです（他のページでは通知のみ）
- 版の「プレビュー」はありません（ダウンロードして開くか、戻してから Ctrl+Z）
- 元に戻す（Ctrl+Z）の履歴は draw.io の `DrawioFile.patch` と同じく他の人の変更をまたいで保持されますが、絡んだときの挙動は詰めていません
- テキスト編集中やドラッグ中に他の人の変更が届いたときの操作感は、目視確認が不十分です
- 同じ図形の同じスタイルキーを 2 人が同時に変えると後勝ちです（別のキーならマージされます）。ラベルや座標は属性単位で後勝ちです
- 画像の埋め込み（大きな data URI）は op が大きくなります。WebSocket の上限は 8 MB です。これを超える変更はブラウザが送らずに取り消し、利用者に知らせます。図全体（スナップショット）は 8 MB を超えると分けて送り、64 MB まで保存できます。保存できないまま未保存の編集が 1 部屋 100 MB に達すると、保存できるまで部屋は閲覧専用になります（ADR 0025 追記）
- サーバーは既定で IPv4（`HOST=0.0.0.0`）だけで待ち受けます。IPv6 でも受けるなら `HOST=::` にしてください（Alpine のコンテナ内では `localhost` が `::1` になるので、ヘルスチェックは `127.0.0.1` 宛てにしています）
