# Architecture

The app uses Node.js built-ins at runtime. The browser uses native modules and DOM APIs. No build step is required.

| Area                          | Responsibility                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------ |
| `server.mjs`                  | Local HTTP routes, lifecycle, restored selection and job orchestration         |
| `lib/settings.mjs`            | Generic defaults, optional private configuration and isolated data directories |
| `lib/plan-view.mjs`           | Read-only browser representation of a prepared plan                            |
| `lib/http.mjs`                | JSON transport, redacted errors and media types                                |
| `lib/file-picker.mjs`         | Optional Windows export picker                                                 |
| `core.mjs`                    | Export parsing, cached media, message rendering, checkpoints and verification  |
| `routing.mjs`                 | Two-destination partitioning, preflight and independent continuation           |
| `announcement-filter.mjs`     | Conservative feed filtering and decision audit                                 |
| `link-cards.mjs`              | Exported card packing and copied-card verification                             |
| `media-integrity.mjs`         | Byte comparison and narrowly defined non-visual rewrites                       |
| `preview-refresh.mjs`         | Bounded allowlisted Twitch preview refresh                                     |
| `destination-label.mjs`       | Optional remembered names and matching invite lookup                           |
| `diagnose.mjs`                | Read-only comparison of failed copied attachments                              |
| `web/app.js`                  | Form state, selection/routing controls and API orchestration                   |
| `web/dom.js`, `web/status.js` | Safe text-based previews and testable status/progress descriptions             |
| `scripts/`                    | Development checks and allowlisted release preparation                         |

## Compatibility boundaries

Prepared plan identities, presentation versions, original source IDs and journal keys determine what can be resumed. Formatting cleanup must not change these. Legacy layouts continue rendering and verifying in their original versions. Tests cover checkpoints, unresolved sends, duplicate prevention, deleted primary posts and changed selections.

A prepared selection is partitioned before either destination posts. Webhooks, local backups and existing checkpoints are checked first. Copy completion and verification success are distinct states; continuation does not erase failed verification results.

## Local overrides

`MIGRATOR_DATA_DIR` isolates runtime state and media, and `MIGRATOR_CONFIG_DIR` selects a folder for optional local settings. They are intended for tests and separate local installations. No HTTP request can change them. `MIGRATOR_REUSE_RUNTIME=1` explicitly reuses a previously saved local origin/session during a controlled restart; it never persists webhook credentials.

## Public source boundary

`data/`, personal JSON settings, exports and generated screenshots are private. `.gitignore` protects the working tree. `scripts/public-files.mjs` additionally defines the release allowlist and rejects likely live webhook URLs, private home paths and symlinks. The release script creates a fresh folder rather than deleting or replacing existing artifacts. Its manifest records a digest for every copied source file.
