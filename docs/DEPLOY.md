# 配備（Docker と ECS Fargate）

方針（[ADR 0020](adr/0020-runtime.md)）：**まず Docker（ホスト 1 台）で動かし、ECS Fargate でも動くように準備しておく**。図の保存先は Docker ホストのローカルと S3 を切り替えられる（[ADR 0006](adr/0006-persistence.md)）。

> **2026-12-06 に AWS（東京）で試した**：S3 の保存先と、ECS Fargate へのこのひな形での配備（ALB と Cognito なし、公開 IP で 1 か所からだけ接続できる構成）。結果は末尾の「実地の確認」。ALB・Cognito・HTTPS を通した確認はまだ。

## 前提となる制約（どちらでも同じ）

- **1 プロセス（1 コンテナ、1 タスク）で動かす。** 部屋の状態（同期の連番・接続中の人）はプロセスのメモリにある。2 つ以上動かすと、同じ部屋の人が別のプロセスにつながり、図が分かれる。複数台にするには、部屋ごとに同じプロセスへ振り分ける仕組みか Redis などが要る（未対応）
- **配備（更新）のときは、古いものを止めてから新しいものを起動する。** 同時に 2 つ動く時間を作らない。ECS Fargate の実測では止まるのは約 1 分半（古いタスクの停止から新しいタスクが正常になるまで 88 秒）。ブラウザは自動で再接続し、draw.io の版が変わっていれば再読み込みを促す
- 停止の合図（SIGTERM）を受けると、開いている部屋の図を保存してから終了する。停止までの猶予は 30 秒あればよい

## 保存先

| 何を | `STORAGE=file`（既定、Docker ホストのローカル） | `STORAGE=s3` |
|---|---|---|
| 図（部屋ごとの最新） | `DATA_DIR/<部屋>.drawio` | `s3://<S3_BUCKET>/<S3_PREFIX>diagrams/<部屋>.drawio` |
| 版の履歴 | `DATA_DIR/history/<部屋>/` | `s3://<S3_BUCKET>/<S3_PREFIX>history/<部屋>/` |
| 同期の op ログ（保存前の編集の復旧用） | `DATA_DIR/oplog/` | `DATA_DIR/oplog/`（ローカル） |
| AI のチャット・進行・部屋の指示・監査ログ | `DATA_DIR/ai/`（`chat/`・`sessions/`・`instructions/`）・`DATA_DIR/audit/` | 同左（ローカル）。`AI_AUDIT_STDOUT=1` で監査ログを標準出力にも書く |
| 管理者の AI への指示・定型の依頼 | `AI_INSTRUCTIONS_FILE`・`AI_PRESETS_FILE` のファイル（イメージに入れるか、ボリュームでマウント） | 同左。Fargate ではイメージに入れるか、`AI_INSTRUCTIONS` に直接書く |
| 共有リンクの鍵（`ROOM_SECRET` 未設定時） | `DATA_DIR/.room-secret` | 同左。**Fargate では `ROOM_SECRET` を必ず設定**（消えると全部屋のリンクが無効になる） |

`STORAGE=s3` の設定：

| 変数 | 意味 |
|---|---|
| `S3_BUCKET` | バケット（必須） |
| `S3_PREFIX` | キーの接頭辞（例 `drawio/`） |
| `AWS_REGION` | バケットのリージョン。認証は AWS の標準の順（タスクロール・プロファイル・環境変数） |
| `S3_SAVE_INTERVAL_SEC` | 1 つの図を保存する最短の間隔（既定 5 秒） |
| `S3_ENDPOINT` / `S3_FORCE_PATH_STYLE=1` | S3 互換のサービス（MinIO など）を使う場合 |

バケットの設定：パブリックアクセスのブロック、既定の暗号化（SSE-S3 か SSE-KMS）、**バージョニングを有効**（上書きや誤削除から戻せる）。版の履歴は このアプリ自身が間引くので、ライフサイクルで消す必要はない（古いバージョンの整理だけ設定する）。

