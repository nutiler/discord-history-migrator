# Release notes

## 0.2.0 · 2026-12-01

- Search selected messages by text, author, date, or filename and combine search with the destination filter. Hidden results stay selected for transfer.
- Give the second destination a neutral label so the same workflow works for #transmog and any other channel.
- Simplify the preview and show the original date in one place. Ignore a destination check if the selection or webhook fields changed while it was running.
- Reject chat exports, saved plans and migration journals in the public source snapshot. Generate a file manifest for the GitHub bundle.

Existing import records retain their plan identities, route keys, presentation versions, and resume checkpoints. Continue any existing import from the local app using the same export, choices and webhooks.
