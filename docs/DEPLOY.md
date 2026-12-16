# 配備（Docker と ECS Fargate）

方針（[ADR 0020](adr/0020-runtime.md)）：**まず Docker（ホスト 1 台）で動かし、ECS Fargate でも動くように準備しておく**。図の保存先は Docker ホストのローカルと S3 を切り替えられる（[ADR 0006](adr/0006-persistence.md)）。

> **2026-12-06 に AWS（東京）で試した**：S3 の保存先と、ECS Fargate へのこのひな形での配備（ALB と Cognito なし、公開 IP で 1 か所からだけ接続できる構成）。結果は末尾の「実地の確認」。**2026-12-15** に ALB（HTTPS）＋Cognito の認証を通して確かめた（末尾の「実地の確認（2026-12-15）」）。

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
docker compose up -d --build        # docker-compose.yml。データは名前付きボリューム drawio-data に
```

- `office-converter`（Gotenberg 9.9.3、LibreOffice）も一緒に起動する。Office を PDF に変換して、AI がスライド・ページを画像でも見られるようにするため（docs/DOC-INGEST.md）。ポートは外に出さない。Chromium と webhook の機能は止めてある（URL を取りに行く・結果を外に送る機能を使わない）。イメージは約 2.2GB。不要なら compose からこのサービスと `AI_OFFICE_CONVERTER_URL` を消す（Office は文字だけで読む）

- データ（`DATA_DIR`＝コンテナの `/data`）は、名前付きボリューム `drawio-data` に入る。`docker compose down` では消えず、`down -v` で消える。手元に写すには `docker compose cp drawio-collab:/data ./backup`
- ホストのフォルダーに置くなら `drawio-data:/data` を `./data:/data` に変え、先に `mkdir data && sudo chown 1000:1000 data` を実行する（コンテナは uid 1000 で動く。Docker に作らせると root の所有になり、書き込めない）
- S3 に保存するなら、`docker-compose.yml` の `environment` に `STORAGE: s3`・`S3_BUCKET`・`AWS_REGION` を足し、ホストの IAM ロール（EC2 のインスタンスプロファイル）に S3 の権限を付ける
- 前段に ALB（HTTPS、Cognito の認証）を置く場合は ECS と同じ（下の「ALB」）

## 外部に公開する

アプリ自身は http だけで、ログインもない。インターネットに出すときは、前段のプロキシで **HTTPS とログイン**を付け、8080 番は外に出さない。

`ACCESS_MODE=link`（共有リンク）だけでは足りない。入口に届く人は誰でも `POST /api/rooms` で新しい部屋を作れ、その部屋で AI を使える（1 日の上限は既定で全体 $10・1 人 $3。[CONFIGURATION.md](CONFIGURATION.md#ai料金の表示と上限)）。

### 例：Docker と Caddy

用意するもの：サーバーを指すドメイン名、外から届く 80 番と 443 番。証明書は Caddy が自動で取る。

1. パスワードのハッシュを作る（パスワードを聞かれる）

   ```bash
   docker run --rm -it caddy:2.11.9 caddy hash-password
   ```

2. `Caddyfile` を作る（ドメイン名とハッシュを置き換える）

   ```
   draw.example.com {
   	basic_auth {
   		team <ハッシュ>
   	}
   	reverse_proxy drawio-collab:8080
   }
   ```

3. `docker-compose.override.yml` を作る（`docker compose` が自動で読む）

   ```yaml
   services:
     drawio-collab:
       ports: !reset []        # 8080 を外に出さない
       environment:
         ACCESS_MODE: link
         TRUST_PROXY: 1        # AI の上限で、人を IP アドレスで見分ける
     caddy:
       image: caddy:2.11.9
       restart: unless-stopped
       ports: ["80:80", "443:443"]
       volumes:
         - ./Caddyfile:/etc/caddy/Caddyfile:ro
         - caddy-data:/data
   volumes:
     caddy-data:
   ```

4. `docker compose up -d --build` で起動し、`https://draw.example.com` を開く

注意：

- `ports` を残したまま ufw などで 8080 を閉じても、Docker が開けたポートには効かないことがある。上の例のように公開そのものをやめる
- パスワードは全員共通。閲覧リンクを渡す相手にも要る。人ごとのログインが要るなら、下の ALB＋Cognito か、OIDC に対応したプロキシを前段に置く
- パスワードを知っている人は誰でも AI を使える。1 日の上限（`AI_LIMIT_USD_DAY`、`AI_LIMIT_USD_DAY_USER`）を見直し、API の提供元の側でも利用額の上限を設定する
- 共有リンクの鍵は URL（`?k=`）に入る。プロキシのアクセスログを残すなら、クエリを記録しない設定にする（ALB のアクセスログには残るので、読める人を絞る）
- draw.io の脆弱性に追従する（[UPGRADE.md](UPGRADE.md)）。未対応のレビュー指摘は [REVIEW.md](REVIEW.md) の「第 4 版」

