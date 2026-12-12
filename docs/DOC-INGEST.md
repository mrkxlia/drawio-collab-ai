# 資料（PDF・Office）を AI に効率よく読ませる方法（調査と実装、2026-12-06）

関連：[ADR 0021](adr/0021-document-reading.md)、[ADR 0014（資料の添付）](adr/0014-ai-attachments.md)、`server/ai/documents.mjs`・`pdf.mjs`

## きっかけ

51 ページ・4.5MB のスライドの PDF（AWS Hands-on for Beginners）を添付して「添付した資料をもとに図を作って」と頼むと、**約 0.90 ドル（約 139 円）・約 3 分**かかった（Bedrock の Claude Sonnet 4.6）。AI が実際に使ったのはスライド 25 の 1 枚だけだった。

利用者の要望：

- 図形だけでなく、資料の中身の**文字を絵にしたい**（手順・概念・関係を図に）
- **画像としても理解したい**ケースもある（図・画面写真・配置）
- Claude 以外（GPT・Gemini など）でもできるように

## 実測（同じ 51 ページの PDF）

| 渡し方 | 入力の量 | 準備 |
|---|---|---|
| PDF をそのまま（Claude は各ページを文字＋画像で読む） | 約 9.3 万トークン | ― |
| PDF の文字だけ（PDF.js で抽出、日本語のフォント表あり） | **約 7,300 トークン（8%）** | 1.5〜2.3 秒 |
| 各ページの 1 行目（目次の代わり） | 約 500 トークン | ― |
| ページ 1 枚を画像（1280×720 の JPEG） | 約 1,200 トークン、45〜80KB | 0.2〜0.5 秒 |

- スライドは全ページが何かしらの画像を描いている（背景・ロゴ）ので、「画像のあるページだけ画像で」という単純な判定は使えない
- 文字の抽出は日本語のフォント対応表（CMap）を渡さないと日本語が抜ける（最初の試行で発生）

## 調べた手法

| 手法 | 内容 | 長所 | 短所 |
|---|---|---|---|
| A. そのまま渡す（今までの方式） | Claude の PDF 入力（各ページの文字と画像）。公式文書では 1 ページ 1,500〜3,000 トークン＋画像 | 図も配置も読める。実装が要らない | 高い。Claude 以外（OpenAI 互換など）は PDF を受けない／受け方がばらばら |
| B. 文字に変換して渡す | PDF.js・MarkItDown・Docling・Unstructured などで文字（Markdown）に | 1/10 以下。どのモデルでも読める | 図・画面写真・配置が消える |
| C. 段階的に見せる（progressive disclosure） | 全ページの文字（または目次）を渡し、必要なページだけ AI が道具で取りに行く（PageIndex などの考え方、claude-api スキルの費用削減の指針「大きな資料は道具の後ろに置く」） | 安く、必要なところは画像で正確に読める。どのモデルでも | 道具の往復が増える。AI が見るべきページを外すことがある |
| D. ページを画像にして渡す | ページを描画して画像に（1 枚約 1,200 トークン） | 画像を読めるモデルならどれでも。スキャンした PDF も読める | 全ページだと高い |
| E. Files API | 一度アップロードして ID で参照 | 送り直しが要らない | Claude API 直のみ（Bedrock 不可）。料金は変わらない |

変換ツールの比較（公開の比較記事による。確信度：中）：MarkItDown は Office に強く軽いが PDF は文字だけ、Docling は表や読む順序に強いが遅い（同じ PDF で 6.6 秒対 0.35 秒）、Unstructured は要素の種類に分ける。どれも Python で、このサーバー（Node.js）に入れるには別の実行環境が要る。Node.js では PDF.js（Apache-2.0、Mozilla）がページごとの文字と描画の両方をこなせる。

## 決めた方式（C を既定に、A と D を選べる）

| 読み方 | 内容 | 使いどころ |
|---|---|---|
| **自動（既定）** | 全ページの文字（ページ番号つき）を渡し、図や配置が大事なページは AI が `view_pages` で画像を取りに行く（1 回 4 枚、1 依頼 12 枚まで）。文字のない PDF（スキャン）は最初の 12 ページを画像で | ほとんどの資料 |
| **画像でも読む** | Claude：PDF をそのまま（A）。ほかのモデル：文字＋最初の 20 ページの画像（D） | 図・画面写真が中心の資料 |
| 管理者の設定 | `AI_DOC_READING=images`（既定を「画像でも読む」に）／`native`（Claude には常にそのまま） | ― |

