# 追加レビュー：既存 OSS のソース・ドキュメント・仕様から見た考慮点（2026-12-03）

前回までの調査で挙がった OSS と関連仕様を読み直し、この PoC に足りない点を洗い出しました。テストで確かめられるものはテストを書いて確認し、直せるものはこの版で直しています。

## 読んだもの

| 対象 | 版・日付 | 主に見た箇所 |
|---|---|---|
| draw.io（jgraph/drawio） | v32.7.7 | `DrawioFileSync.js`（自前のリアルタイム同期）、`P2PCollab.js`（カーソル・選択）、`DrawioFile.js` の `patch` と `repairUnrenderableEdges`、`DiffSync.js`、`Init.js`、`Devel.js`（CSP）、`SECURITY.md`、Wiki「Self-Hosting」 |
| codedbyandre/drawio-collaborative | 2026-10-02（66cde4b） | README、`docs/contract.md`・`upgrade.md`・`libraries.md`、`realtime/server.mjs` |
| fairkom/diagrams | 2026-05-26（36fa1a5） | `CHALLENGES.md`（実装中に当たった問題の記録） |
| CryptPad | 2026.10.2 | 同梱 draw.io の版（`cryptpad-diagram` の `VERSION`） |
| 仕様・公式文書 | ― | AWS ALB のユーザー認証、OWASP WebSocket Security Cheat Sheet、tldraw sync、Microsoft Graph（ファイル更新 API・スロットリング）、SharePoint の版の上限、draw.io の CVE |

## 結果の一覧

状態：**修正**＝この版で直した、**検出**＝検出だけ入れた、**残**＝未対応（本番前に判断が必要）

### A. 同期の正しさ

| # | 考慮点 | 根拠 | 状態 |
|---|---|---|---|
| A1 | **draw.io の版が違うクライアントが混ざると共有状態を壊す。** draw.io 自身もプロトコル番号を全メッセージに付け、古いクライアントを弾いている。tldraw も「クライアントとサーバーの版を合わせる。古いクライアントには再読み込みを促す」方針 | `DrawioFileSync.PROTOCOL` のコメント（v6 のクライアントはページの交差移動でページを落とした、等）、tldraw sync | **修正**：接続時に draw.io の版（`EditorUi.VERSION`）と同期プロトコル番号を送り、サーバーの版と違えば `outdated` を返して切断。画面に再読み込みを促す表示 |
| A2 | **アップグレード後も古い JS が使われ続ける。** draw.io はリリース間でバンドルのファイル名が変わらない | Wiki「Self-Hosting」：再検証を強制するキャッシュヘッダーで配信すること | **修正**：`Cache-Control: no-cache` と ETag（304 応答）を付与 |
| A3 | **パッチ適用に反応してエディタが変えた内容（レイアウトなど）が他の人に届かない。** draw.io は「他の人の画面ではレイアウトが走らないので、反応的な変更はそのクライアントのローカル変更として送る」設計 | `DrawioFile.patch` のコメント | **修正**：パッチ後の比較基準をエディタの状態ではなくパッチ結果にし、差分を送る。スナップショットも確定状態から作るように変更 |
| A4 | **相手が消した図形に同時に線をつなぐと、線が見えなくなる。** 全員のモデルは一致しているので、一致判定では見つからない | `DrawioFile.repairUnrenderableEdges` のコメント | **修正**：テストで再現を確認（PoC でも線が見えなくなっていた）→ draw.io の修復関数をパッチ後に呼び、修復結果をローカル変更として送る |
| A5 | **モデルのルートを差し替えてページを更新しない編集は、差分に現れず送られない** | `DrawioFileSync.checkPageRoot`（jgraph/drawio#5795） | **検出**：送信時に不整合を検知して警告とカウント（修復はしない。draw.io も検出のみ） |
| A6 | **同時の「削除」と「編集」のどちらを勝たせるか。** draw.io は「ローカルの変更がリモートの削除に勝つ（復活させる）」。この PoC は削除が勝つので、消されたコンテナに入れた図形は通知なく消える | `DrawioFileSync.stripPendingInserts` のコメント、本 PoC のテスト 07（コンテナ削除中の追加で 0 件） | **残**：仕様として決める。最低限「あなたの変更は他の人の削除で失われました」の通知を入れたい |
| A7 | **ファイル全体の属性（変数 `vars`、ページのグループ表示 `pageGroups`）は `diffPages` に含まれない。** draw.io は別途差分に足している | `DrawioFile.syncedFileAttributes`、`EditorUi.DIFF_FILE` | **残**：この PoC では同期されない |
| A8 | ページの同時移動・名前変更・削除 | A1 と同じコメント | 問題なし（テスト 07 で収束を確認） |
| A9 | **部屋の読み込み中に届いたメッセージを取りこぼす**（サーバー側の競合） | テスト 08 を繰り返し実行して発見 | **修正**：接続直後から受信してバッファし、参加後に処理 |
| A10 | ID 付きの値（ツールチップ、プレースホルダー、カスタムプロパティ） | 構成図でホスト名や IP を属性に持たせる用途 | 問題なし（テスト 07） |