確かめたこと（2026-12-07、この PC、`localhost` と Caddy の自己署名の証明書）：パスワードなしでは画面・部屋の作成・WebSocket がすべて 401。パスワードありで、3 人（編集 2・閲覧 1）の同期と AI の応答（テスト用のモデル）が HTTPS 越しに動いた。本物のドメイン名と証明書では未確認。

## AWS に一式で配備する（CloudFormation）

`deploy/aws/drawio-collab.yaml` は、下の「ECS Fargate」の推しの構成を 1 つのスタックにしたものです：**ALB（HTTPS）＋Cognito のログイン → ECS Fargate（1 タスク）→ S3**。ALB の署名付きヘッダーの検証（`TRUST_ALB_HEADERS=1`・`ALB_ARN`）、共有リンク（`ACCESS_MODE=link`、鍵は Secrets Manager で自動生成）、配備で 2 つ同時に動かさない設定（最小 0%・最大 100%、登録解除の遅延 10 秒）、Bedrock の権限まで入っています。

テンプレートは cfn-lint で確かめていますが（CI でも）、**このテンプレートそのままで AWS に配備して確かめたことはまだありません**。各部品の設定は、2026-12-06 と 2026-12-15 に手で作って確かめた構成（末尾の「実地の確認」）に合わせています。

用意するもの：

- VPC とサブネット（ALB 用に 2 つ以上の AZ。タスク用は、NAT ゲートウェイか VPC エンドポイントのあるプライベートサブネット、または公開サブネット＋`AssignPublicIp=ENABLED`）
- 利用者が開くホスト名（例 `drawio.example.com`）と、その ACM 証明書（同じリージョン。[ADR 0017](adr/0017-https.md)）
- Bedrock を使うなら、そのモデルの利用申請（アカウント側）

手順：

```bash
# 1. イメージを ECR に置く（下の「1. イメージ」と同じ）
aws ecr create-repository --repository-name drawio-collab
docker build -t <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/drawio-collab:v1 .
aws ecr get-login-password | docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com
docker push <ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/drawio-collab:v1

# 2. スタックを作る
aws cloudformation deploy --stack-name drawio-collab \
  --template-file deploy/aws/drawio-collab.yaml --capabilities CAPABILITY_IAM \
  --parameter-overrides \
    VpcId=vpc-... AlbSubnetIds=subnet-a,subnet-c TaskSubnetIds=subnet-x,subnet-y \
    DomainName=drawio.example.com CertificateArn=arn:aws:acm:... \
    CognitoDomainPrefix=example-drawio \
    ImageUri=<ACCOUNT_ID>.dkr.ecr.<REGION>.amazonaws.com/drawio-collab:v1

# 3. 出力の AlbDnsName に、DomainName を向ける（CNAME か Route 53 のエイリアス）
aws cloudformation describe-stacks --stack-name drawio-collab --query 'Stacks[0].Outputs'

# 4. 使う人を足す（自分で登録はできない設定。表示名は name）
aws cognito-idp admin-create-user --user-pool-id <UserPoolId> \
  --username alice@example.com --user-attributes Name=email,Value=alice@example.com Name=email_verified,Value=true Name=name,Value=山田花子
```

新しいイメージを配備するときは、タグを変えて `ImageUri` だけを変えて 2. をやり直します（古いタスクを止めてから新しいタスクが起動し、約 1 分半止まります）。

主なパラメーター：

| パラメーター | 既定 | 意味 |
|---|---|---|
| `AllowedCidr` | `0.0.0.0/0` | ALB に届く範囲。会社の出口のアドレスに絞れます（ログインはどちらでも要る） |
| `AlbScheme` | `internet-facing` | 社内からだけなら `internal` |
| `OfficeConverter` | `true` | Office の変換コンテナ（Gotenberg）を同じタスクに入れる。`false` なら `TaskCpu=1024`・`TaskMemory=2048` でよい |
| `AiProvider` | `bedrock` | `off` で AI なし（Bedrock の権限も付かない） |
| `BedrockModelId` / `BedrockFoundationModelId` | `jp.anthropic.claude-sonnet-4-6` / `anthropic.claude-sonnet-4-6` | 推論プロファイルと、その行き先のモデル（両方の権限が要る） |
| `SessionTimeoutSeconds` | 43200（12 時間） | ALB のログインの有効期間 |

Entra ID の社員アカウントで入るには、作られたユーザープールに Entra ID を IdP（SAML か OIDC）として足し、アプリクライアントの「サポートする IdP」にそれを加えます（テンプレートには入れていません。テナントごとに値が違うため）。