- Office（PowerPoint・Word・Excel）は今までどおりサーバーで文字にする（PowerPoint は図形の位置とつながりも）。中の画像も渡す
- AI への指示に「文章で書かれた内容（手順・概念・関係・階層・予定・比較）は、それに合う図（フローチャート・関係図・ツリー・タイムライン・表の形）にする」を足した
- 往復のたびに伸びる会話（ページ画像・道具の結果）もキャッシュするようにした（最新のメッセージにもキャッシュの目印）

## 結果（Bedrock の Claude Sonnet 4.6、同じ PDF・同じ依頼）

| 方式 | 時間 | 料金 | 見たページ | 提案 |
|---|---|---|---|---|
| そのまま（今までの方式） | 約 3 分 | $0.90（約 139 円） | 全ページ | 追加 22 |
| 自動（キャッシュの改善前） | 191 秒 | $0.74（約 114 円） | 8 ページ | 追加 42（資料全体を 3 部構成で） |
| **自動（キャッシュの改善後）** | **114 秒** | **$0.34（約 52 円）** | 4 ページ（p.13・24・25・37） | 追加 20（p.25 の IAM まとめをもとに） |

AI に任せた依頼（「資料をもとに図を」）なので、描く範囲は回ごとに変わる。料金と時間は、描く量（出力）にも左右される。

## 他のモデル（GPT・Gemini など）

PDF を「文字＋ページ画像」に変えるので、画像を読めるモデルならどれでも PDF を使える。モデルごとの違いはサーバーが吸収する。

| 違い | 対応 |
|---|---|
| ページ画像をツールの結果に入れられるか | Claude・Amazon Nova は入れる。OpenAI 互換（GPT・Gemini）と Bedrock の他のモデル（Qwen など）は、ツールの結果の後ろに画像を置く |
| 画像を読めないモデル（gpt-oss など） | ページ画像の道具を出さず、文字だけで読む。スキャンした PDF は読めないと断る |
| Gemini のツール定義（JSON Schema の一部だけ） | 自由形式の対応表（`style_set`）を「key=value;」の文字列にして送り、サーバーで戻す（`AI_TOOL_SCHEMA=simple`。`AI_PROVIDER=gemini` なら自動） |
| 返答の言語 | 依頼文の直後にも「依頼と同じ言語で」と書く（gpt-oss が英語で返したため） |
| 応答しないモデル | 1 回の呼び出しは `AI_TIMEOUT_SEC`（既定 600 秒）まで。超えたら「時間内に応答しませんでした」と出して止める（Gemma で発生） |

設定（キーはサーバーだけ）：

```
AI_PROVIDER=gpt     AI_API_KEY=…  AI_MODEL=<OpenAI のモデル ID>     # OpenAI の API
AI_PROVIDER=gemini  AI_API_KEY=…  AI_MODEL=<Gemini のモデル ID>     # Google の OpenAI 互換の窓口
AI_PROVIDER=bedrock-converse  AI_MODEL=<Bedrock のモデル ID>       # Bedrock の GPT・Qwen・Nova など
AI_PROVIDER=foundry-gpt  AI_FOUNDRY_RESOURCE=…  AI_API_KEY=…  AI_MODEL=<デプロイ名>   # Azure Foundry の GPT
```

実機での確認（2026-12-06、同じ 51 ページの PDF、東京の Bedrock）：

| モデル | 依頼 | 結果 |
|---|---|---|
| Claude Sonnet 4.6（`bedrock`） | 資料をもとに図を | 114 秒、$0.34、4 ページを画像で見て 20 図形 |
| OpenAI gpt-oss-120b（`bedrock-converse`、文字だけ読めるモデル） | 資料をもとに図を | 23 秒、23 図形。返答が英語だった（指示を強めた） |
| Qwen3-VL 235B（`bedrock-converse`、画像も読める） | 25 ページの図を画像で確認して描き直して | 66 秒、25 ページを画像で見て 13 図形。線の重なりなど仕上がりは Claude に劣る |
| OpenAI GPT-5.x／GPT-6 系（Bedrock） | ― | このアカウントでは「not available for this account」（Claude 5 系と同じ） |
| Google Gemma 3 27B（Bedrock） | ― | 短い呼び出しでも応答せず、時間制限で止まった |
| OpenAI の API・Google の Gemini | ― | キーがないため未確認。偽のサーバーで、接続先・キーの渡し方・ツール定義の変換を確認 |

