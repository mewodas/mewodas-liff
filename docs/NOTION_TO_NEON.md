# データの保存先を Notion → Neon に切り替える手順

**2026-12-28 12:18 に本番も切り替え済み（本番・staging とも DB が本体、Notion は控え）。** 下の手順は記録と、やり直す時のため。

- 食事管理GAS: @93（旧88・89・90）と @94（旧92）。版ごとの動きは変えず、保存先の部分だけ差し替えた
- 本番の DB からはテスト用店舗（mewodas-staging）の行を外してある。そのため本番の夜間処理は staging のデモデータを更新しない
- 切り替え前の main: タグ `stable-2026-12-28-before-neon`

## しくみ
- `DATA_BACKEND=db`（Vercel の環境変数）の環境だけ、Notion への読み書きが Neon（`nx_*`）に変わる。入口は `lib/store/index.ts` の `notionApiFetch`
- 同じ DB を本番と staging で使うため、全行に `space`（production / staging）が付く
- 書いた内容は `nx_outbox` に積まれ、応答後に順番どおり Notion（控え）へ届く。送り残しは毎日の `cron/update-calibrations` が送る
- DB が本体の間、**Notion を直接直しても画面には反映されない**。直すのは管理画面（/store・/admin）で
- 食事管理GAS は窓口 `/api/notion-db/` に「DB が本体か」を尋ねて自動で合わせる（my-project のブランチ `fitmeal-db-switch`）

## 本番切り替え（利用の少ない時間帯に）
1. 食事管理GAS: ブランチ `fitmeal-db-switch` を main へ取り込み、clasp push と Web App の再デプロイ（この時点では Notion のまま動く）
2. staging → main をマージしてデプロイ（環境変数が無いので、まだ Notion のまま）
3. `node scripts/copy-notion-to-db.mjs production`（約1分半）→「すべて一致」を確認
4. Production に `DATA_BACKEND=db` を追加して再デプロイ
5. 直後に `node scripts/copy-notion-to-db.mjs production --check`。3〜4 の間に Notion へ書かれた行があれば「DB に無い」と出るので、その行だけ DB へ入れる
6. 記録1件・体重1件・LINE からの写真1件が DB と Notion（控え）の両方にあることを確認

## 戻し方
1. `select count(*) from nx_outbox where space='production' and done_at is null` が 0（控えが送信済み）であることを確認
2. Production の `DATA_BACKEND` を消して再デプロイ。GAS も1分以内に Notion へ戻る
3. 控えへ送れなかったもの: `select * from nx_outbox where space='production' and error is not null`

再び DB へ切り替える時は、コピーを `--force` でやり直す（Notion の内容で上書きする）。

## Notion と動きが違うところ
- LINE ID が空のお客様: Notion は空の条件を無視して**全員分**を返すため、管理画面の体重推移に他の方の体重が出ていた。DB では何も出ない（正しい）
- 同じ分に作られた記録どうしの並び順は、Notion と一致しないことがある
