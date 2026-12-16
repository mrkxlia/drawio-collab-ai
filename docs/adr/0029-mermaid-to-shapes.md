# 0029. Mermaid の図を、AI を使わずに draw.io の図形にする

- 状態：提案（2026-12-16）
- 日付：2026-12-16
- 関連：[0019](0019-official-ai-panel.md)、[0023](0023-edge-routing-and-layout-check.md)、docs/COPILOT-NOTEBOOK.md、docs/AI-DESIGN.md（Mermaid は「将来、フローチャートの簡易入力として検討」）

## 背景

利用者の依頼（2026-12-16）：「機能向上は他 OSS も見てみて」。Copilot Notebooks のまとめを貼って図にする使い方（docs/COPILOT-NOTEBOOK.md）では、まとめに Mermaid の図（```mermaid のブロック）が入っていることが多い。今は AI に頼むしかなく、料金と時間がかかる。

他の OSS の動き：

| OSS | していること | 出典 |
|---|---|---|
| tldraw | 貼り付けた文章が Mermaid なら（コードの囲みも外して）、編集できる図形に変える | [Turning Mermaid code into shapes](https://tldraw.dev/blog/turning-mermaid-code-into-shapes)（2026-04-16） |
| Excalidraw | `mermaid-to-excalidraw` で Mermaid を図形に変える | [mermaid-to-excalidraw](https://docs.excalidraw.com/docs/@excalidraw/mermaid-to-excalidraw/api) |
| draw.io | 「配置 → 挿入 → Mermaid」で、Mermaid を draw.io の図形（元の文は図形のまとまりに残る）に変える | [Mermaid updates](https://www.drawio.com/blog/mermaid-updates/)（2026-07-03） |

draw.io v32.8 の変換器（`mxMermaidToDrawio`）は draw.io の中にあり、AI も外部への通信も要らない。

## 決定

- ヘッダーに「Mermaid から図」を置く。開いた欄に Mermaid の文、またはまとめをそのまま貼ると、```mermaid（`~~~` も）のブロックを探し（一度に 5 つまで）、「図にする」で図形にする。ブロックがなければ、文全体が `flowchart` などで始まる 1 つの図かを見る
- AI の依頼欄に貼った文章に Mermaid の図があれば、通知に「AI を使わずに図にする」を出す。長い文章を資料として添付する動き（1,500 文字以上）はそのまま
- 変換は draw.io の「挿入 → Mermaid」と同じ関数（`parseMermaidDiagram` → `mxMermaidToDrawio.wrapGroup` → `importXml`）。1 回の編集として全員に同期し、Ctrl+Z 1 回で戻る
- 閲覧者にはボタンを出さず、ブラウザ側でも編集できないときは何もしない

## 検討した他の案

- **AI に Mermaid を書かせる・読ませる**：今もできるが料金がかかる。図の材料が Mermaid ですでにあるなら、変換だけで足りる
- **キャンバスへの貼り付けを横取りする**：draw.io の貼り付け処理に手を入れることになり、壊れやすい。今回は専用の欄と依頼欄だけにした
- **Mermaid のライブラリを自前で持つ**：draw.io に入っているので不要

## 結果

- 良い点：Copilot のまとめの Mermaid を、AI の料金なしで数秒で図にできる。AI を有効にしていない配備でも使える
- 悪い点・リスク：Mermaid にはクラウドのアイコンがないので、構成図は四角と矢印になる（アイコンにしたいときは、図にした後で AI に「アイコンにして」と頼む）。draw.io の内部の関数に依存が増える（E2E 00-drawio-api に足した）。Mermaid の変換器は draw.io v32.8 で大きく変わっており、今後も変わりうる（確信度：中）
- 確かめ方：E2E 19-mermaid（ヘッダーから 2 人に同じ図・Ctrl+Z 1 回で全員から消える・閲覧者にボタンがない／依頼欄に貼った Mermaid を AI なしで図にする）
