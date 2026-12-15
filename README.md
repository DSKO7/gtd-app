# GTD v0.1

個人用 GTD の Web アプリ（PWA）。データは端末の中（IndexedDB）だけに保存します。ビルド不要の静的ファイルです。

- `index.html` / `app.css` / `app.js`：アプリ本体
- `sw.js`：オフライン用キャッシュ。ファイルを変えたら `CACHE` の版を上げる
- `manifest.webmanifest`、`icons/`、`fonts/`（Inter, SIL OFL）

公開：GitHub Pages（main ブランチのルート）。