端末への保存：ヘッダーの「.drawio をダウンロード」と「.drawio を開く」（端末のファイルで部屋の図を置き換え。開く前の図は版として残り、Ctrl+Z でも戻せる）。

## Docker（ホスト 1 台）

```
docker compose up -d --build        # docker-compose.yml。./data をボリュームに
```

- `office-converter`（Gotenberg 9.9.3、LibreOffice）も一緒に起動する。Office を PDF に変換して、AI がスライド・ページを画像でも見られるようにするため（docs/DOC-INGEST.md）。ポートは外に出さない。Chromium と webhook の機能は止めてある（URL を取りに行く・結果を外に送る機能を使わない）。イメージは約 2.2GB。不要なら compose からこのサービスと `AI_OFFICE_CONVERTER_URL` を消す（Office は文字だけで読む）

- `./data`（`DATA_DIR`）をホストのディスクに置く。ホストのバックアップ（EBS のスナップショットなど）で図・版・ログを守る
- S3 に保存するなら、`docker-compose.yml` の `environment` に `STORAGE: s3`・`S3_BUCKET`・`AWS_REGION` を足し、ホストの IAM ロール（EC2 のインスタンスプロファイル）に S3 の権限を付ける
- 前段に ALB（HTTPS、Cognito の認証）を置く場合は ECS と同じ（下の「ALB」）

## ECS Fargate

ひな形：`deploy/ecs/task-definition.json`（タスク定義）、`deploy/ecs/task-role-policy.json`（タスクロールの権限）。`<ACCOUNT_ID>` などを置き換えて使う。タスク定義には、Office の変換コンテナ（Gotenberg）を同じタスクのサイドカーとして入れてある（アプリからは `http://127.0.0.1:3000`、`essential: false` なので落ちてもアプリは動き続ける）。そのぶんタスクは 2 vCPU・4GB にしてある（変換コンテナを使わないなら外して 1 vCPU・2GB に）。

### 1. イメージ

```
aws ecr create-repository --repository-name drawio-collab
docker build -t drawio-collab:<TAG> .
docker tag drawio-collab:<TAG> <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/drawio-collab:<TAG>
aws ecr get-login-password | docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com
docker push <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/drawio-collab:<TAG>
```

draw.io の版は `DRAWIO_VERSION` のとおりにイメージに入る（[UPGRADE.md](UPGRADE.md)）。

### 2. IAM

- **実行ロール**（`drawio-collab-execution`）：`AmazonECSTaskExecutionRolePolicy`＋`ROOM_SECRET` を読む `secretsmanager:GetSecretValue`
- **タスクロール**（`drawio-collab-task`）：`deploy/ecs/task-role-policy.json`（Bedrock のモデルの呼び出し、S3 の `drawio/` 以下の読み書き）。モデルを変えたら Resource も変える。Bedrock の推論プロファイル（`jp.`）は、プロファイルと行き先のリージョンのモデルの両方の権限が要る

### 3. サービス

| 設定 | 値 | 理由 |
|---|---|---|
| desiredCount | **1** | 1 プロセスで動かす（上の制約） |
| deploymentConfiguration | **minimumHealthyPercent: 0、maximumPercent: 100** | 古いタスクを止めてから新しいタスクを起動する（2 つ同時に動かさない） |
| オートスケーリング | 使わない | 同上 |
| ヘルスチェック（ターゲットグループ） | パス `/healthz`、200 | ― |
| ネットワーク | プライベートサブネット＋NAT（または VPC エンドポイント：ECR・S3・Bedrock・Logs・Secrets Manager） | Bedrock と S3 に出るため |

### 4. ALB

