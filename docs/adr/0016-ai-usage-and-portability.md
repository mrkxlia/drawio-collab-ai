# 0016. トークン・料金の表示と、LLM 接続層の可搬性（Converse・Foundry・LiteLLM）

- 状態：採用（2026-12-06 実装。Foundry は実環境で未確認）
- 日付：2026-12-05（提案）、2026-12-06（実装）
- 関連：[0012](0012-ai-provider-layer.md)、[0013](0013-ai-room-chat-audit-limits.md)

## 背景

利用者の要望（2026-12-05）：

- トークンや料金を表示できる機能がほしい
- LLM の接続層の可搬性を上げたい。Azure Foundry や LiteLLM、Claude 以外のモデルを使う場合もありうる。他のモデルは Bedrock で試してほしい

予算は設けない決定（[0013](0013-ai-room-chat-audit-limits.md)）なので、使いすぎに気づくには費用の見える化が要ります。

## 決定

- **料金の見積もり**：トークン数に定価（USD／100 万トークン）を掛ける。Claude の単価は表に持ち（`server/ai/pricing.mjs`）、`AI_PRICE=入力,出力[,キャッシュ書き込み,キャッシュ読み込み]` で上書き・追加できる。単価の分からないモデルはトークン数だけ示す。割引・リージョンの加算・段階料金は含めない（見積もりと明示）
- **表示**：依頼ごとにトークン（入力・出力・キャッシュ）と料金を、実行中も逐次チャットに出し、部屋の全員に見せる。部屋の累計も出す。監査ログに料金を残し、`npm run ai-usage` で月ごと（日・人・部屋・モデル別）に集計する
- **接続層の拡張**：
  - `bedrock-converse`：Bedrock の Converse API で、Claude 以外のモデル（Amazon Nova、OpenAI gpt-oss、Qwen、Mistral、Kimi など）も同じツールで使う（`@aws-sdk/client-bedrock-runtime`）
  - `foundry`：Microsoft Foundry の Claude（公式 `@anthropic-ai/foundry-sdk`、任意の依存）
  - `openai`（OpenAI 互換）を LiteLLM・Azure 向けに広げる：追加のヘッダー（`AI_EXTRA_HEADERS`）、`api-version`、`max_completion_tokens`、`stream_options` を送らない設定、キャッシュされたトークンを入力から分けて数える
  - `anthropic` は `AI_BASE_URL` で Messages API を話す中継（LiteLLM の `/v1/messages` など）にもつなげる。中継が受け付けない項目は `AI_THINKING=off`・`AI_EAGER_TOOLS=0`・`AI_FALLBACKS=0` で外せる
  - 添付できる種類を `AI_ATTACHMENTS` で絞れる（画像を読めないモデルなど）。モデルが添付を断ったときは「このモデルは添付した資料の種類を読めません」と出す
  - モデルの違いの吸収：改行を「\」と「n」の 2 文字で送ってくるモデル（gpt-oss）があったので、ラベルの中の `\n` は改行に直す

## 検討した他の案

- **LiteLLM を必須の中継にする**：1 つの中継で多くのモデルを扱えるが、中継の運用が増え、Claude 固有の機能（キャッシュ・thinking・PDF）が薄まる。OpenAI 互換の接続先の 1 つとして扱う
- **料金を取得元の API から取る**：接続先ごとに方法がばらばらで、オンプレのモデルには料金がない

## 結果（実機、東京リージョンの Bedrock、2026-12-06）

同じ依頼（`arch.pptx` を添付し「このスライドの構成図を AWS のアイコンで draw.io に描いて」）をアプリ全体で流した。

| 接続 | モデル | 時間 | トークン（入力／出力／キャッシュ） | 料金の表示 | 仕上がり |
|---|---|---|---|---|---|
| `bedrock` | Claude Sonnet 4.6 | 35 秒 | 13.5k / 5.2k / 12.5k | 約 $0.134（約 21 円） | 最も良い。VPC と AZ を AWS のグループ枠で描いた |
| `bedrock-converse` | Amazon Nova 2 Lite | 7 秒 | 2.2k / 0.7k / 11.9k | 料金は不明（`AI_PRICE` で設定可） | 配置はスライドどおり。VPC の名前の位置がずれ、インターネットのラベルが抜けた |
| `bedrock-converse` | OpenAI gpt-oss-120b（添付は文字だけ） | 14 秒 | 19.6k / 2.6k / 0 | 不明 | 構成は合う。ラベルの改行が「\n」のまま出た（直した） |
| `bedrock-converse` | Qwen3-VL 235B | 14 秒 | 11.6k / 0.9k / 0 | 不明 | VPC を枠でなくアイコンで描き、図形が重なった |
| LiteLLM 1.108.15 → `openai` | Nova 2 Lite | 9 秒 | 12.8k / 0.7k / 0 | 不明 | 提案まで動いた |
| LiteLLM 1.108.15 → `anthropic` | Claude Sonnet 4.6 | 55 秒 | 15.2k / 7.5k / 12.5k | 約 $0.161 | 提案まで動いた（thinking・キャッシュも通った） |

