# 更新の手順（draw.io・npm パッケージ・Node.js・AI モデル）

このアプリは draw.io の**内部の関数**を使ってリアルタイム同期と AI の機能を作っています（公開 API ではないため、draw.io のリリースごとに変わる可能性があります）。また draw.io には格納型 XSS などの脆弱性が見つかることがあり、同時編集では細工した図形が全員に即座に届きます。**「定期的に確認する → 試す → テストが通ったら上げる」**を繰り返す前提です。

## 1. 確認する（月 1 回と、セキュリティ情報が出たとき）

```
npm run check-updates            # 報告
npm run check-updates -- --json  # 同じ内容を JSON で（定期実行・通知用）
```

| 見るもの | 取得元 |
|---|---|
| draw.io の新しいリリース | GitHub API（jgraph/drawio の Releases） |
| 使っている draw.io に該当するセキュリティ勧告 | GitHub API（jgraph/drawio の Security Advisories）。影響範囲（`<= 32.6.8` など）と今の版を比べ、該当なら `[該当]`、範囲を読めなければ `[要確認]` |
| npm パッケージの更新と脆弱性 | `npm outdated` / `npm audit` |
| Docker イメージの Node.js の系列と最新 LTS | nodejs.org |
| ずれ | `DRAWIO_VERSION`・`drawio-webapp`・AI 図形カタログの版が揃っているか |

終了コード：`0` 対応不要／`1` 更新あり／`2` セキュリティ対応が必要（今の draw.io に該当する勧告、または `npm audit` で脆弱性あり）／`3` 一部を確認できなかった（ネットワーク、GitHub の回数制限など）。GitHub の未認証の上限は 1 時間 60 回なので、頻繁に回すなら `GITHUB_TOKEN` を設定します。送るのは公開情報の取得要求だけで、このリポジトリの情報は送りません。

定期実行の例（cron。結果が 0 以外ならメールなどで通知）：

```
0 9 * * 1  cd /path/to/drawio-collab-poc && npm run -s check-updates > /tmp/check-updates.txt || mail -s "drawio-collab: 更新あり" admin@example.com < /tmp/check-updates.txt
```

GitHub では次の 2 つが自動で動きます。

- `.github/workflows/check-updates.yml`：毎週月曜 9:00（日本時間）に `npm run check-updates` を流し、終了コードが `2`（セキュリティ対応が必要）のときだけ失敗します。失敗すると GitHub から通知が届きます。一覧は実行結果の Summary に出ます。Actions 画面の「Run workflow」で今すぐ流すこともできます
- `.github/dependabot.yml`：npm・Docker の土台イメージ・GitHub Actions の更新 PR を毎週作ります。新しい版は公開から 14 日待ちます（3 章）。draw.io 本体は対象外なので、上の確認で気づいたら 2 章の手順で上げます

脆弱性の修正 PR を待たずに受け取るには、リポジトリの Settings → Code security で Dependabot alerts と Dependabot security updates を有効にします（リポジトリの持ち主の操作）。

## 2. draw.io を上げる

バージョンの指定は**リポジトリ直下の `DRAWIO_VERSION` の 1 か所だけ**です。取得スクリプト・Dockerfile・docker compose・テストはすべてここを読みます（ほかの場所に版を書くと単体テストが落ちます）。

```
npm run upgrade-drawio -- v32.8.0 --try      # 試すだけ（最後に必ず元へ戻す）
npm run upgrade-drawio -- v32.8.0            # 上げる（全テスト合格なら残す。失敗なら自動で元へ戻す）
npm run upgrade-drawio -- --restore          # 途中で止まった実行の後始末
```

中でやること：

1. タグが jgraph/drawio にあるか確認
2. 今の `drawio-webapp`・`server/ai/shapes.json`・`DRAWIO_VERSION` を退避
3. 新しい draw.io を取得（`npm run fetch-drawio`。取得したコミットを `drawio-webapp/DRAWIO_COMMIT.txt` に記録）
4. AI の図形カタログを作り直し（`npm run build-shapes`。Chrome が必要）、図形の増減を表示
5. 単体テスト → `00-drawio-api`（使っている draw.io 内部の関数が今もあるかを名前つきで確認）→ E2E 全部
6. 全部合格なら新しい版を残し、だめなら元に戻す。ログは `upgrade-logs/`