## 安全

- PDF.js は `isEvalSupported: false`（フォントのコードを eval で実行しない。CVE-2024-4367 の対策）、フォントは PDF の中のものだけ使う
- 読むのは 300 ページまで、描くのは 1 依頼 12 ページまで、1 ページは長辺 1280px
- PDF.js と描画のライブラリ（@napi-rs/canvas）は任意の依存。ないときは、Claude には PDF をそのまま渡し、ほかのモデルでは PDF を断る
- PDF の解析は使い捨ての子プロセスで行う（時間・メモリの上限あり、[ADR 0021](adr/0021-document-reading.md)）

## 出典

- [Claude：PDF support（1 ページ 1,500〜3,000 トークン、各ページを画像にして文字と一緒に）](https://platform.claude.com/docs/en/build-with-claude/pdf-support)
- [How Many Tokens Is a PDF Page?](https://leanopstech.com/blog/pdf-tokens-per-page/)
- [Docling vs MarkItDown（速度の比較）](https://www.file2markdown.ai/blog/docling-vs-markitdown)、[AnyDoc vs Unstructured vs Docling vs MarkItDown (2026-08)](https://pondero.ai/agents/guides/anydoc-vs-unstructured-vs-docling-vs-markitdown-august-2026/)、[Document Parsing Tools in 2026](https://stackbriefly.com/blog/document-parsing-tools-2026-docling-unstructured-tika-markitdown-pymupdf4llm)
- [unpdf](https://github.com/unjs/unpdf)、[PDF.js のサーバー側の文字抽出](https://www.nutrient.io/blog/pdfjs-server-side-text-extraction/)
- [PageIndex（目次から必要な部分を AI が選ぶ）](https://github.com/VectifyAI/PageIndex)
- claude-api スキル `shared/cost-optimization.md`（大きな資料は道具の後ろに、画像は必要な解像度まで、トークン数で受け付けを判断）

## Office ファイル（2026-12-06 追記）

利用者の確認：「Office ファイルも考慮してる？」→「画像と文字両方理解できるなら大丈夫」。

| | 変換コンテナなし | 変換コンテナあり（`AI_OFFICE_CONVERTER_URL`） |
|---|---|---|
| PowerPoint | スライドごとに図形の種類・位置・文字・矢印のつながり、中の画像 | 左に加えて、スライドを画像で見られる（`view_pages`）。「画像でも読む」なら Claude にはスライドの PDF をそのまま、ほかのモデルには最初の 20 枚の画像 |
| Word・Excel | 段落と表／シートの行、中の画像 | 左に加えて、ページを画像で見られる（体裁・グラフ） |
| 古い形式（.doc / .xls / .ppt） | 断る | PDF に変換して、文字と画像で読む |

- 変換は Gotenberg（MIT、中身は LibreOffice）を**別のコンテナ**で動かして HTTP で頼む。アプリのイメージに LibreOffice を入れると数百 MB 増え、外から来た Office ファイルの解析がアプリの中で行われるため。Gotenberg の Chromium（URL を取りに行く）と webhook（結果を任意の URL に送る）は止める。送るファイル名は固定（`document.pptx` など）で、利用者のファイル名は送らない
- 変換に失敗したとき（止まっている・壊れたファイル）：新しい形式は文字だけで続け、古い形式は「変換できませんでした」と断る
- 実機（Bedrock の Claude Sonnet 4.6、Gotenberg 9.9.3）：

| ファイル | 依頼 | 時間 | 料金 | 結果 |
|---|---|---|---|---|
| arch.pptx（構成図 1 枚と要件 1 枚） | スライドを画像でも確認して、見た目に近い構成図を | 67 秒 | 約 $0.21（約 32 円） | 2 枚を画像で見て 18 図形。2 枚目の要件（CloudWatch で監視）も反映 |
| arch.ppt（同じものの古い形式） | 資料をもとに図を | 49 秒 | 約 $0.16（約 25 円） | 変換した PDF の文字と画像で 15 図形 |

- 変換にかかる時間：最初の 1 回は約 4 秒（LibreOffice の起動）、以後はファイル次第

