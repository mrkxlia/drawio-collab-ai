# 0016. トークン・料金の表示と、LLM 接続層の可搬性（Converse・Foundry・LiteLLM）

- 状態：提案（実装中）
- 日付：2026-12-05
- 関連：[0012](0012-ai-provider-layer.md)、[0013](0013-ai-room-chat-audit-limits.md)

## 背景

利用者の要望（2026-12-05）：

- トークンや料金を表示できる機能がほしい
- LLM の接続層の可搬性を上げたい。Azure Foundry や LiteLLM、Claude 以外のモデルを使う場合もありうる。他のモデルは Bedrock で試してほしい

予算は設けない決定（[0013](0013-ai-room-chat-audit-limits.md)）なので、使いすぎに気づくには費用の見える化が要ります。

## 決定（予定。実装して確かめたら「採用」にする）

- **料金の見積もり**：トークン数に定価（USD／100 万トークン）を掛ける。Claude の単価は表に持ち（`server/ai/pricing.mjs`）、`AI_PRICE=入力,出力[,キャッシュ書き込み,キャッシュ読み込み]` で上書き・追加できる。単価の分からないモデルはトークン数だけ示す。割引・リージョンの加算・段階料金は含めない（見積もりと明示）
- **表示**：依頼ごとにトークン（入力・出力・キャッシュ）と料金を、実行中も逐次チャットに出し、部屋の全員に見せる。部屋の累計も出す。監査ログに料金を残し、`npm run ai-usage` で月ごと（日・人・部屋・モデル別）に集計する
- **接続層の拡張**：
  - `bedrock-converse`：Bedrock の Converse API で、Claude 以外のモデル（Amazon Nova、OpenAI gpt-oss、Qwen、Mistral、Kimi など）も同じツールで使う（`@aws-sdk/client-bedrock-runtime`）
  - `foundry`：Microsoft Foundry の Claude（公式 `@anthropic-ai/foundry-sdk`、任意の依存）
  - `openai`（OpenAI 互換）を LiteLLM・Azure 向けに広げる：追加のヘッダー、`api-version`、`max_completion_tokens`、キャッシュされたトークンの扱い
  - 添付できる種類を接続先ごとに環境変数で絞れるようにする

## 検討した他の案

- **LiteLLM を必須の中継にする**：1 つの中継で多くのモデルを扱えるが、中継の運用が増え、Claude 固有の機能（キャッシュ・thinking・PDF）が薄まる。OpenAI 互換の接続先の 1 つとして扱う
- **料金を取得元の API から取る**：接続先ごとに方法がばらばらで、オンプレのモデルには料金がない

## 現時点で確かめたこと

- Converse で 6 モデル（Nova 2 Lite、gpt-oss-120b、Qwen3 235B、Mistral Large 3、Kimi K2.5、Claude Haiku 4.5）が、図形を探すツールを正しく呼べた（東京リージョン）
- 単価の確信度：Claude 5 系は claude-api スキルの資料による（高）。Sonnet 4.6・Haiku 4.5 は資料になく、公表値（$3/$15、$1/$5）を入れた（中）
