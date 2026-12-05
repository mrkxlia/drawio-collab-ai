# 0007. 権限と防御：ALB の認証、HMAC の共有リンク、Origin 検査、CSP

- 状態：採用（ALB の認証は未検証）
- 日付：2026-12-03（第 2 版）
- 関連：docs/REVIEW.md B1〜B11、README「本番化に必要なこと」

## 背景

社内のセルフホストを想定し、AWS の ALB（Cognito。Entra ID を IdP にできる）を前段に置く構成が候補でした。リアルタイム同期には固有の危険があります。

- ALB の認証 Cookie は `SameSite=None` なので、悪意あるサイトが利用者のブラウザから WebSocket を開ける（Cross-Site WebSocket Hijacking）
- draw.io には 2026 年にも格納型 XSS の CVE があり、同期では細工した図形が全員のブラウザに即座に届く
- 部屋名を知っていれば誰でも入れた

## 決定

- 認証は ALB に任せ、`TRUST_ALB_HEADERS=1` のとき ALB が付ける `x-amzn-oidc-data` を検証する（ES256 署名、signer＝`ALB_ARN` 必須、`exp` 必須）。表示名に使う
- 部屋の権限は `ACCESS_MODE=link` で、**部屋名と役割の HMAC を鍵にした編集用／閲覧用リンク**（DB 不要）。役割はサーバーが強制し、鍵のない接続は画面・WebSocket・API とも拒否
- WebSocket は Origin がない・別ホストなら 403（`ALLOWED_ORIGINS` で明示も可）。部屋の作成・AI の依頼など状態を変える API は同一オリジンだけ
- 受信メッセージは型と長さを検査し、接続ごとのトークンバケットで流量を制限、1 部屋の人数に上限（`MAX_CLIENTS_PER_ROOM`、既定 50）
- 全 HTML に CSP（スクリプトは自オリジンだけ、外部への接続なし）。draw.io は `stealth=1` で外部に通信しない
- draw.io の XSS は**追従更新**で防ぐ（[0015](0015-dependency-upgrades.md)）。CSP は被害を狭めるだけ

## 検討した他の案

- **部屋ごとのメンバー管理（ACL）**：DB と管理画面が要る。PoC では HMAC のリンクで足りるとした。期限・個別失効・利用者単位の ACL は残課題
- **draw.io の中継と同じく暗号化したチャネルで誰も認証しない**：社内の監査・権限管理の要件に合わない

## 結果

- 良い点：DB なしでリンク単位の権限が持てる。CSWSH・外部通信・不正メッセージは E2E で確認済み
- 悪い点・リスク：リンクの鍵に期限がなく、無効にするには `ROOM_SECRET` を変える（全部屋のリンクが無効になる）しかない。ALB の認証とセッション切れ時の WebSocket の挙動は AWS で未実測
- 確かめ方：E2E 08（Origin、古い版、不正メッセージ、人数上限、CSP・gzip・ETag、外部通信 0 件）、10（共有リンク）