入れていないもの：`DATA_DIR` の永続化（EFS。下の「5.」のとおり未決定で、今はタスクのディスク）、WAF、独自ドメインの DNS レコード、VPC そのもの。S3 のバケットはスタックを消しても残ります（図を消さないため）。

## ECS Fargate

一式を CloudFormation で作るなら上の節。部品ごとに作るときのひな形：`deploy/ecs/task-definition.json`（タスク定義）、`deploy/ecs/task-role-policy.json`（タスクロールの権限）。`<ACCOUNT_ID>` などを置き換えて使う。タスク定義には、Office の変換コンテナ（Gotenberg）を同じタスクのサイドカーとして入れてある（アプリからは `http://127.0.0.1:3000`、`essential: false` なので落ちてもアプリは動き続ける）。そのぶんタスクは 2 vCPU・4GB にしてある（変換コンテナを使わないなら外して 1 vCPU・2GB に）。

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
| 登録解除の遅延（ターゲットグループの `deregistration_delay.timeout_seconds`） | **5〜30 秒**（既定の 300 秒にしない） | ECS はタスクを止める前に、この時間だけ ALB からの切り離しを待つ。その間、開いている WebSocket は古いタスクにつながったまま（2026-12-15 に実測）。既定のままだと配備のたびに 5 分止まる。接続はクライアントが張り直すので短くてよい |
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
| タスクのディスクのまま（今のひな形） | 配備・再起動のたびに、op ログ（最後の保存より後の編集。S3 なら最大数秒分）、AI のチャット・進行・部屋の AI への指示、AI のその日の利用額（上限が 0 から数え直しになる）、`DATA_DIR` の監査ログ | 図と版の履歴は S3 に残る。監査ログは `AI_AUDIT_STDOUT=1` で CloudWatch Logs に残る |
| EFS をマウント | なし | コードの変更なしで Docker と同じ動きになる。EFS の費用と設定が増える |

### 確かめること（最初の配備で）

1. `/healthz` が 200 になり、ログに `listening on … storage=s3` と `AI enabled: provider=bedrock …` が出る
2. ALB 経由でログインでき、画面の名前が Entra ID の表示名になる
3. 2 つのブラウザで同じ部屋を開き、同時編集が届く。図が S3 の `drawio/diagrams/` に保存される
4. AI に依頼でき、料金が表示され、CloudWatch Logs に `AUDIT {…}` の行が出る
5. 新しいイメージを配備して、止まる時間と、開いていたタブが再接続・再読み込みの案内になることを確かめる
6. ログインの期限が切れたときに「ログインの有効期限が切れました」と出る（ALB のセッション切れと WebSocket の実測）

## 本番化に必要なこと