- ほかに Converse で Mistral Large 3、Kimi K2.5、Claude Haiku 4.5 が、図形を探すツールを正しく呼べた（1 ターンのみの確認）
- **品質は Claude が明らかに上**。ほかのモデルは速く安いが、配置の崩れや枠の使い方の誤りが出る。Claude 以外を使うなら、提案を確認してから適用する仕組み（[0009](0009-ai-propose-and-approve.md)）が前提
- 単価の確信度：Claude 5 系は claude-api スキルの資料による（高）。Sonnet 4.6・Haiku 4.5 は資料になく、公表値（$3/$15、$1/$5）を入れた（中）。Bedrock の日本リージョンの加算などは含まない
- Foundry は偽のサーバーでの契約テストだけ（Azure の環境がないため）
- LiteLLM は PyPI で乗っ取られた版が出た前例があるので、公開から 2 週間以上たった版を固定して使う

## 追記（2026-12-06）：送る前の料金の目安

利用者が 51 ページ・4.5MB の PDF を添付したところ、1 回の依頼で約 $0.90（約 139 円。平均の約 7 倍）かかった（PDF だけで約 9.3 万トークン、ツールの往復 5 回で読み直し）。予算は設けない決定（[0013](0013-ai-room-chat-audit-limits.md)）なので、止めるのではなく、送る前に見えるようにした（利用者が案 A を選択。ほかの案：入力の上限、PDF のページ指定、PDF を文字だけで読む）。

- 添付があるか図が大きい依頼は、送る前に `/ai/estimate` で入力のトークン数を出す。Claude API 直・Foundry は数え上げ機能で正確に、Bedrock（InvokeModel にはその操作がない）などは概算（システムプロンプトとツール 3,000、PDF 1 ページ 1,800、画像 1,600、日本語 1 文字 1、ほかは 3.5 文字で 1）。実例の PDF で概算 94.8k（実測約 9.3 万）
- 料金の目安は「資料と図を 1 回読む（キャッシュ書き込み）〜往復 6 回の読み直し＋伸びる会話 4 万＋出力 2 万」の幅。実例で $0.39〜$0.95（実際 $0.90）
- 資料と図の読み込みの部分が `AI_CONFIRM_USD`（既定 0.3 ドル）以上なら、確認してから送る（キャンセルなら添付は残る）
- 実行中は状況の表示に経過秒数を出す（1 回のモデル呼び出しが 30 秒以上かかると、止まったように見えたため）

## 追記（2026-12-06）：GPT・Gemini

利用者の要望「Claude 以外に GPT や Gemini 等他のモデルでもできるようにして」。

- `AI_PROVIDER=gpt`（OpenAI の API）と `AI_PROVIDER=gemini`（Google の OpenAI 互換の窓口）を足した。中身は OpenAI 互換の接続で、接続先と癖（GPT は `max_completion_tokens`、Gemini は簡単なツール定義）を既定で入れたもの
- PDF はサーバーで「文字＋ページ画像」に変えるので、画像を読めるモデルならどれでも使える（[0021](0021-document-reading.md)）。ページ画像の渡し方・画像を読めないモデル・応答しないモデル（時間制限 `AI_TIMEOUT_SEC`）の違いもサーバーが吸収する
- 実機：Bedrock の gpt-oss-120b と Qwen3-VL で、PDF からの描き起こしまで動いた。Bedrock の GPT-5.x／6 系はこのアカウントでは使えず、Gemma は応答しなかった。OpenAI の API と Gemini はキーがなく、偽のサーバーでの契約テストまで（docs/DOC-INGEST.md の「他のモデル」）

## 追記（2026-12-07）：Azure Foundry の GPT を Responses API で

利用者の要望：「Azure Foundry の GPT や Claude も使えるようにして」。Claude は `foundry` で接続済み。GPT は `openai`（Chat Completions）でつなぐ想定だったが、Microsoft の文書では、新しい GPT はツールを Chat Completions で使えない（gpt-6-astra・gpt-6.1-sol・gpt-6.2 系は Responses API だけ、gpt-6-sol などは `reasoning_effort` が `none` のときだけ）。

- `AI_PROVIDER=foundry-gpt` を足し、Responses API で呼ぶ（`server/ai/responses.mjs`、`fetch` だけで依存は増やさない）
- `store: false` で送り、モデルの出力（暗号化された推論を含む）をそのまま次の呼び出しに付ける。これは Microsoft と OpenAI の文書の指定どおり
- ツールの結果の画像は、結果の後ろのメッセージに置く（Azure の文書にあるのは文字の結果だけ）
- 選ばなかった案：`foundry` だけにしてデプロイ名から Claude か GPT かを当てる（デプロイ名は自由に付けられるので外れる）、画面でモデルを選ぶ（頼まれていない）、Entra ID の認証（依存が増える。必要になったら足す）
- 残ること：Azure の環境がなく、実機では未確認（確信度：中）。`gpt`（OpenAI 直）は Chat Completions のままなので、同じ新しいモデルではツールが使えない見込み
- 確かめ方：単体テスト `server/ai/responses.test.mjs`