### B. セキュリティ

| # | 考慮点 | 根拠 | 状態 |
|---|---|---|---|
| B1 | **Cross-Site WebSocket Hijacking。** ALB の認証 Cookie は `SameSite=None` なので、悪意あるサイトが利用者のブラウザから WebSocket を開ける | OWASP：ハンドシェイクごとに Origin を許可リストで検査、ALB 文書（Cookie 属性）、codedbyandre も空の Origin を拒否 | **修正**：Origin がない・別ホストなら 403。`ALLOWED_ORIGINS` で明示も可 |
| B2 | **メッセージの検証。** draw.io も受信した選択リストが 1,000 件超・文字列以外なら捨てる | OWASP「すべてのメッセージを信用しない」、`P2PCollab.js`（MAX_SELECTION_IDS） | **修正**：型・長さを検査して不正なものは破棄。50 件を超える選択（全選択）は共有しない |
| B3 | **流量制限と部屋の人数上限** | OWASP（レート制限）、codedbyandre（1 部屋 32 人、超えたら 1013） | **修正**：接続ごとのトークンバケット（超過で 1008 切断）、1 部屋 50 人（`MAX_CLIENTS_PER_ROOM`） |
| B4 | **CSP がない。** draw.io の `index.html` は CSP を持たず、配備側が付ける前提。HTTP ヘッダーで送ることを推奨 | Wiki「Self-Hosting」、`Devel.js` の本番ポリシー | **修正**：全 HTML に CSP（スクリプトは自オリジンのみ、外部への接続なし、画像は自オリジンと data/blob のみ。社内の画像サーバーは `CSP_IMG_SRC` で追加）。テストで CSP 違反 0 件 |
| B5 | **PreConfig.js で URL を null にしても効かない**（Init.js が「未設定なら既定値」を入れるため。`EXPORT_URL` だけ例外） | Wiki「Self-Hosting」、`Init.js` | **修正**：前の版の設定は一部が無効だった。PostConfig.js も差し替え、HTML 書き出し等のリンク先を自サーバーに。なお `VSS_CONVERT_URL` は v32.7.7 のソースに存在せず（Visio 変換はブラウザ内で実行）、Wiki の記述は古い |
| B6 | **外部への通信** | Wiki（Google API 等の既定動作） | 確認：埋め込み＋`stealth=1` で外部ホストへのリクエスト 0 件（テスト 08）。より厳しい `lockdown=1` もある |
| B7 | **draw.io の格納型 XSS。** 2026 年に CVE-2026-46642（29.7.12 で修正）、その修正の回避 CVE-2026-58504（30.2.5 以降で修正）など。リアルタイム同期では、細工した図形が全員のブラウザに即座に届く | CVE 情報、`SECURITY.md`（最新版のみサポート、バックポートなし） | **残（運用）**：draw.io を追従更新（A1・A2 とテストで安全に更新できる形にした）。CSP は被害を狭める。なお CryptPad 2026.10.2 の同梱 draw.io は 29.6.7 で、CVE-2026-46642 の影響範囲（29.7.12 未満）に入る。CryptPad は別オリジンのサンドボックスで動かしているため実際の影響は未確認 |
| B8 | **ALB の JWT 検証の細部。** signer（ALB の ARN）の検証、パディング付き base64url、署名検証を先に | AWS ALB 文書 | **修正**：signer と ES256 を必須に、`exp` を必須に。`TRUST_ALB_HEADERS=1` なら `ALB_ARN` 未設定で起動しない（未検証は変わらず） |
| B9 | **ALB のセッション切れと WebSocket。** `deny` 設定なら AJAX には 401 を返すが、WebSocket の挙動は文書にない。ログインは 15 分以内に終える必要がある | AWS ALB 文書 | **残**：AWS で実測が必要。切れたら再読み込みを促す処理を足す |
| B10 | **部屋の権限。** 部屋名を知っていれば誰でも入れる。draw.io の中継も「誰も認証しない」前提で、チャネルを暗号化して偽メッセージを捨てている。codedbyandre は部屋・利用者・期限入りの HMAC トークン | `P2PCollab.js` のコメント、codedbyandre `docs/contract.md` | **残**：部屋ごとの ACL か、署名付きトークン |
| B11 | **Teams や SharePoint のページに iframe で埋め込むと、サードパーティ Cookie／ストレージの分離で動かないことがある**（Firefox の Total Cookie Protection で BroadcastChannel が分断された事例） | fairkom `CHALLENGES.md` | **注意**：今の構成（同一オリジン）では起きない。他サイトへの埋め込みを考えるなら要検証 |

