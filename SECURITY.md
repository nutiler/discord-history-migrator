# Security and private data

Do not paste webhook URLs, chat exports, private media, local session URLs, or the data directory into public issues. A webhook URL is a credential. If exposed, revoke or rotate it in Discord.

Report security concerns through the repository’s private vulnerability-reporting feature when available. If it is unavailable, ask the maintainer for a private contact before sharing sensitive details. There is no monitoring service or hosted backend.

The app accepts local requests only, binds to 127.0.0.1, checks its session key and request origin, validates media paths/remote hosts, and renders exported text without executing HTML. Webhooks remain in memory. Original conversations are backed up locally and must be protected like the source export.

Run only on a computer you trust. Do not expose the server through a proxy or tunnel. Keep a source backup until all migrated channels have been reviewed. The runtime has no third-party dependencies; development tooling is pinned in the lockfile.
