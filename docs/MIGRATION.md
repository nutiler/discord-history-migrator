# Migration guide

## Prepare the archive

Use a DiscordChatExporter JSON export with downloaded assets. Keep paths and asset filenames intact, including literal percent escapes. The app tries the exact saved filename before decoding URL escapes. Local paths must remain within the export directory after symlink resolution.

Full-channel mode selects the entire source before optional announcement filtering. Test modes select up to 50 chronological messages. The original export is never modified. New selections or layouts may use separate checkpoints; do not change a started selection when resuming.

Uploaded attachments, avatars, and local files must be present, nonempty, and within the 50 MiB preparation limit. Larger files are isolated into their own upload. Discord can impose a lower limit. Original attachment filenames, spoiler prefixes, and bytes are preserved locally.

## Avatars and link previews

**Discord avatar links** use the exported user ID and avatar hash, checked during preparation. These refer to the exported picture, not future profile changes. If unavailable, choose **Upload avatar backups** and supply a separate assets-channel webhook. Keep those backup posts afterward. Both modes retain local copies.

For broken link preview pictures, HTTP 404, 410 or 415 can retain the message, original link, card text and an unavailable-picture note. A public Twitch channel may supply a current profile picture; the replacement is labeled and recorded as current. Actual uploaded attachments and avatars are not silently skipped. Turn off preview repair for strict preparation.

Local `media-exceptions.json` entries can approve an exact embed picture’s HTTP 404 using `{ "messageId": "…", "url": "…" }`. Other pictures, statuses, attachments and avatars still fail. Used exceptions are recorded in the plan and affect its identity.

## Announcements and message choices

The announcement filter recognizes followed-channel feeds and feed-like bot names. In runs of at least two announcements, it retains posts with reactions, human replies or message links, pins, known thread activity, or nearby human conversation. Isolated announcements and unknown bots stay. The review panel explains each decision. Missing export data cannot be inferred.

Click a preview message to exclude it. Links and controls retain their normal behavior. Expand a combined post to choose individual messages. Excluded messages can be restored above the preview; selecting none disables importing. Counts, files and date ranges follow the selection. Generated reply quotes do not expose an excluded parent’s text.

Second-destination choices move the whole message, with text and media, to exactly one channel. They do not move existing Discord posts. Replies across destinations retain quoted context; same-destination copied parents can have clickable reply links.

## Copying and verification are separate

**End Transfer** marks the end of copying. It does not certify that all checks passed. The report checks copied text, cards, mappings, file names/counts, and actual downloaded bytes.

Accepted file comparisons are:

- Exact bytes.
- Removal of a PNG EXIF chunk containing only checked dimensions or identity orientation, with every other byte identical.
- Clearing creation/modification date pairs in parsed QuickTime container headers, with every other byte identical.

Pixel data, color profiles, rotation, audio/video payloads, playback timing, unknown metadata and other byte changes do not qualify. Recognized metadata rewrites are reported separately from exact matches. The untouched originals remain local.

A deleted destination post causes a missing-message check; it is not automatically recreated. The read-only inspector can compare an earlier import’s files without posting. For offline copied-channel exports, `node audit-export.mjs "copied-channel.json"` runs production checks, and `node compare-exports.mjs "copied-channel.json"` produces a forensic report. Those exports need downloaded assets too.

## Resume safely

Use the same export, selected source messages, scope, avatar mode and webhooks. Pending checkpoints are written before a POST. Confirmed messages are not resent. Rate limits follow Discord’s headers; uncertain POSTs do not retry blindly.

If interrupted, inspect the indicated channel. Match the existing message ID if it arrived, or explicitly mark it absent before retrying. Never mark a message absent without checking. Stop only between posts; keep the data directory.

For two destinations, a completed main route may continue only the unfinished second route even if main verification needs review. This preserves its report and deleted posts. The continuation is recorded separately and requires confirmed main checkpoints with the same selection. It does not mark the main route verified.

## Backups

Keep original JSON/HTML exports, downloaded asset folders, and the entire data directory. Webhooks are not saved; closing the app requires entering them again. The data directory contains private chat text, media, local paths, a local session key, saved plans and journals. Do not publish it or attach it to issue reports.

The app binds to localhost, checks its session key and request origin, and displays untrusted export content as text. It has no deletion, analytics or public hosting feature.
