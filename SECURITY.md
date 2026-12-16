# セキュリティ

## 脆弱性を知らせる

公開の Issue には書かず、GitHub の [Security → Report a vulnerability](https://github.com/mrkxlia/drawio-collab-ai/security/advisories/new)（非公開の報告）から知らせてください。再現の手順と、影響（誰が何をできるか）を書いていただけると助かります。

個人で保守しているため、返事や修正の期限は約束できません。修正したら、報告した方の了承を得てから勧告として公開します。

draw.io 本体の脆弱性は [jgraph/drawio](https://github.com/jgraph/drawio/security) へ知らせてください。このリポジトリでは、修正された draw.io の版へ上げて対応します（[docs/UPGRADE.md](docs/UPGRADE.md)）。

## 対応する版

最新の `master` だけです。draw.io は `DRAWIO_VERSION` の版を使います。

## 動かす人が気をつけること

- **8080 番をそのままインターネットに出さないでください。** アプリ自身には HTTPS もログインもありません。前段に HTTPS とログイン（Caddy、AWS の ALB と Cognito など）を置きます（[docs/DEPLOY.md](docs/DEPLOY.md#外部に公開する)）
- 共有リンク方式（`ACCESS_MODE=link`）だけでは足りません。入口に届く人は誰でも部屋を作れ、AI を使えるため、AI の料金を他人に使われます
- AI の API キーはサーバーだけが持ち、ブラウザには送りません。キーは `.env` や秘密情報の管理サービスに置き、リポジトリに入れないでください
- `npm run check-updates` で、使っている draw.io に該当するセキュリティ勧告と `npm audit` の結果を確かめられます
