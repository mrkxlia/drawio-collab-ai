# drawio-collab-ai

セルフホストできる draw.io に、**リアルタイム共同編集**と **AI アシスタント**を付けたものです。

![2 人で AWS 構成図を編集している画面](docs/images/screenshot.png)

- draw.io 本体は無改造で、draw.io 社のクラウドは使いません
- サーバーは Node.js 1 プロセス。データベースは不要です
- AI は Claude・Amazon Bedrock・Azure Foundry（Claude と GPT）・OpenAI・Gemini・Ollama などから選べます（使わなくても動きます）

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

Caddy を使った設定例は [docs/DEPLOY.md](docs/DEPLOY.md#外部に公開する) にあります。AWS なら、ALB（HTTPS）＋Cognito のログイン＋ECS Fargate＋S3 を 1 つの CloudFormation スタックで作れます（[docs/DEPLOY.md](docs/DEPLOY.md#aws-に一式で配備するcloudformation)）。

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

## ライセンス

[Apache License 2.0](LICENSE)。draw.io 本体（[jgraph/drawio](https://github.com/jgraph/drawio)、Apache License 2.0）はリポジトリに含めず、ビルド時に取得します。同期方式は codedbyandre/drawio-collaborative（MIT）を参考にしましたが、コードは独自に書いています。
