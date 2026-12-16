# 参加のしかた

不具合の報告・要望・プルリクエストを歓迎します。英語でもかまいません（Issues and pull requests in English are welcome）。

## 不具合を報告する

[Issues](https://github.com/mrkxlia/drawio-collab-ai/issues) に、次を書いてください。

- 何をしたら、何が起きたか（期待したこと）
- draw.io の版（リポジトリ直下の `DRAWIO_VERSION`）、ブラウザ、動かし方（Docker・Node.js・ECS など）
- 同時編集の不具合なら、何人で、どんな操作を同時にしたか

脆弱性は公開の Issue に書かず、[SECURITY.md](SECURITY.md) の方法で知らせてください。

## 手元で動かす

Node.js 22.13 以上と git が要ります。

```bash
npm install
npm run fetch-drawio      # DRAWIO_VERSION の draw.io を取得（約 140MB）
npm start                 # http://localhost:8080
```

## テスト

```bash
npm run test:unit         # 単体テスト（ブラウザ不要）
npx playwright install chromium   # 初回だけ（Google Chrome が入っていれば不要）
npm test                  # E2E（既定は Google Chrome。PW_CHANNEL= で Playwright の Chromium）
```

プルリクエストでは GitHub Actions が単体テスト・E2E・AI の図形カタログの確認を流します。内容は [docs/TESTING.md](docs/TESTING.md)。

同時編集に関わる変更は、2 人以上のブラウザで全員の図が一致することを E2E で確かめてください（`tests/e2e/helpers.mjs` の `expectConverged`）。draw.io の内部の関数を新しく使うときは、`tests/e2e/00-drawio-api.spec.mjs` の一覧にも足します。版を上げたときに、なくなった関数を名前で示すためです。

## 変更の進め方

- 1 つのプルリクエストには 1 つの目的だけを入れてください。説明には、変更前（Before）と変更後（After）を、使う人から見た言葉で書きます
- 設計の判断（方式を選んだ、何かを捨てた）は [docs/adr/](docs/adr/README.md) に ADR として残します。採用済みの ADR は書き換えず、新しい番号を足すか、末尾に「追記」を足します
- draw.io の版は `DRAWIO_VERSION` の 1 か所だけで決めます。上げるときは `npm run upgrade-drawio -- <tag>`（[docs/UPGRADE.md](docs/UPGRADE.md)）
- 画面の文言は日本語です。新しい環境変数は [docs/CONFIGURATION.md](docs/CONFIGURATION.md) に書きます

## ライセンス

送っていただいた変更は、このリポジトリと同じ [Apache License 2.0](LICENSE) で公開されます。
