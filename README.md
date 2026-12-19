# GTD

個人用 GTD の Web アプリ（PWA）。データは端末の中（IndexedDB）に保存し、ログインすると Supabase 経由で iPhone・iPad・Mac の間で同期します。ビルド不要の静的ファイルです。

- `index.html` / `app.css` / `app.js`：アプリ本体
- `sw.js`：オフライン用キャッシュ。ファイルを変えたら `CACHE` の版を上げる
- `manifest.webmanifest`、`icons/`、`fonts/`（Inter, SIL OFL）

公開：GitHub Pages（main ブランチのルート）。

同期：`supabase/schema.sql` を Supabase の SQL Editor で一度実行する。表は `records` 1つ（store + id + data の JSON）。新しい種類のデータ（Monthly Log の days / months など）は `app.js` の `SYNC_STORES` に足すだけで、表の変更は要らない。
