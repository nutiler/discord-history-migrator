# Contributing

Use Node.js 22 or newer. Run `npm ci`, then `npm run check`. Format with `npm run format`. Runtime changes should continue to use Node built-ins unless a dependency has a clear reason.

Use the built-in sample for UI work. Never add real exports, avatars, screenshots of private conversations, webhook URLs or journals to tests or pull requests. Tests use synthetic data and mocked Discord clients. `MIGRATOR_DATA_DIR` and `MIGRATOR_CONFIG_DIR` can isolate manual testing from an existing migration.

Preserve saved plan identities and presentation-version behavior when refactoring. A transfer must checkpoint before posting, avoid blind retries, keep byte verification strict, and preserve owner-deleted posts. Selection/routing changes must not silently duplicate history in a destination.

Describe the problem, resulting behavior and relevant checks in a pull request. Include a synthetic reproduction for parser or verification fixes. For visual changes, check desktop and narrow layouts and keyboard focus. Do not run a real Discord import as part of automated tests.

Before publishing a source snapshot, run `npm run release:prepare` and review the generated manifest in `dist/github-…/`. The command never uploads files or changes Discord.
