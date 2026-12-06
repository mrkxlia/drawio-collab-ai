# 0017. 通信は HTTPS にする（社内 CA または ALB＋ACM）

- 状態：提案。認証に ALB＋Cognito を採った（[0007](0007-access-and-security.md)）ので HTTPS は必須。証明書の方式（ALB＋ACM か社内 CA か）は未決定（2026-12-06、利用者「まだ決めない」）
- 日付：2026-12-02（調査）、2026-12-06 に ADR として記録
- 関連：[0007](0007-access-and-security.md)、選定記録「http で運用する場合の代替策」

## 背景

利用者の希望に「社内ではできるだけ簡易に http で運用（無理ならその理由と最小限の代替策）」がありました。

## 決定（提案）

- HTTPS にする。社内なら社内 CA（AD CS など）の証明書 1 枚（SAN は必要なホスト名分）を Nginx などに置く最小構成、AWS なら ALB で終端して ACM の証明書を使う
- 証明書の更新手順を文書にする（期限切れが障害の原因になるため）

## 理由

- SSO を付けると HTTPS が必須になる：Entra ID のリダイレクト URI も Cognito のコールバック URL も、localhost 以外は http を使えない。ALB の認証アクション（`authenticate-cognito`）は HTTPS リスナーでしか使えない
- http ではトークン・Cookie・図の内容が平文で流れる
- CryptPad を選ぶ場合（[0002](0002-drawio-embed-and-relay-server.md)）、公式は本番を HTTPS のみとしている

## 検討した他の案

| 案 | 評価 |
|---|---|
| http のまま | 自作の PoC は WebCrypto を使わないので http でも動くが、SSO を付けられない |
| 社内 CA＋GPO / Intune でルートを配布 | 推奨。全ブラウザで正規の secure context になり、既存の PKI 運用に乗る。CA の運用（失効・更新・鍵の保護）が要る |
| mkcert＋GPO で配布 | 検証用のみ。ルート CA の秘密鍵が作業者の PC に置かれ、漏れると社内全端末向けの偽の証明書を発行されうる |
| Edge / Chrome の `OverrideSecurityRestrictionsOnInsecureOrigin` | 最終手段。通信は平文のまま、管理外のブラウザや Firefox では効かない |

## 結果

- 良い点：SSO と ALB の認証が使え、通信が暗号化される
- 悪い点：証明書の運用が増える
