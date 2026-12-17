# Git Log for Orca (orca-git-log)

A JetBrains-style Git log, Git operations and 3-way merge tool for Orca, in Japanese and English.

JetBrains 風の Git ログ・Git 操作・3-way マージを Orca に追加するプラグインです。表示は日本語と英語に対応しています。

## Install / インストール

```sh
orca plugin install axshia/orca-git-log
```

Git Log runs a trusted worker that calls `git` on your machine, so on the first install Orca prints the access it asks for and an `--approve ap1-...` command. Review it, then run the install again with that flag:

Git を実行する trusted worker を含むため、初回のインストールでは要求する権限と `--approve ap1-...` 付きのコマンドが表示されます。内容を確認してから、そのフラグを付けてもう一度実行してください。

```sh
orca plugin install axshia/orca-git-log --approve ap1-...
```

Requires Orca 1.4.291 or later. / Orca 1.4.291 以降が必要です。

## Open / 開き方

- **Right sidebar / 右サイドバー**: the `Git Log` panel (branch icon). / ブランチのアイコンの `Git Log` パネル。
- **Main tab / メインタブ**: `+` → `Git Log` (`New: Git Log`) opens the same view full width. / `+` → `Git Log`（`New: Git Log`）で、同じ画面を全幅で開きます。

Below 760 px the branch tree becomes a drawer and the selected commit moves under the list. / 幅が 760 px 未満のときは、ブランチツリーが引き出し式になり、コミットの詳細が一覧の下に移ります。

## Features / 機能

### English

- **3-pane log**: branch / tag tree, multi-lane SVG commit graph, `Branch` / `User` / `Date` / `Paths` filters, text-or-hash search (regex and case toggles), topological or date order, changed files (tree or flat) with an inline unified diff, and a fixed commit metadata header.
- **Git operations** from right-click menus and the toolbar: Checkout, New Branch / Tag, Fetch, Pull (merge / rebase / ff-only), Push and Force Push (`--force-with-lease` by default), Merge, Rebase, Cherry-Pick, Revert, Reset (`Soft` / `Mixed` / `Hard` / `Keep`), branch rename / delete (local and remote). Destructive actions ask first; Git never prompts for an editor or credentials.
- **Conflicts and 3-way merge**: an operation banner and Conflicts dialog during a merge, rebase, cherry-pick or revert (Accept Yours / Theirs, Abort, Complete), and a Merge Revisions window (Yours | editable Result | Theirs) with » / × actions, Apply Non-Conflicting and undo / redo, in Orca or popped out `↗` into its own desktop window.
- **Japanese / English**: `日本語` / `English` / `Auto` (follow Orca), switched live from Orca's plugin settings or the 🌐 toolbar button; every open view and the pop-out window follow without a reload.

### 日本語

- **3 ペインのログ**: ブランチ・タグのツリー、複数レーンの SVG コミットグラフ、`ブランチ` / `ユーザー` / `日付` / `パス` の絞り込み、テキストまたはハッシュの検索（正規表現・大文字小文字の区別）、トポロジ順・日時順、変更ファイル（ツリー・フラット）と差分のプレビュー、固定表示のコミット情報。
- **Git 操作**（右クリックメニューとツールバー）: チェックアウト、新規ブランチ・タグ、フェッチ、プル（マージ・リベース・ファストフォワードのみ）、プッシュと強制プッシュ（既定は `--force-with-lease`）、マージ、リベース、チェリーピック、打ち消し (Revert)、リセット（`Soft` / `Mixed` / `Hard` / `Keep`）、ブランチ名の変更と削除（ローカル・リモート）。取り消せない操作は実行前に確認します。Git がエディタや認証情報を求めて止まることはありません。
- **競合の解決と 3-way マージ**: マージ・リベース・チェリーピック・打ち消しの途中で、バナーと競合ダイアログ（自分側を採用・相手側を採用・中止・完了）を表示します。マージ画面（自分側 | 直接編集できるマージ結果 | 相手側）では、» / × での取り込み、非競合の変更の一括適用、元に戻す・やり直しができ、別ウィンドウ `↗` でも開けます。
- **日本語・英語の切り替え**: `日本語` / `English` / `自動`（Orca に追従）を、Orca のプラグイン設定かツールバーの 🌐 ボタンで選べます。開いているすべての画面と別ウィンドウに、リロードせずに反映されます。

## Security notes / セキュリティ

- `git` runs through `execFile` (no shell); revisions go after `--end-of-options` and paths after `--`.
- The pop-out merge window is served only on request, on `127.0.0.1`, with a per-session token and an Origin / Host check; the server stops when idle or when the plugin unloads.

## Layout

| File | Role |
|---|---|
| `src/worker.ts` | Trusted worker: resolves Orca workspaces to Git roots, answers `git.*` and `editor.openFile` requests, posts `workspace.updated` |
| `src/git.ts` | `git` via `execFile` (no shell; revisions after `--end-of-options`, paths after `--`), paging, 300 KB diff cap |
| `src/parse.ts` | Pure parsers: `git log` records, `diff-tree -z` name-status / numstat, unified diff |
| `src/graph.ts` | Lane layout and `origin & main` badge grouping |
| `src/view.html`, `view.css`, `view.ts` | The UI shared by the panel and the custom editor |
| `src/git-ops.ts` | Mutating Git operations, operation state, conflict stages and resolution |
| `src/ops-ui.ts`, `ui-kit.ts`, `conflicts-ui.ts` | Menus, dialogs, banner and Conflicts dialog |
| `src/merge3.ts`, `merge-ui.ts`, `merge.css` | 3-way merge engine and the Merge Revisions window |
| `src/merge-server.ts`, `popout.ts` | On-demand localhost server and page for the pop-out window |
| `src/i18n.ts` | Japanese / English catalogs; `src/i18n.test.ts` checks keys and placeholders match |

## Develop / 開発

```sh
orca plugin test .
orca plugin validate . && orca plugin check .
orca plugin dev load .        # prints the --approve fingerprint
orca plugin dev request local.orca-git-log git.commits --data '{"limit":5}'
orca plugin shot local.orca-git-log --width 1280
```

## License

[MIT](LICENSE) © 2026 axshia