| 項目 | 状態 | メモ |
|---|---|---|
| 認証 | 前段に任せる | 共通のパスワードなら Caddy（「外部に公開する」）。人ごとのログインは、ALB の `authenticate-cognito` を前段に置き、`TRUST_ALB_HEADERS=1`、`AWS_REGION`、`ALB_ARN`（必須）を設定すると、ALB が付ける `x-amzn-oidc-data`（ES256 署名、signer＝ALB の ARN）を検証して表示名にします。AWS で確認済み（2026-12-15。ログインの期限切れの挙動も末尾に）。Cognito に Entra ID を IdP として登録すれば社員アカウントで入れます |
| HTTPS | 前段で終端 | アプリ自身は http だけ。Docker では前段に Caddy などを置く（「外部に公開する」。この PC で確認済み）。AWS では ALB で終端（ACM に取り込んだ自己署名証明書で確認。2026-12-15。本番は ACM の発行した証明書か社内 CA）。認証アクションは HTTPS リスナーが必須です |
| 権限 | 一部 | `ACCESS_MODE=link` で、編集用／閲覧用リンク（HMAC 鍵）を持つ人だけが開けます。鍵は部屋ごとに固定で期限はなく、無効にするには `ROOM_SECRET` を変える（全部屋のリンクが無効になる）しかありません。利用者ごとの ACL が要るなら、認証（ALB）と組み合わせた部屋ごとのメンバー管理が必要です。WebSocket の Origin 検査と、部屋作成 API の同一オリジン検査は実装済み |
| 保存先 | 対応 | `STORAGE=file`（Docker ホストのローカル）と `STORAGE=s3`（図と版の履歴を S3 に）を切り替え。S3 は本物の S3 で確認済み（この PC から、と ECS Fargate から。2026-12-06）。配備の手順は [docs/DEPLOY.md](DEPLOY.md) |
| 冗長化 | 未 | 1 プロセス（ECS でも 1 タスク、配備は古いタスクを止めてから）で動かします（[docs/DEPLOY.md](DEPLOY.md)）。ルームの状態はプロセスのメモリ上にあります（op ログで再起動からは復旧）。複数台にするなら、ルーム単位のスティッキー振り分けか Redis 等が必要です |
| 消失範囲 | 対応 | 連番を振った op は中継と同時に `DATA_DIR/oplog/` に追記し、再起動時に復元します（09 でテスト）。追記は中継を待たないため、落ちる直前の数ミリ秒分は失われ得ます。op ログ・AI のチャット・監査ログは `STORAGE=s3` でも `DATA_DIR` に置くので、Docker では永続ボリューム、ECS Fargate では EFS か、消えてよい前提での運用が必要です（[ADR 0020](adr/0020-runtime.md)、未決定） |
| draw.io の更新 | 運用 | draw.io は 2026 年にも格納型 XSS の CVE が出ています。リアルタイム同期では細工した図形が全員に即座に届くので、最新版への追従が前提です。`npm run check-updates` が今の版に該当するセキュリティ勧告を判定し、`npm run upgrade-drawio` で取得からテストまでを通しで行います（docs/UPGRADE.md）。新しい版の通知は、定期実行に登録しない限り自動では来ません（Dependabot は未設定） |
| 監査ログ | 一部 | AI の利用（誰が・何を頼み・適用したか）は `DATA_DIR/audit/` に記録します。図の編集そのものは、op ログがスナップショット保存のたびに切り詰められるので監査には使えません。誰がいつ編集したかを残すなら別途記録が必要です |
| AI | 一部 | Bedrock の Claude Sonnet 4.6 では実機で動作を確認しました（AWS 構成図の新規作成と追記、各 10〜90 秒。pptx・PDF・画像からの描き起こし、各 20〜60 秒）。Office ファイルの読み取りは python-pptx と LibreOffice が書いたファイルで確認しました。PowerPoint や Excel 本体で作った複雑なファイル（SmartArt・図形の回転・結合セル・数式の結果）は未確認です。ALB 越しの SSE（ストリーミング）も確認しました（2026-12-15、13 秒で提案）。Claude API 直・Azure OpenAI・Ollama は未確認です。Bedrock の Claude 5 系・Opus 4.8 は、このアカウントでは「not available for this account」で使えませんでした（2026-12-15。アカウント側の利用申請が要る）。提案の品質の体系的な評価もまだです |
| 容量 | 未計測 | 1 プロセスで何人・何図形まで耐えるかは未計測です |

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

## 実地の確認（2026-12-15、東京リージョン。REVIEW B9）

構成：ALB（HTTPS。ACM に取り込んだ自己署名証明書）→ `authenticate-cognito`（Cognito のユーザープール、ホストされたログイン画面、セッション 180 秒）→ ECS Fargate（1 vCPU・2GB、`TRUST_ALB_HEADERS=1`、`ACCESS_MODE=link`、`STORAGE=s3`、`AI_PROVIDER=bedrock`、`AI_AUDIT_STDOUT=1`）。ブラウザ（Chrome）を Playwright で操作して確かめ、終わったあと全部消した。

| 確かめたこと | 結果 |
|---|---|
| ログイン | ALB が Cognito のログイン画面へ送り、ログイン後に戻る。`/api/me` も参加者一覧も Cognito の `name`（「aliceさん」）。入口の名前欄に入れた名前は使われない（ALB の署名付きヘッダーが優先） |
| 同時編集（2 人、それぞれログイン） | 届いた |
| AI（Bedrock の Claude Sonnet 4.6、ALB 越しの SSE） | 13 秒で提案（追加 8）、料金は約 $0.049（約 8 円）と表示、適用すると相手に届いた。CloudWatch Logs に `AUDIT`（依頼と「適用した」。利用者は Cognito の `sub` と名前） |
| ログインの期限（ALB のセッション）が切れたとき、開いている WebSocket | **切れずに、編集も届き続ける** |
| 期限切れのあとの普通のリクエスト（`/api/me`、AI の依頼） | ALB が Cognito へリダイレクトする（`fetch` は失敗）。AI の依頼は「AI に接続できませんでした」としか出なかったので、「ログインの有効期限が切れました」と出すように直した（E2E 09 で模擬） |
| 期限切れのあとに接続が切れたとき（タスクを止めた） | 切れてから 2 秒で「ログインの有効期限が切れました。ページを再読み込みしてください」。再読み込みすると、Cognito のログインがまだ有効なのでフォームなしで入り直し、図は S3 から戻った |
| タスクの停止 | 既定の登録解除の遅延（300 秒）では、停止を指示してから 4 分以上、古い接続が動き続けた。5 秒にすると 30 秒で切れた。停止時の保存は時間内に終わった（`shutting down` のあと、上限の超過なし） |

まだのこと：Cognito に Entra ID をつないだ確認、グループ（`cognito:groups`）が ALB のヘッダーに入るかの確認、ACM が発行した証明書と独自ドメインでの確認。
