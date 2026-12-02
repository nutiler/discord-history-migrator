// Re-run the production verifier against a downloaded copied-channel export.
// No Discord credentials, network requests, message edits, or uploads are used.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadExport,
  readJSON,
  atomicJSON,
  cacheAsset,
  verifyJournal,
  JOURNAL_NAME,
} from './core.mjs';
import { exportMessage } from './link-cards.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
try {
  if (!process.argv[2]) throw new Error('Usage: node audit-export.mjs "copied-test-channel.json"');
  const copied = await loadExport(process.argv[2]);
  const journals = [];
  for (const name of await fs.readdir(path.join(DATA, 'journals'))) {
    if (!JOURNAL_NAME.test(name)) continue;
    const journal = await readJSON(path.join(DATA, 'journals', name), null);
    if (String(journal?.destination?.channel_id) === String(copied.channel.id))
      journals.push(journal);
  }
  if (!journals.length) throw new Error('No saved imports match this copied channel.');
  const selected =
    journals.length === 1
      ? journals
      : journals.filter((j) =>
          Object.values(j.posts || {}).some((post) => copied.byId.has(post.id)),
        );
  if (!selected.length) throw new Error('No saved test messages were found in this export.');
  const target = {
    async getMessage(id) {
      const message = copied.byId.get(id);
      if (!message) throw new Error(`Copied message ${id} missing from export.`);
      return exportMessage(message);
    },
    async downloadAttachment(attachment) {
      const url = attachment.localURL || attachment.url;
      if (/^https?:/i.test(url)) throw new Error('Offline audit requires downloaded assets.');
      const file = await cacheAsset(
        copied,
        { url, name: attachment.filename },
        path.join(DATA, 'comparison-evidence'),
      );
      return fs.readFile(file.cache);
    },
  };
  const imports = [];
  for (const journal of selected) {
    if (!/^[a-f0-9]{20}$/.test(journal.planId)) throw new Error('Invalid saved plan ID.');
    const plan = await readJSON(path.join(DATA, 'plans', `${journal.planId}.json`), null);
    const source = await loadExport(plan.sourceFile);
    imports.push({
      planId: plan.id,
      presentationVersion: journal.presentationVersion || 1,
      verification: await verifyJournal(plan, source, journal, target, null, {
        verifyAvatars: false,
      }),
    });
  }
  const sum = (key) => imports.reduce((total, item) => total + (item.verification[key] || 0), 0);
  const verification = {
    ok: imports.every((item) => item.verification.ok),
    scope: 'conversation-only',
    messages: sum('messages'),
    sourceMessages: sum('sourceMessages'),
    avatars: 0,
    avatarLinks: sum('avatarLinks'),
    filesVerified: sum('filesVerified'),
    exactFiles: sum('exactFiles'),
    metadataOnlyFiles: sum('metadataOnlyFiles'),
    attachments: imports.flatMap((item) => item.verification.attachments),
    warnings: [...new Set(imports.flatMap((item) => item.verification.warnings))],
    errors: imports.flatMap((item) => item.verification.errors),
    checkedAt: new Date().toISOString(),
  };
  const result = {
    ...verification,
    imports,
    copiedExport: copied.file,
    destination: selected[0].destination,
    planId: imports.length === 1 ? imports[0].planId : null,
    readOnly: true,
    note: 'Conversation messages and their attachments were checked against the copied-channel export for each saved test present. Avatar backup-channel messages are outside the scope of this export.',
  };
  await atomicJSON(path.join(DATA, 'verification-from-export.json'), result);
  console.log(
    JSON.stringify(
      {
        ok: result.ok,
        scope: result.scope,
        messages: result.messages,
        filesVerified: result.filesVerified,
        exactFiles: result.exactFiles,
        metadataOnlyFiles: result.metadataOnlyFiles,
        errors: result.errors,
      },
      null,
      2,
    ),
  );
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
