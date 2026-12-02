# Discord History Migrator

Bring a DiscordChatExporter channel archive into another server, with a local preview, resumable webhooks, and file verification.

Runs on your computer. **No runtime dependencies, bot token, personal account token, analytics, or hosted service.** Node.js 22 or newer is required.

## Start

**Windows:** double-click **Start Migrator.cmd**. It opens the app and keeps the server in the background.

**Other platforms, or a terminal:**

```sh
node server.mjs
```

Open the local URL printed in the terminal. Keep that process running during a transfer. Try the built-in **sample conversation** before supplying any Discord credentials.

## Export → preview → transfer

1. In [DiscordChatExporter](https://github.com/Tyrrrz/DiscordChatExporter), export as **JSON**, with **Download assets ON**, **Reuse assets ON**, **Format markdown OFF**, and **Reverse messages OFF**. Keep the JSON and its asset folder together. An HTML export is a useful separate backup.
2. Choose the JSON file and prepare a preview. Use the full channel or a 50-message test. Previewing backs up selected media locally and posts nothing.
3. Search the preview by text, author, date, or filename. Click messages to exclude them, or expand a combined post to select individual messages. Search only filters what's visible. Review announcement exclusions and preview notes before sending.
4. Paste a webhook from the destination channel: **Edit Channel → Integrations → Webhooks**. Click **Check destination**. A channel name is optional.
5. Start the transfer. The app copies oldest first, checkpoints confirmed posts, then reads the copies back and compares their files.

Keep the exports and the app’s **data/** directory. They contain the originals, your choices, and the progress needed to resume. Review every channel before removing your old server.

## What it preserves

- Text, available exported names and avatars, pictures, supported sticker images, and compact link cards.
- Original dates and reaction counts as captions. Consecutive posts by one author can be combined.
- Quoted replies, with links to copied parents when available in the same destination.
- A channel heading and **End Transfer** marker, each sent once per import.

Discord assigns new native timestamps and an app badge. The copies are webhook posts; original authorship, editing rights, native reactions, pins, and native historical date/author filters cannot be recreated.

## Two destinations

Enable **Add a second destination** to send selected whole messages to another channel. Choose **Send to** on a post or an individual message. Both webhooks must point to different channels in the same destination server. Each channel gets its own counts, verification, and resume checkpoint.

If the main channel finished sending but its checks need review, **Continue second channel** resumes the second batch. The original verification report remains available, including checks for any posts you deleted.

## Resume and review

Reopen the same export with the same choices and webhooks. Confirmed posts are reused. If Discord did not confirm a send, the app pauses; match the existing message or explicitly confirm it is absent before retrying.

**Copied — review needed** means copying finished but verification found an issue. Expand the check details to identify it. File comparisons stay strict: only exact bytes and narrowly recognized non-visual metadata changes pass. Files up to 50 MiB can be prepared; Discord may reject them under the destination’s own limit.

Read the [migration guide](docs/MIGRATION.md) for filtering, avatars, recovery and verification details.

## Personal settings

Copy `archiver-profile.example.json` to `archiver-profile.json` to customize the archiver name, avatar URL, or source-server invite. Copy `media-exceptions.example.json` to `media-exceptions.json` only when deliberately approving specific missing preview pictures. Both local files are ignored by Git. Existing installations keep their settings and checkpoints.

## Development

```sh
npm ci
npm run check
npm run format
npm run release:prepare
```

The only development dependency is Prettier. Checks cover syntax, formatting, public-file privacy checks, and offline tests with mocked Discord responses. They do not post to Discord. CI runs the checks on Node 22 and 24, on Windows and Linux.

`release:prepare` creates a fresh, allowlisted **dist/github-…/** folder with a SHA-256 manifest. It excludes exports, private settings, runtime data, media, reports and development screenshots. It does not create a GitHub repository or publish anything.

See [release notes](CHANGELOG.md), [architecture](docs/ARCHITECTURE.md), [contributing](CONTRIBUTING.md), and [security](SECURITY.md).

## License

[MIT](LICENSE).