- HTTPS リスナー（証明書は ACM か社内 CA。[ADR 0017](adr/0017-https.md) で未決定）
- 認証アクション `authenticate-cognito`（Cognito に Entra ID を IdP として登録）→ ターゲットグループへ転送（[ADR 0007](adr/0007-access-and-security.md)）。タスク定義の `TRUST_ALB_HEADERS=1` と `ALB_ARN` で、ALB が付ける署名付きヘッダーを検証する
- アイドルタイムアウト：既定の 60 秒のままでよい（WebSocket はサーバーが 15 秒ごとに ping、AI のストリーミングも 15 秒ごとにコメントを送る）
- スティッキーセッションは不要（タスクは 1 つ）

### 5. 作業データ（`DATA_DIR`）の置き場所：未決定

Fargate のディスクはタスクを作り直すと消える。

| 置き場所 | 消えるもの | 備考 |
|---|---|---|
| タスクのディスクのまま（今のひな形） | 配備・再起動のたびに、op ログ（最後の保存より後の編集。S3 なら最大数秒分）、AI のチャット・進行・部屋の AI への指示、`DATA_DIR` の監査ログ | 図と版の履歴は S3 に残る。監査ログは `AI_AUDIT_STDOUT=1` で CloudWatch Logs に残る |
| EFS をマウント | なし | コードの変更なしで Docker と同じ動きになる。EFS の費用と設定が増える |

### 確かめること（最初の配備で）

1. `/healthz` が 200 になり、ログに `listening on … storage=s3` と `AI enabled: provider=bedrock …` が出る
2. ALB 経由でログインでき、画面の名前が Entra ID の表示名になる
3. 2 つのブラウザで同じ部屋を開き、同時編集が届く。図が S3 の `drawio/diagrams/` に保存される
4. AI に依頼でき、料金が表示され、CloudWatch Logs に `AUDIT {…}` の行が出る
5. 新しいイメージを配備して、止まる時間と、開いていたタブが再接続・再読み込みの案内になることを確かめる
6. ログインの期限が切れたときに「ログインの有効期限が切れました」と出る（ALB のセッション切れと WebSocket の実測）

## 実地の確認（2026-12-06、東京リージョン）

| 確かめたこと | 結果 |
|---|---|
| この PC のサーバーから本物の S3（`STORAGE=s3`） | 図と版の履歴が `<接頭辞>diagrams/`・`history/` に保存された。ローカルの作業データを消して起動し直しても、図と版が S3 から戻った |
| ECS Fargate へ配備（`deploy/ecs/` のひな形、1 vCPU・2GB、既定の VPC の公開サブネット、公開 IP、セキュリティグループは 1 つの IP から 8080 だけ） | 約 1 分でタスクが正常（ヘルスチェック）。ログに `storage=s3` と `AI enabled: provider=bedrock … endpoint=invoke` |
| 同時編集（共有リンクで 2 人） | 2 人とも 2〜3 秒で接続、編集は 147 ms で相手に届いた。鍵なしの API は 403 |
| AI（タスクロールで Bedrock、キーなし） | 9.4 秒で提案（追加 8）、料金は約 $0.039（約 6 円）と表示、適用後に 2 人の図が一致 |
| S3 と CloudWatch Logs | 図と版（AI の適用で付く名前付きの版を含む）が S3 に保存。CloudWatch Logs に `AUDIT {…}`（依頼と「適用した」）が出た |
| 配備のやり直し（`--force-new-deployment`、最小 0%・最大 100%） | 古いタスクが止まってから新しいタスクが正常になるまで 88 秒。新しいタスクでも図（9 図形）と版の履歴 3 件は S3 から戻った。AI のチャットは消えた（`DATA_DIR` がタスクのディスクのため。想定どおり） |

テストで作ったもの（名前は `drawio-collab-test`、タグ `project=drawio-collab-test`）：S3 バケット、ECR リポジトリ、ECS クラスター・サービス（台数 0 で停止中）・タスク定義、CloudWatch Logs のロググループ（7 日で消える）、IAM ロール 2 つ、セキュリティグループ。