### C. 運用・保存

| # | 考慮点 | 根拠 | 状態 |
|---|---|---|---|
| C1 | **`app.min.js` が約 12 MB。** 圧縮しないと拠点からの初回表示が重い | codedbyandre（gzip を起動チェック項目にしている） | **修正**：gzip で配信（メモリにキャッシュ）。約 2,000 セルの図の参加時間が約 4 秒 → 約 3 秒 |
| C2 | **SharePoint は保存のたびに版が増える**（既定の上限は 1 ファイル 500 版。自動設定なら古い版を間引く） | SharePoint の版の上限の文書 | **修正**：Graph 保存は既定で最短 60 秒間隔（`GRAPH_SAVE_INTERVAL_SEC`）、内容が変わっていなければ保存しない |
| C3 | **Graph のスロットリング（429 と Retry-After）** | Microsoft Graph のスロットリング文書 | **修正（未検証）**：429/503 は Retry-After に従って再試行 |
| C4 | **Graph の権限と制約。** ファイル更新 API の文書ではアプリ権限の最小は Files.ReadWrite.All。Sites.Selected 等は明示的な付与が必要。秘密度ラベル付きファイルの置き換えはアプリのみ認証では不可。単純アップロードは 250 MB まで | Microsoft Graph 文書 | **修正（記述）**：前の版の「Sites.Selected を推奨」は根拠が弱かったので書き直し。PoC で要検証 |
| C5 | **社内標準アイコンの図形ライブラリ。** 自オリジンから `clibs` で配る。他サイトから読ませない | codedbyandre `docs/libraries.md` | **残**：構成図の精度を上げるなら有効 |
| C6 | **画像は文書と別に保存する**（data URL だと文書と同期メッセージが肥大化） | tldraw sync（アセットは別ストレージ）、CryptPad #1297 | **残** |
| C7 | **部屋の状態はメモリ上。** tldraw も既定のメモリ保存は再起動で失われ、本番では永続ストレージを推奨 | tldraw sync | **残**（既存の注意事項のまま） |
| C8 | **放置されたタブ。** draw.io は 30 分操作がないとリアルタイム接続を止める | `DrawioFileSync.inactivityTimeoutSeconds` | **残**（必要なら） |

## この版で追加したテスト

- 07-edge-cases：ページの同時移動・名前変更・削除／コンテナ削除と同時の子の追加／削除された図形への同時接続（線が見えるか）／スタックレイアウトへの同時追加／メタデータ付きの値
- 08-security：別オリジン・Origin なしの WebSocket 拒否／古い版のクライアントの拒否／不正メッセージの破棄と流量超過での切断／部屋の人数上限／CSP・gzip・ETag／外部ホストへの通信がないこと／全選択を共有しないこと
- 05-stress に「操作が止まった後に op が増え続けないこと」（A3 の変更で送信が止まらなくなっていないか）を追加
