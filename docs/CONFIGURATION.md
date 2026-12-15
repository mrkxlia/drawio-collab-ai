# 設定（環境変数）

設定はすべて環境変数です。Docker では `docker-compose.yml` の `environment` に書きます。既定のままなら、どれも設定しなくても動きます（AI は無効）。

- [基本](#基本)
- [アクセスと防御](#アクセスと防御)
- [保存と版の履歴](#保存と版の履歴)
- [AI：接続先とモデル](#ai接続先とモデル)
- [AI：資料の読み方](#ai資料の読み方)
- [AI：料金の表示と上限](#ai料金の表示と上限)
- [AI：指示・定型・画面](#ai指示定型画面)
- [AI：監査ログ](#ai監査ログ)
- [AI：中継や互換 API 向けの細かい設定](#ai中継や互換-api-向けの細かい設定)

## 基本

| 変数 | 既定 | 意味 |
|---|---|---|
| `PORT` / `HOST` | 8080 / 0.0.0.0 | 待ち受け |
| `DATA_DIR` | `data` | 図（`<room>.drawio`）、op ログ（`oplog/`）、版の履歴（`history/`）、リンク用の鍵（`.room-secret`） |

## アクセスと防御

| 変数 | 既定 | 意味 |
|---|---|---|
| `ACCESS_MODE` | `open` | `open`：ルーム名を知っていれば誰でも編集（`?view=1` は閲覧表示だけで強制しない）。`link`：編集用／閲覧用のリンクでだけ開ける（サーバーが役割を強制） |
| `ROOM_SECRET` | 自動生成 | `link` モードのリンクの署名鍵。未設定なら `DATA_DIR/.room-secret` に生成。変えると配ったリンクがすべて無効になる |
| `LINK_DAYS` | 0 | `link` モードで新しく作るリンクの既定の有効日数（0：期限なし）。共有ダイアログで 1 日〜1 年を選べる。リンクから作るリンクは、元のリンクより長くならない |
| `LINK_MAX_DAYS` | 0 | リンクの有効日数の上限（0：上限なし）。設定すると期限なしのリンクは作れない |
| `ALLOWED_ORIGINS` / `CSP_IMG_SRC` | ― | WebSocket を許可するオリジン／CSP で許可する画像の取得先 |
| `MAX_CLIENTS_PER_ROOM` / `RATE_LIMIT_PER_SEC` / `RATE_LIMIT_BURST` | 50 / 100 / 500 | 部屋の人数上限と流量制限 |
| `EDITOR_SLOTS` | 10 | 部屋の枠のうち、編集者だけが使える数（閲覧リンクで部屋を埋めて編集者を締め出せないように） |
| `MAX_CLIENTS_PER_USER` | 0（無制限） | 1 人（ALB のログイン、なければアドレス。IPv6 は /64）が 1 つの部屋に開ける接続の数。NAT の後ろでは全員が同じアドレスになるので、ログインのない構成では大きめにする |
| `MAX_ROOMS` | 1000 | メモリに置く部屋の数。超えると、誰もいない保存済みの部屋から外す。外せる部屋がなければ新しい部屋の接続を断る |
| `CONNECT_BURST` | 60 | 1 つのアドレスから続けて開ける接続の数。その後は 1 秒に 1 つ。リバースプロキシの後ろでは `TRUST_PROXY` を設定する（しないと全員がプロキシのアドレスで数えられ、再起動後の一斉の再接続が待たされる） |
| `MAX_UNSAVED_MB` | 512 | 全部屋の、まだスナップショットになっていない編集の合計の上限（1 部屋の上限は `MAX_UNSAVED_PER_ROOM_MB`）。超えた接続は切る。保存している文字列がメモリで占める大きさで数える（U+00FF を超える文字を含むと 1 文字 2 バイト） |
| `MAX_UNSAVED_PER_USER_MB` | 128 | 上のうち 1 人（`MAX_CLIENTS_PER_USER` と同じ数え方）が全部屋で占められる量。1 人で全体を埋めて、ほかの全員の編集を止められないように |
| `MAX_QUEUED_MB` | 512 | 全接続の送信待ちの合計。超えそうな 1 MB 超の入室では、まず送信待ちの多い（1 MB 超の）接続から切り、それでも収まらなければ入室を断る。1 接続の送信待ちが 32 MB を超えたとき、1 MB 超の送信待ちが 15 秒間まったく減らないときも、その接続を切る |
| `MAX_DIAGRAM_MB` | 64 | 図（スナップショット）の大きさの上限。1 メッセージ（8 MB）を超える図は分けて送る。超えた図は保存できず、未保存の編集が下の上限に達すると閲覧専用になる |
| `SHUTDOWN_TIMEOUT_SEC` | 20 | 停止（SIGTERM）のとき、部屋の保存を待つ秒数。超えたら終了コード 1 で終わる（未保存の編集は op ログに残り、次の起動で戻る） |
| `MAX_UNSAVED_PER_ROOM_MB` | 100 | 1 部屋の、まだスナップショットになっていない編集の上限。達したら切断せず、その部屋を保存できるまで閲覧専用にする |
| `MAX_SNAPSHOTS_MB` | 1024 | 全部屋のスナップショット（と入室用の写し）の合計。超えそうなときは誰もいない保存済みの部屋から外し、それでも収まらなければスナップショットを受け取らない |
| `BODY_TIMEOUT_MS` | 120000 | AI への依頼など、リクエスト本文を受け取りきるまでの時間。受信中の本文は 1 人 96 MB・全体 384 MB まで（遅く送る接続が枠を占めないように、処理の枠は受け取ったあとに取る） |

| `SANDBOX_MEMORY_MB` | 1024 | 資料を解析する子プロセスの常駐メモリの上限（ADR 0021） |
| `TRUST_PROXY` | 0（ALB の認証を使うときは 1） | 前段のプロキシの段数。Caddy や nginx の後ろなら `1`。AI の上限で人を見分けるために `X-Forwarded-For` を使う。プロキシなしで設定すると、アドレスを偽れる |
| `TRUST_ALB_HEADERS` / `AWS_REGION` / `ALB_ARN` | ― | ALB+Cognito の認証結果を使う（[DEPLOY.md](DEPLOY.md)） |

外部に公開するときの組み合わせは [DEPLOY.md](DEPLOY.md#外部に公開する) にあります。

## 保存と版の履歴

| 変数 | 既定 | 意味 |
|---|---|---|
| `STORAGE` | `file` | 図と版の履歴の保存先：`file`（`DATA_DIR`。Docker ホストのローカル）／`s3`（下の `S3_*`） |
| `S3_BUCKET` / `S3_PREFIX` / `S3_SAVE_INTERVAL_SEC` | ― / ― / 5 | `STORAGE=s3` のバケット・キーの接頭辞（例 `drawio/`）・1 つの図を保存する最短の間隔。リージョンは `AWS_REGION`、認証は AWS の標準の順（タスクロールなど）。S3 互換のサービスは `S3_ENDPOINT` と `S3_FORCE_PATH_STYLE=1` |
| `HISTORY_INTERVAL_SEC` | 300 | 自動の版を保存する最短間隔 |
| `HISTORY_MAX_AUTO` | 200 | 自動の版の最大数（直近 1 日は全部、1 週間までは 1 時間に 1 つ、それより前は 1 日に 1 つに間引き） |
| `MAX_STORED_ROOMS` | 10000 | 保存されている部屋（図）の数がこれに達したら、新しい部屋を作らせない（既存の部屋は開ける）。0 で無制限 |
| `MAX_DATA_GB` | 10 | `DATA_DIR` 全体（図・版・op ログ・チャット・監査ログ）と、`STORAGE=s3` なら `S3_PREFIX` の下の合計。達したら新しい部屋を作らせない。0 で無制限 |
| `NEW_ROOMS_PER_HOUR` | 60 | 1 人（ALB のログイン、なければアドレス。IPv6 は /64）が 1 時間に開ける新しい部屋の数。0 で無制限 |
| `QUOTA_CHECK_SEC` | 300 | 保存量を測り直す間隔。S3 では一覧の取得（1,000 件ごとに 1 リクエスト）になる |

## AI：接続先とモデル

| 変数 | 既定 | 意味 |
|---|---|---|
| `AI_PROVIDER` | `ANTHROPIC_API_KEY` があれば `anthropic`、なければ無効 | `anthropic`（Claude API。`AI_BASE_URL` で LiteLLM など Messages API を話す中継にも）／`bedrock`（Amazon Bedrock の Claude）／`bedrock-converse`（Bedrock の Converse API。GPT・Nova・gpt-oss・Qwen・Mistral・Kimi・Gemma・Claude などのモデル）／`foundry`（Azure Foundry の Claude）／`foundry-gpt`（Azure Foundry の GPT、Responses API）／`gpt`（OpenAI の API。`AI_API_KEY`・`AI_MODEL`）／`gemini`（Google の Gemini、OpenAI 互換の窓口。`AI_API_KEY`・`AI_MODEL`）／`openai`（OpenAI 互換の Chat Completions：LiteLLM・Ollama・vLLM など）／`off` |
| `ANTHROPIC_API_KEY` | ― | `anthropic` のキー（`ANTHROPIC_AUTH_TOKEN` や `ant auth login` のプロファイルでも可） |
| `AI_MODEL` | `claude-sonnet-5-5`（bedrock は `anthropic.claude-sonnet-5-5`） | モデル。Foundry ではデプロイ名。`foundry-gpt`・`gpt`・`gemini`・`openai` では必須 |
| `AI_EFFORT` | `medium` | 考える深さ（`low`〜`max`）。Claude と `foundry-gpt`。`foundry-gpt` では、設定しなければモデルの既定（使える値はモデルで違う） |
| `AWS_REGION`（または `AI_AWS_REGION`） | ― | `bedrock` のリージョン。資格情報は AWS の標準の順（IAM ロール・プロファイル・環境変数） |
| `AI_BEDROCK_ENDPOINT` | モデル ID が `jp.` `global.` `us.` などで始まれば `invoke`、それ以外は `mantle` | `bedrock` の呼び出し口。`mantle`（Bedrock の Messages API）／`invoke`（InvokeModel。推論プロファイル ID はこちらでだけ使えます） |
| `AI_BASE_URL` / `AI_API_KEY` / `AI_API_KEY_HEADER` | ― / ― / `authorization` | `openai` の接続先（例 `http://localhost:11434/v1`）とキー。Azure OpenAI は `AI_API_KEY_HEADER=api-key` |
| `AI_FOUNDRY_RESOURCE` / `AI_API_KEY` | ― | `foundry`・`foundry-gpt` のリソース名（`https://<名前>.services.ai.azure.com` の `<名前>`。`AI_BASE_URL` で URL を直接指定も可）とキー |

## AI：資料の読み方

| 変数 | 既定 | 意味 |
|---|---|---|
| `AI_DOC_READING` | `auto` | PDF の読み方の既定：`auto`（全ページの文字＋AI が必要なページを画像で見る）／`images`（Claude は PDF をそのまま、ほかは文字＋最初の 20 ページの画像）／`native`（Claude には常にそのまま）。docs/DOC-INGEST.md |
| `AI_OFFICE_CONVERTER_URL` | ― | Office → PDF の変換コンテナ（Gotenberg）の URL。`docker-compose.yml` では `http://office-converter:3000`。設定すると Office のスライド・ページを AI が画像でも見られ、古い形式も読める |
| `AI_ATTACHMENTS` | 接続先が読めるもの全部 | 添付を絞る：`image,pdf`／`image`／`none`（画像を読めないモデルなど） |

## AI：料金の表示と上限

| 変数 | 既定 | 意味 |
|---|---|---|
| `AI_PRICE` | Claude は表から | 料金の単価（USD／100 万トークン）：`入力,出力[,キャッシュ書き込み,キャッシュ読み込み]`。表にないモデル（Nova・gpt-oss など）は、これを設定すると料金が出る |
| `AI_JPY_PER_USD` | ― | 設定すると料金に円の目安も出す（例 `155`） |
| `AI_LIMIT_USD_DAY` | 10 | AI の 1 日の利用上限（USD、サーバー全体の合計）。`0` で無効 |
| `AI_LIMIT_USD_DAY_USER` | 3 | 1 人の 1 日の利用上限（USD）。`0` で無効。1 人は、ログインがあればその ID、なければ IP アドレスで見分ける。単価の分からないモデルは入力 $3・出力 $15 とみなす（無料のモデルは `AI_PRICE=0,0`） |
| `AI_CONFIRM_USD` | 0.3 | 添付があるか図が大きい依頼は、送る前にトークン数と料金の目安を出す。資料と図の読み込み（往復での読み直しを含む）の目安がこの額（USD）以上なら、確認してから送る |
| `AI_PROMPT_MAX_CHARS` | 4000 | 依頼文の最大の文字数（4,000〜100,000）。範囲外は 4,000。依頼文は部屋の全員のチャットに出て、チャットの記録にも残る。長い資料は、入力欄に貼ると 1,500 文字以上で資料（`貼り付けた文章.md`）として添付されるので、上限を上げなくても渡せる。貼り付けは上限を上げても添付になるので、上限が効くのは手で打つ依頼文だけ |
| `AI_MAX_TOKENS` / `AI_MAX_STEPS` | 32000 / 8 | 1 回の出力の上限／1 依頼でのモデル呼び出し回数の上限 |
| `AI_TIMEOUT_SEC` | 600 | 1 回のモデル呼び出しの上限（秒）。超えたら止めて「時間内に応答しませんでした」と出す |

上限は料金の見積もり（定価）で数える目安です。超えると、AI を呼ぶ前に断ります。1 日は UTC の日付で、日本では朝 9 時に戻ります。詳しくは [ADR 0027](adr/0027-ai-daily-limits.md)。

## AI：指示・定型・画面

| 変数 | 既定 | 意味 |
|---|---|---|
| `AI_INSTRUCTIONS_FILE` / `AI_INSTRUCTIONS` | ― | 全部屋の AI に付ける管理者の指示（テキストファイル、または環境変数に直接。最大 8,000 字）。固定のシステムプロンプトの後ろに足す（ADR 0024） |
| `AI_PRESETS_FILE` | 組み込みの 6 件 | 定型の依頼の一覧（JSON：`[{"label":"配置を整える","prompt":"..."}]`、最大 30 件） |
| `AI_LAYOUT_CHECKS` | 1 | AI が答え終わったあと、追加・移動した図形の重なり・はみ出しを点検して直させる回数（`0` で無効、最大 3）（ADR 0023） |

## AI：監査ログ

| 変数 | 既定 | 意味 |
|---|---|---|
| `AI_AUDIT_PROMPTS` | 1 | 監査ログに依頼文を残す（`0` でハッシュだけ） |
| `AI_AUDIT_KEEP_DAYS` | 0 | AI の監査ログ（日ごとのファイル）を残す日数。過ぎたファイルは削除（`0` で削除しない） |
| `AI_CHAT_FILE_KB` | 1024 | 部屋の AI チャットのファイルがこの大きさを超えたら、最近の 200 件で書き直す |
| `AI_AUDIT_STDOUT` | 0 | `1` で AI の監査ログを標準出力にも 1 行ずつ書く（`AUDIT {json}`。ECS Fargate で CloudWatch Logs に残すため） |

## AI：中継や互換 API 向けの細かい設定

| 変数 | 既定 | 意味 |
|---|---|---|
| `AI_API_VERSION` / `AI_MAX_TOKENS_PARAM` / `AI_EXTRA_HEADERS` / `AI_STREAM_USAGE` | ― / `max_tokens` / ― / 1 | `openai` の追加設定：旧形式の Azure OpenAI の `?api-version=`／新しい OpenAI のモデルは `max_completion_tokens`／中継に送る追加のヘッダー（JSON。例 `{"x-litellm-tags":"drawio"}`）／`0` で `stream_options` を送らない（受け付けない中継向け。トークン数は出なくなる） |
| `AI_THINKING` / `AI_EAGER_TOOLS` | on / 1 | `off` / `0` で、Claude の thinking・ツール引数のストリーミングを送らない（それらを受け付けない中継向け）。中継の前では `AI_FALLBACKS=0` も |
| `AI_TOOL_SCHEMA` | `gemini` なら `simple` | `simple` でツール定義から自由形式の対応表（`additionalProperties`）を外す（Gemini など JSON Schema の一部しか受けないモデル向け。LiteLLM 越しの Gemini にも） |
| `AI_CACHE` | Claude と Nova は 1 | `bedrock-converse` でキャッシュの目印を付けるか（付けると断るモデルがある） |
| `AI_FALLBACKS` | 1 | Claude API で安全上の理由で断られたとき、別モデルで続ける（サーバー側フォールバック）。`0` で無効 |

社内のプロキシ経由で外に出る場合は、Node.js 24 以上で `NODE_USE_ENV_PROXY=1` と `HTTPS_PROXY` を設定します（未検証）。
