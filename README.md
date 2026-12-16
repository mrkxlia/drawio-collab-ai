# drawio-collab-ai

セルフホストできる draw.io に、**リアルタイム共同編集**と **AI アシスタント**を付けたものです。

![2 人で AWS 構成図を編集している画面](docs/images/screenshot.png)

- draw.io 本体は無改造で、draw.io 社のクラウドは使いません
- サーバーは Node.js 1 プロセス。データベースは不要です
- AI は Claude・Amazon Bedrock・Azure Foundry（Claude と GPT）・OpenAI・Gemini・Ollama などから選べます（使わなくても動きます）

*English: a self-hosted [draw.io](https://github.com/jgraph/drawio) with real-time co-editing and an optional AI assistant. The unmodified draw.io runs in an iframe; a small Node.js server relays edits (no database). Quick start: `docker compose up -d --build`, then open http://localhost:8080. The documentation is in Japanese; see [In English](#in-english) below.*

> **PoC（試作）です。** 既定ではログインがなく、アドレスを知っている人は誰でも編集できます。インターネットに出す前に[外部に公開する](#外部に公開する)を読んでください。

## できること

**一緒に編集する**
- 図形・ページ・スタイルが即座に同期。同じ図形の色と線幅を別の人が変えても、両方残ります
- 他の人のカーソルと選択が見え、名前をクリックするとその人の画面に追従します
- 版の履歴（自動と名前付き）から、いつでも戻せます
- 編集用と閲覧用の共有リンク（`ACCESS_MODE=link`）

**AI に頼む**
- 「ALB の後ろに EC2 を 2 台追加して」と頼むと変更を提案。**確認して「適用する」まで図は変わりません**
- PowerPoint・PDF・画像・Word・Excel から図を起こせます
- 線が図形や他の線と重ならないように自動で引き直します（手で描いた図にも「線を整える」で使えます）
- 会議の進行役：目的を渡すと、付箋の整理から決定事項のまとめまで進めます

AI の使い方は [docs/AI.md](docs/AI.md) にあります。

## こんな人向け

- 社内の構成図（AWS・Azure・ネットワーク）やアプリの設計図を、**何人かで同時に描きたい**
- draw.io は使い慣れているが、**図を外のクラウドに置けない**（draw.io の公式版は、自分で立てても同時編集ができません）
- Confluence や Visio を入れるほどではない、またはライセンスを増やしたくない

向いていないこと：何百人が同じ図を開く使い方（サーバー 1 台で動かすため。[既知の制限](docs/ARCHITECTURE.md#既知の制限)）、ログインや権限の管理をアプリ自身でしたい場合（前段の ALB・Caddy などで付けます）。

## 仕組み

```mermaid
flowchart LR
  subgraph browser[ブラウザ（1 人ずつ）]
    room[部屋の画面] --- drawio[draw.io（無改造、iframe）]
    drawio --- plugin[同期のプラグイン]
  end
  plugin <-- WebSocket（編集の差分） --> server[Node.js サーバー<br>1 プロセス・DB なし]
  server --> storage[(図の保存<br>ファイル または S3)]
  server -. 使うときだけ .-> ai[AI<br>Claude・Bedrock など]
```

サーバーは図の中身を解釈せず、届いた編集に番号を振って全員に配るだけです。全員が同じ順に当てるので、全員の図が一致します。詳しくは [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 始め方

### Docker で動かす（おすすめ）

必要なのは Docker（Compose 付き）だけです。Node.js を入れる必要はありません。

```bash
git clone https://github.com/mrkxlia/drawio-collab-ai.git
cd drawio-collab-ai
docker compose up -d --build
```

http://localhost:8080 を開き、ルーム名と表示名を入れます。別のブラウザで同じルームを開くと、同時に編集できます。

初回は、draw.io（約 140MB）と Office の変換コンテナ（約 2.2GB）を取得します。変換コンテナが不要なら `docker compose up -d --build --no-deps drawio-collab` で起動します。

### Docker を使わずに動かす

Docker を使う人には不要な手順です。Node.js 22.13 以上と git が必要です。

```bash
npm install
npm run fetch-drawio
npm start
```

### AI を有効にする

`docker-compose.yml` と同じ場所に `.env` を作り、`docker compose up -d` をやり直します。

```
ANTHROPIC_API_KEY=sk-ant-...
```

Docker を使わないときは、環境変数として渡します。Azure Foundry や Bedrock など、他の接続先は [docs/AI.md](docs/AI.md#使い始める) を見てください。

## 外部に公開する

Docker で動かして、外部に公開できます。ただし、**8080 番ポートをそのままインターネットに出さないでください**。アプリ自身には HTTPS もログインもありません。

| 使う範囲 | 必要なもの |
|---|---|
| 自分の PC・信頼できる社内 LAN | そのままで可 |
| インターネット | 前段に HTTPS とログイン（Caddy など）＋ `ACCESS_MODE=link` |

共有リンク方式（`ACCESS_MODE=link`）だけでは足りません。入口の画面に届く人は誰でも新しい部屋を作れ、そこで AI を使えるため、**AI の料金を他人に使われます**（1 日の上限は既定で全体 $10）。

Caddy を使った設定例は [docs/DEPLOY.md](docs/DEPLOY.md#外部に公開する) にあります。

## 文書

| 知りたいこと | 文書 |
|---|---|
| AI の使い方・接続先・料金 | [docs/AI.md](docs/AI.md) |
| 環境変数の一覧 | [docs/CONFIGURATION.md](docs/CONFIGURATION.md) |
| 配備、外部公開、S3、ECS、本番化に必要なこと | [docs/DEPLOY.md](docs/DEPLOY.md) |
| draw.io や依存パッケージの更新 | [docs/UPGRADE.md](docs/UPGRADE.md) |
| 仕組み、ファイルの役割、既知の制限 | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| テストの流し方と内容 | [docs/TESTING.md](docs/TESTING.md) |
| Copilot Notebooks の資料から図を作る、MCP を使うか | [docs/COPILOT-NOTEBOOK.md](docs/COPILOT-NOTEBOOK.md) |
| 設計判断の理由 | [docs/adr/](docs/adr/README.md) |
| レビューの指摘と対応状況 | [docs/REVIEW.md](docs/REVIEW.md) |

## 主な制限

- サーバーは 1 台だけで動かします（複数台には未対応）
- 大きな図では、部屋に入るのに時間がかかります（図形 4,500 個で、編集できるまで約 3.6 秒、全部描き終わるまで約 8 秒）
- AI の 1 日の利用上限（既定は全体 $10・1 人 $3）は、料金の見積もりで数える目安です

詳しくは[既知の制限](docs/ARCHITECTURE.md#既知の制限)と[本番化に必要なこと](docs/DEPLOY.md#本番化に必要なこと)を見てください。

## 参加する

不具合の報告・要望は [Issues](https://github.com/mrkxlia/drawio-collab-ai/issues) へ。コードの変更は [CONTRIBUTING.md](CONTRIBUTING.md)、脆弱性の報告は [SECURITY.md](SECURITY.md)（公開の Issue には書かないでください）を見てください。

## ライセンス

[Apache License 2.0](LICENSE)。draw.io 本体（[jgraph/drawio](https://github.com/jgraph/drawio)、Apache License 2.0）はリポジトリに含めず、ビルド時に取得します。同期方式は codedbyandre/drawio-collaborative（MIT）を参考にしましたが、コードは独自に書いています。

## In English

drawio-collab-ai adds **real-time co-editing** and an **AI assistant** to a self-hosted draw.io.

- **draw.io stays unmodified** and runs in an iframe; nothing is sent to draw.io's cloud. A plugin diffs and patches pages with draw.io's own functions.
- **One small Node.js process, no database.** The server numbers each edit and relays it, so every browser applies the same edits in the same order and converges. Diagrams are saved to files or S3.
- **Co-editing:** live cursors and selections, follow another user, per-key style merge, version history, edit/view share links (`ACCESS_MODE=link`).
- **AI (optional):** Claude, Amazon Bedrock, Azure Foundry, OpenAI-compatible APIs, Gemini, Ollama. The AI proposes changes, and the diagram changes only when a person presses Apply. It can read PowerPoint, PDF, images, Word and Excel, and route edges around shapes.

Quick start (Docker Compose):

```bash
git clone https://github.com/mrkxlia/drawio-collab-ai.git
cd drawio-collab-ai
docker compose up -d --build
# open http://localhost:8080
```

To enable the AI, put `ANTHROPIC_API_KEY=sk-ant-...` in a `.env` file next to `docker-compose.yml` and run `docker compose up -d` again.

**Do not expose port 8080 to the internet as is.** The app has no HTTPS and no login of its own; put a reverse proxy with HTTPS and a login in front (Caddy, or an AWS ALB with Cognito), as described in [docs/DEPLOY.md](docs/DEPLOY.md).

The documentation and the UI are in Japanese for now. Issues and pull requests in English are welcome. License: [Apache 2.0](LICENSE).