上げたあと：

1. リリースノートを読む（表示される URL）
2. `git diff` で `DRAWIO_VERSION` と `server/ai/shapes.json` を確認してコミット
3. Docker イメージを作り直して配備。古い draw.io を開いたままのタブには「再読み込みしてください」と出ます（版の混在で共有状態が壊れるのを防ぐため）

テストが落ちたとき：

- `00-drawio-api` が落ちた → なくなった・型が変わった内部の関数の名前が出ます。`public/collab-client.js` / `collab-ai.js` / `scripts/build-shapes.mjs` を新しい draw.io に合わせて直すか、その版は見送ります
- ほかの E2E が落ちた → 動作が変わっています（パッチの適用、差分の形式、UI など）。ログと `test-results/` のスクリーンショットで確認します
- 直したら、`00-drawio-api.spec.mjs` の一覧も合わせて更新します

コミットまで固定したい場合（取得したタグが付け替えられていないかを確かめる）：`DRAWIO_COMMIT=<sha> npm run fetch-drawio`、Docker なら `--build-arg DRAWIO_COMMIT=<sha>`。違うコミットなら取得を止めます。

## 3. npm パッケージを上げる

`package-lock.json` で版を固定しています。`npm run check-updates` に出たら：

| 種類 | 手順 |
|---|---|
| 脆弱性（`npm audit`） | `npm audit fix`（範囲内の修正版）。範囲外なら package.json の指定を上げる。そのあと `npm run test:unit` と `npm test` |
| `ws`（同期の通信） | 上げたら `npm test` 全部 |
| `@anthropic-ai/sdk` / `@anthropic-ai/bedrock-sdk`（AI） | 上げたら `npm run test:unit`（偽のサーバーでリクエストの形を確認）と `npx playwright test 12-ai`。メジャー更新は変更点を読む。できれば実機で 1 回試す |
| `fflate`（Office ファイルの展開） | 上げたら `npm run test:unit` |
| `@playwright/test`（テスト用） | `package.json` で版を固定。上げたら `npm test` 全部。テストはこの PC の Chrome（自動更新される）で動くので、Chrome の更新でテストの結果が変わることがあります |

新しい版は公開から 2 週間ほど待ってから入れると、取り下げや乗っ取られた版を避けやすくなります（脆弱性の修正は除く）。

## 3.5 Office の変換コンテナ（Gotenberg）

`docker-compose.yml` と `deploy/ecs/task-definition.json` で `gotenberg/gotenberg:9.9.3` に固定している（中身は LibreOffice。外から来た Office ファイルを解析するので、脆弱性の修正には追従する）。新しい版は [GitHub の Releases](https://github.com/gotenberg/gotenberg/releases) で確認し、公開から 2 週間ほど待ってから、2 つのファイルの版を書き換えて `npm run test:unit`（変換の契約テスト）と、Office を添付した AI の依頼を 1 回試す。

## 4. Node.js（Docker イメージ）

Dockerfile は `node:22-alpine` です。イメージを作り直すたびに、22 系の最新（セキュリティ修正を含む）が入ります。系列を上げる（例：24 や 26 の LTS へ）ときは、Dockerfile の `FROM` を変えて `npm test` と Docker の E2E（TESTING.md「Docker で E2E」）を流します。22 系のサポートは 2027 年 4 月までです。

## 5. AI のモデル

既定のモデル名は `server/ai/anthropic.mjs`（Claude API は `claude-sonnet-5-5`、Bedrock は `anthropic.claude-sonnet-5-5`）、運用では環境変数 `AI_MODEL` で決めます。モデルは提供終了になることがあるので、Anthropic・AWS からの提供終了のお知らせを見たら `AI_MODEL` を変え、実機で数件試します（提案の品質はモデルで変わります）。Bedrock では、使えるモデルがアカウントごとに違うことがあります（AI.md「モデルごとの確認状況」）。

## 6. 図形カタログだけを作り直す

`npm run build-shapes`。draw.io の版が変わると、サーバーの起動時に「AI shape catalog is from draw.io …」と警告し、単体テストも落ちます。
