import fs from 'node:fs/promises';
import path from 'node:path';
import {
  loadExport,
  readJSON,
  atomicJSON,
  messageParts,
  conversationUnits,
  cacheAsset,
  hash,
  JOURNAL_NAME,
} from './core.mjs';
import { pngInfo } from './compare-exports.mjs';
import { compareMediaBytes } from './media-integrity.mjs';
import { filesFromMessage, verifyCards } from './link-cards.mjs';

export async function diagnosePreviousImport(target, dataDir, log = () => {}, fetcher = fetch) {
  const info = await target.get();
  let names;
  try {
    names = await fs.readdir(path.join(dataDir, 'journals'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('No previous import checkpoints were found.');
    throw error;
  }
  const journals = [];
  for (const name of names.filter((n) => JOURNAL_NAME.test(n))) {
    const journal = await readJSON(path.join(dataDir, 'journals', name), null);
    if (
      journal?.destination?.webhook_id === info.id &&
      journal.destination.channel_id === info.channel_id
    )
      journals.push({
        journal,
        modified: (await fs.stat(path.join(dataDir, 'journals', name))).mtimeMs,
      });
  }
  journals.sort((a, b) => b.modified - a.modified);
  const journal = journals[0]?.journal;
  if (!journal)
    throw new Error(
      'No saved import matches that webhook. Paste the webhook used for the original #migration-test import.',
    );
  if (!/^[a-f0-9]{20}$/.test(journal.planId)) throw new Error('Invalid saved plan ID.');
  const plan = await readJSON(path.join(dataDir, 'plans', `${journal.planId}.json`), null);
  if (!plan)
    throw new Error('The previous import plan is missing. Keep its data folder for diagnostics.');
  const source = await loadExport(plan.sourceFile);
  const failed = new Set(
    (journal.verification?.errors || []).map((e) => /^message:(\d+):/.exec(e)?.[1]).filter(Boolean),
  );
  const units = conversationUnits(plan, journal.presentationVersion || 1);
  const selected = failed.size
    ? units.filter((m) => m.sourceIds.some((id) => failed.has(id)))
    : units;
  const report = {
    checkedAt: new Date().toISOString(),
    planId: plan.id,
    destination: journal.destination,
    readOnly: true,
    files: [],
    errors: [],
  };
  for (const [index, message] of selected.entries()) {
    log(`Reading existing message ${index + 1}/${selected.length}; no messages are being posted…`);
    const parts = messageParts(
      message,
      source,
      journal.copied,
      journal.destination,
      journal.avatars[message.avatarKey],
      journal.presentationVersion || 1,
    );
    for (const [partIndex, part] of parts.entries()) {
      const id = journal.posts[`message:${message.id}:${partIndex}`]?.id;
      if (!id) {
        report.errors.push(`Source ${message.id}: no confirmed destination ID.`);
        continue;
      }
      const actual = await target.getMessage(id);
      if (actual.content !== part.payload.content)
        report.errors.push(`Source ${message.id}: copied text changed.`);
      if (journal.presentationVersion >= 9) {
        try {
          verifyCards(part.payload.embeds || [], actual.embeds || []);
        } catch (error) {
          report.errors.push(`Source ${message.id}: ${error.message}`);
        }
      }
      const files =
        journal.presentationVersion >= 9
          ? filesFromMessage(part, actual)
          : actual.attachments || [];
      if (files.length !== part.files.length)
        report.errors.push(
          `Source ${message.id}: expected ${part.files.length} files; found ${files.length}.`,
        );
      const unmatched = files.filter(
        (file) => !part.files.some((expected) => expected.name === file.filename),
      );
      const missingNames = part.files.filter(
        (expected) => !files.some((file) => file.filename === expected.name),
      );
      for (const [fileIndex, expected] of part.files.entries()) {
        // A unique unmatched file can be inspected without assuming that a
        // changed filename means changed content. Preserve the name error;
        // compare the downloaded bytes before drawing any conclusion.
        const received =
          files.find((f) => f.filename === expected.name) ||
          (unmatched.length === 1 && missingNames.length === 1 ? unmatched[0] : null);
        if (!received) {
          report.errors.push(`Source ${message.id}: cannot uniquely identify ${expected.name}.`);
          continue;
        }
        if (received.filename !== expected.name)
          report.errors.push(
            `Source ${message.id}: filename differs: ${expected.name} → ${received.filename}.`,
          );
        const before = await fs.readFile(expected.cache);
        const downloaded = await cacheAsset(
          { root: dataDir, fingerprint: hash(`${plan.id}:${actual.id}:${received.id}`) },
          { url: received.url, name: received.filename },
          path.join(dataDir, 'diagnostic-evidence'),
          fetcher,
        );
        const after = await fs.readFile(downloaded.cache);
        const exact = hash(before) === hash(after);
        const beforePNG = exact ? null : pngInfo(before);
        const afterPNG = exact ? null : pngInfo(after);
        const integrity = compareMediaBytes(before, after);
        const row = {
          sourceMessageId: message.id,
          copiedMessageId: id,
          expectedName: expected.name,
          actualName: received.filename,
          expectedBytes: before.length,
          actualMetadataBytes: received.size,
          actualDownloadBytes: after.length,
          expectedDigest: hash(before),
          actualDigest: hash(after),
          exactBytes: exact,
          integrity,
          originalCache: expected.cache,
          actualCache: downloaded.cache,
          originalPNG: beforePNG,
          actualPNG: afterPNG,
        };
        report.files.push(row);
        log(
          `${expected.name}: original ${row.expectedBytes} bytes; downloaded ${row.actualDownloadBytes}; ${integrity.detail}`,
        );
      }
    }
  }
  const reportFile = path.join(dataDir, 'attachment-diagnostic.json');
  await atomicJSON(reportFile, report);
  return {
    reportFile,
    files: report.files.map(({ originalPNG, actualPNG, ...file }) => ({
      ...file,
      originalPNG: originalPNG
        ? { width: originalPNG.width, height: originalPNG.height, bitDepth: originalPNG.bitDepth }
        : null,
      actualPNG: actualPNG
        ? { width: actualPNG.width, height: actualPNG.height, bitDepth: actualPNG.bitDepth }
        : null,
    })),
    errors: report.errors,
  };
}
