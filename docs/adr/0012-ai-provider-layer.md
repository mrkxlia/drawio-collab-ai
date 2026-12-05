# 0012. LLM の接続層：Claude を既定に差し替え可能、キーはサーバーだけ

- 状態：採用（可搬性の拡張は [0016](0016-ai-usage-and-portability.md) で提案中）
- 日付：2026-12-05
- 関連：docs/AI-DESIGN.md 3.3・8 章・14.5、README「AI アシスタント」、コミット ebfb56d・a74058e

## 背景

利用者の選択は「**Claude ＋差し替え可能**」（最初の質問への回答）、既定モデルは **Sonnet**、図の内容を社外の LLM に送ってよい（AI-DESIGN.md 11 章への回答）。社内では Bedrock（AWS 内で完結）や Azure OpenAI・Ollama を使う場合もありえます。next-ai-draw-io はブラウザに自分のキーを入れる方式も許していますが、社内利用ではキーの漏洩が問題です。

## 決定

- **API キーと接続先はサーバーの環境変数だけ**に置き、ブラウザには渡さない（E2E でブラウザが受け取った全通信にキーが含まれないことを検査）
- メッセージの内部表現は **Claude の content block** に揃え、接続先ごとのアダプタで変換する：
  - `anthropic`：公式 SDK（`@anthropic-ai/sdk`）。既定 `claude-sonnet-5-5`、`thinking: adaptive`、`effort: medium`、システムプロンプトと最初のメッセージにキャッシュ、ツール引数のストリーミング（`eager_input_streaming`）、安全上の拒否時のサーバー側フォールバック
  - `bedrock`：Bedrock の Claude（`@anthropic-ai/bedrock-sdk`、任意の依存）。呼び出し口は Mantle と InvokeModel の 2 つ。モデル ID が `jp.` `global.` などの推論プロファイルなら InvokeModel を自動で選び、`AI_BEDROCK_ENDPOINT` で明示もできる
  - `openai`：OpenAI 互換（`fetch` と SSE の解析を自前）。Azure OpenAI・Ollama・vLLM など
  - `mock`：テスト用の台本（テスト用フックのときだけ）
- 接続先ごとにできること（`accepts`：画像・PDF）を持ち、できない添付は依頼の前に断る（[0014](0014-ai-attachments.md)）
- エラーは種類（混雑・認証・接続・上流・依頼の誤り）に分けて画面に出し、上流のエラー文は出さない

## 検討した他の案

- **ブラウザに利用者のキーを入れる（next-ai-draw-io の方式の 1 つ）**：社内でキーが漏れる
- **OpenAI 互換も公式 `openai` SDK を使う**：Ollama などの挙動の差（ツール引数が文字列でなくオブジェクトで来る等）を吸収するアダプタはどのみち要るので、fetch で自前にした（確信度：中）
- **Bedrock は Mantle だけ**：実機の確認で、利用者のアカウントでは Mantle が Sonnet 4.6 も含めて 404、InvokeModel だけが通った。Claude 5 系は「not available for this account」。AWS の管理画面では使える表示になっていても、実際に呼ぶまで分からない

## 結果

- 良い点：接続先を環境変数で切り替えられる。実機（Bedrock、`jp.anthropic.claude-sonnet-4-6`）で、新規作成・追記・資料からの描き起こしまで動いた
- 悪い点・リスク：Claude API 直・Claude 5 系・Azure OpenAI・Ollama は実環境で未確認。モデルは提供終了になりうるので `AI_MODEL` の見直しが要る（docs/UPGRADE.md 5 章）
- 確かめ方：単体テスト（偽の API サーバーでリクエストの形・ストリーミングの結合・エラーの分類）、E2E 12（キーがブラウザに届かない）
