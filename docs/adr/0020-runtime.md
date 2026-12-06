# 0020. 実行環境：まず Docker（ホスト 1 台）、ECS Fargate でも動くように準備する

- 状態：採用（2026-12-06、利用者「両方（まず Docker）」）。Fargate での作業データ（`DATA_DIR`）の置き場所は未決定
- 日付：2026-12-06
- 関連：[0006](0006-persistence.md)、[0007](0007-access-and-security.md)、[0017](0017-https.md)、docs/DEPLOY.md、`deploy/ecs/`

## 背景

利用者の要望：「最終的に Docker か ECS/Fargate で動かしたいかも」。このアプリには、配備のしかたを縛る作りがあります。

- 部屋の状態（同期の連番・接続中の人）は 1 プロセスのメモリにある（[0003](0003-consistency-model.md)）。2 つ以上動かすと、同じ部屋の人が別々のプロセスにつながり、図が分かれる
- 同期の op ログ・AI のチャット・監査ログはローカルのディスク（`DATA_DIR`）に書く。Fargate のディスクは、タスクを作り直すと消える

## 決定

- **まず Docker（ホスト 1 台、`docker-compose.yml`）で動かす**。`DATA_DIR` はホストのボリューム
- **ECS Fargate でも動くように準備する**：タスク定義とタスクロールの権限のひな形（`deploy/ecs/`）、手順と確かめること（docs/DEPLOY.md）
- どちらでも **1 プロセス（1 タスク）**。ECS では `desiredCount: 1`、配備は `minimumHealthyPercent: 0`・`maximumPercent: 100`（古いタスクを止めてから新しいタスクを起動。1 分ほど止まる）。オートスケーリングは使わない
- 図と版の履歴は S3 に置ける（[0006](0006-persistence.md)）。Fargate では `STORAGE=s3` を前提にする
- 監査ログを標準出力にも書ける設定（`AI_AUDIT_STDOUT=1`）を足し、`DATA_DIR` が消えても CloudWatch Logs に残せるようにした
- Fargate では、共有リンクの鍵（`ROOM_SECRET`）を Secrets Manager から渡す（`DATA_DIR` に生成させると、作り直しで全部屋のリンクが無効になる）

## 未決定：Fargate での `DATA_DIR`

| 案 | 長所 | 短所 |
|---|---|---|
| タスクのディスクのまま | 設定が簡単 | 配備・再起動のたびに、op ログ（S3 なら最後の保存から数秒分の編集）・AI のチャット・ローカルの監査ログが消える |
| EFS をマウント | コードの変更なしで Docker と同じ。何も消えない | EFS の費用と設定 |
| すべて S3 | EFS が要らない | op ログは編集のたびの追記で S3 に向かない。実装が大きい |

## 検討した他の案

- **複数タスクで冗長化**：部屋単位の振り分け（ALB では部屋ごとのスティッキーにできない）か、Redis などで状態を共有する作りが要る。今の規模では見送った
- **EC2 上の Docker だけ**：利用者が Fargate も候補にしたので、両方に備えた

## 結果

- 良い点：Docker ならすぐ動く。Fargate へは、ひな形と手順で移れる
- 悪い点・リスク：1 プロセスなので、配備のたびに止まり（ECS Fargate の実測で約 1 分半）、冗長化はない。ALB・Cognito・HTTPS を通した構成と、セッション切れと WebSocket の挙動は未実測
- 確かめたこと（2026-12-06、東京）：ECS Fargate にひな形で配備し、同時編集・Bedrock の AI（タスクロール）・S3 への保存・CloudWatch Logs への監査ログが動いた。配備のやり直しで 88 秒止まり、図と版の履歴は S3 から戻り、AI のチャットは消えた（`DATA_DIR` がタスクのディスクのため）。詳細は docs/DEPLOY.md の「実地の確認」
