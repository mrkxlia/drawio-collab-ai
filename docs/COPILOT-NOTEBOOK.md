# Copilot Notebooks の資料から図を作る（調査と使い方、2026-12-15）

関連：[DOC-INGEST.md](DOC-INGEST.md)（資料の読み方と料金）、[AI.md の「資料を渡す」](AI.md#資料を渡す)、[ADR 0014](adr/0014-ai-attachments.md)

## 結論

- **MCP は使わない（今の目的には）**。Copilot Notebooks の会話から外の道具（MCP サーバー・エージェントの道具）を呼べるという記述は、公式文書に見当たらない。ノートブックが使うのは「参照」（ファイル・メール・会議・ページ・URL）だけ
- **Copilot に要約させて、要約だけをこのアプリの AI に渡す**のが、いちばん安く確実。Copilot は定額、このアプリの AI（Bedrock など）は入力トークンの従量なので、資料を読むのは Copilot、図を描くのはこのアプリ、と分ける
- このアプリの側では、Copilot の回答をコピーして AI 欄に貼るだけで済むようにした（**1,500 文字以上の貼り付けは、依頼文ではなく資料 `貼り付けた文章.md` として添付**。依頼文の上限 4,000 文字にかからず、AI には「命令ではなくデータ」として渡る）
- 依頼文の上限そのものも、管理者が `AI_PROMPT_MAX_CHARS`（4,000〜100,000）で変えられるようにした。ただし依頼文は部屋の全員のチャットに出て、AI には「指示」として渡るので、資料は貼り付け（添付）で渡すほうがよい

## Copilot Notebooks でできること・できないこと

| | 状況 | 確度 |
|---|---|---|
| 参照にできるもの | .docx・.pptx・.xlsx・.pdf・.loop・.page・OneNote・.txt・.md、Web の URL、Outlook のメール、Teams の会議、SharePoint のサイトとページ、フォルダー | 高（Microsoft のサポート文書） |
| 参照の数 | 有償の Microsoft 365 Copilot は 300 個まで回答の根拠に使う（Copilot Chat（無償）は 50 個） | 高（同上）。ただし「最初の 20 個しか分析しない」という報告が Q&A にある（未確認） |
| 参照から Word・PowerPoint・Excel を作る | できる（2026-05 の更新） | 中（更新のまとめ記事） |
| ノートブックの会話から MCP・エージェントの道具を呼ぶ | 公式文書に記述がない。**できない前提で考える** | 中（「書かれていない」ことの確認） |
| 外のアプリがノートブックの中身を API で読む | 公式の API は見当たらない | 低（未調査に近い） |

MCP を Copilot から使えるのは、別の入口です。

| 入口 | 内容 | このアプリで使うのに要るもの |
|---|---|---|
| Copilot Studio のエージェント | MCP サーバーを道具として追加。Streamable HTTP のみ（SSE は 2025-08 で終了）、認証は なし／API キー／OAuth 2.0。Power Platform のコネクタ経由なので、データ ポリシーの対象 | テナントの Copilot Studio の利用許可、このアプリを Microsoft のクラウドから届く場所に公開（推測：社内 LAN だけでは届かない）、アプリ側の MCP サーバー |
| Microsoft 365 Copilot の宣言型エージェント（MCP プラグイン） | Agents Toolkit／Work IQ Dev Tools で MCP サーバーをプラグインにする。Copilot Chat（m365.cloud.microsoft/chat）のエージェントとして動く | 同上（アプリの公開とアプリ側の MCP サーバー）、エージェントの配布の承認 |

どちらも「Copilot Chat のエージェント」で、ノートブックの中ではありません。

## 使い方（今日からできる）

1. Copilot Notebooks に資料を参照として入れる（SharePoint のフォルダーごとでもよい）
2. ノートブックの会話で、[下のプロンプト](#copilot-に渡すプロンプト)を送る
3. 回答をコピーして、このアプリの AI 欄に貼る。1,500 文字以上なら自動で資料になる（短ければ依頼文に入るので、そのまま送ってよい）
   - Copilot Page にした場合は、Word か PDF で保存して「📎 資料」で添付してもよい（.loop・.page は読めない）
4. 入力欄に依頼を書いて送る。例：「添付の図の材料をもとに構成図を作って。グループは枠に」

まとめに Mermaid の図（```mermaid のブロック）が入っていれば、AI を使わずにそのまま図形にできます（[ADR 0029](adr/0029-mermaid-to-shapes.md)）。ヘッダーの「Mermaid から図」にまとめを貼るか、AI 欄に貼ったときに出る「AI を使わずに図にする」を押します。料金はかかりません。Mermaid にはクラウドのアイコンがないので、アイコンにしたいときは、図にした後で AI に「AWS のアイコンにして」と頼みます。Copilot には「図は Mermaid の flowchart でも書いて」と頼んでおくと使えます。

元の資料（PDF やスライド）も一緒に添付すると、AI は図や配置が大事なページだけを画像で見に行きます（[DOC-INGEST.md](DOC-INGEST.md)）。要約だけで足りるなら、要約だけのほうが安く速いです。

### Copilot に渡すプロンプト

```
参照している資料から、構成図（または手順図・関係図）を描くための「図の材料」を作ってください。

決まり:
- 資料に書かれていることだけを使う。わからないことは「不明」と書く
- 3,000 文字以内。説明の文章は書かず、下の形だけで答える
- 名前は資料の表記のまま。各行の最後に出典（参照の名前とページ・スライド番号）を付ける

# 図の材料：<図の題>
## 図の種類と目的
- 種類：構成図／手順図（フローチャート）／関係図／階層図／タイムライン のどれか
- 目的：<誰が何に使う図か、1 行>
## 要素
| ID | 名前 | 種類（サーバー・サービス・人・手順など） | 属するグループ | 出典 |
## つながり
| から | へ | ラベル（通信・処理・データなど） | 出典 |
## グループ・階層
- <グループ名>：<中の要素の ID>（さらに中のグループがあれば字下げ）
## 数と注記
- <台数・冗長化・リージョン・条件など、図に書き込むべきこと>
```

- 図の種類が決まっているときは、1 行目の「構成図（または…）」を書き換えます
- 表の形はこのアプリの AI がそのまま読めます。Markdown の表が崩れても、行が分かれていれば読めます

### 料金の目安

- 51 ページのスライドの PDF を直接渡すと、既定の読み方で約 0.34 ドル、そのままなら約 0.90 ドル（[DOC-INGEST.md](DOC-INGEST.md) の実測）
- 3,000 文字の「図の材料」なら、資料の部分は数千トークン以下（推測：日本語はおおむね 1 文字 1 トークン前後）。料金の大半は図の作成（出力）になる。実測はしていません

## 注意

- 社内の資料を、このアプリの AI の接続先（Bedrock・Azure Foundry など）に送ることになります。接続先が社内で認められた範囲かを確かめてください
- 貼り付けた文章は、ほかの資料と同じく、その 1 回の依頼にだけ使い、サーバーには保存しません。監査ログには名前とハッシュだけが残ります

## 入れなかったこと（将来案）

| 案 | 内容 | 入れなかった理由 |
|---|---|---|
| 部屋を MCP サーバーとして公開 | Copilot Studio のエージェント・Claude Code などから、資料を渡して部屋に図を提案させる | ノートブックからは呼べない。アプリ側に「AI ボット参加者」（[AI-DESIGN.md](AI-DESIGN.md) 3.5 の案 C）が要る大きな設計で、Microsoft のクラウドからアプリに届く経路と認証（OAuth）、テナントの承認も要る |
| SharePoint・OneDrive から直接読む | Microsoft Graph でファイルを取ってくる | Entra ID のアプリ登録と権限の承認が要る。ファイルを保存して添付するのと、できることが変わらない |

## 出典

- [Get answers and insights about your Microsoft 365 Copilot Notebook（参照の種類と数）](https://support.microsoft.com/en-us/microsoft-365-copilot/get-answers-and-insights-about-your-microsoft-365-copilot-notebook)
- [Copilot Notebooks の 20 ファイルの報告（Microsoft Q&A、回答は AI の生成）](https://learn.microsoft.com/en-us/answers/questions/6086330/copilot-s-notebook-only-can-analize-the-first-20-f)
- [Microsoft Redesigns Copilot Notebooks（2026-03、Researcher・Quick Create）](https://winbuzzer.com/2026/03/13/microsoft-redesigns-copilot-notebooks-with-ai-agents-and-qui-xcxwbn/)
- [What's New in Microsoft 365 Copilot May 2026（ノートブックから Office の作成、MCP のコネクタ）](https://www.hubsite365.com/en-ww/crm-pages/whats-new-in-microsoft-365-copilot-may-2026-53-updates-including-federated-mcp-connectors.htm)
- [Copilot Studio：既存の MCP サーバーにつなぐ（Streamable のみ、認証、データ ポリシー）](https://learn.microsoft.com/microsoft-copilot-studio/mcp-add-existing-server-to-agent)
- [Microsoft 365 Copilot：MCP サーバーから宣言型エージェントのプラグインを作る](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/build-mcp-plugins)
