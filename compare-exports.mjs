// Read-only forensic comparison. Reads the original and copied channel exports;
// writes only a local report and cached evidence, never any Discord messages.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadExport,
  assetsOf,
  cacheAsset,
  hash,
  atomicJSON,
  readJSON,
  JOURNAL_NAME,
} from './core.mjs';
import { compareMediaBytes } from './media-integrity.mjs';
import { exportMessage } from './link-cards.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, 'data');
export function pngInfo(bytes) {
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return null;
  const chunks = [];
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const length = bytes.readUInt32BE(offset);
    if (offset + length + 12 > bytes.length) throw new Error('Truncated PNG chunk.');
    const type = bytes.subarray(offset + 4, offset + 8).toString('ascii');
    chunks.push({ type, length, digest: hash(bytes.subarray(offset + 8, offset + 8 + length)) });
    offset += length + 12;
  }
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    bitDepth: bytes[24],
    colorType: bytes[25],
    chunks,
  };
}

export async function compareExports(original, copied, reportFile) {
  const report = {
    checkedAt: new Date().toISOString(),
    original: original.file,
    copied: copied.file,
    sourceChannel: original.channel.id,
    destinationChannel: copied.channel.id,
    files: [],
    unmatched: [],
    errors: [],
  };
  const sourceIds = new Map(),
    headers = new Set();
  const journalNames = await fs.readdir(path.join(DATA, 'journals')).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of journalNames.filter((n) => JOURNAL_NAME.test(n))) {
    const journal = await readJSON(path.join(DATA, 'journals', name), null);
    if (String(journal?.destination?.channel_id) !== String(copied.channel.id)) continue;
    for (const [sourceId, ids] of Object.entries(journal.copied || {}))
      for (const id of ids)
        sourceIds.set(id, [...new Set([...(sourceIds.get(id) || []), sourceId])]);
    if (journal.posts?.header?.id) headers.add(journal.posts.header.id);
    if (journal.posts?.footer?.id) headers.add(journal.posts.footer.id);
  }
  for (const message of copied.messages) {
    if (headers.has(message.id)) continue;
    const legacyRef = /^-# Originally [^\n]*\bref (\d+)/.exec(message.content)?.[1];
    const refs = sourceIds.get(message.id) || (legacyRef ? [legacyRef] : null);
    if (!refs) {
      report.unmatched.push(message.id);
      if (/^-# Originally /.test(message.content))
        report.errors.push(
          `Copied message ${message.id}: keep its local import journal to match messages without visible reference IDs.`,
        );
      continue;
    }
    const sourceMessages = refs.map((ref) => original.byId.get(ref));
    if (sourceMessages.some((m) => !m)) {
      report.errors.push(
        `Copied message ${message.id} references a message outside the original export.`,
      );
      continue;
    }
    const expected = sourceMessages.flatMap((m) =>
      assetsOf(m).map((asset) => ({ ...asset, sourceMessageId: m.id })),
    );
    // Refuse to invent file alignment for continuation posts; the production
    // verifier in audit-export.mjs handles split/combined blocks directly.
    if (/\bpart \d+\/\d+/.test(message.content.split('\n')[0])) {
      report.errors.push(
        `Continuation ${message.id}: use live verification for attachment alignment.`,
      );
      continue;
    }
    const actualFiles = [...message.attachments];
    for (const card of exportMessage(message).embeds)
      if (card.image) {
        try {
          const url = new URL(card.image.url);
          if (
            !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname) ||
            !url.pathname.startsWith('/attachments/')
          )
            continue;
          const name = decodeURIComponent(url.pathname.split('/').at(-1));
          if (!actualFiles.some((f) => f.fileName === name))
            actualFiles.push({ fileName: name, url: card.image.localURL || card.image.url });
        } catch {
          /* Only uploaded attachment pictures are compared here. */
        }
      }
    if (expected.length !== actualFiles.length)
      report.errors.push(
        `Sources ${refs.join(', ')}: expected ${expected.length} attachments, copied export lists ${actualFiles.length}.`,
      );
    const remaining = [...actualFiles];
    for (const [index, expectedFile] of expected.entries()) {
      const matched = remaining.findIndex((f) => f.fileName === expectedFile.name);
      const actualFile = matched >= 0 ? remaining.splice(matched, 1)[0] : remaining.shift();
      if (!actualFile) continue;
      const row = {
        sourceMessageId: expectedFile.sourceMessageId,
        copiedMessageId: message.id,
        originalName: expectedFile.name,
        copiedName: actualFile.fileName,
        copiedMetadataBytes: actualFile.fileSizeBytes,
      };
      try {
        const before = await cacheAsset(
          original,
          expectedFile,
          path.join(DATA, 'comparison-evidence'),
        );
        const after = await cacheAsset(
          copied,
          { url: actualFile.url, name: actualFile.fileName },
          path.join(DATA, 'comparison-evidence'),
        );
        row.originalBytes = before.size;
        row.copiedBytes = after.size;
        row.originalDigest = before.digest;
        row.copiedDigest = after.digest;
        row.exactBytes = before.digest === after.digest;
        row.integrity = compareMediaBytes(
          await fs.readFile(before.cache),
          await fs.readFile(after.cache),
        );
        row.originalCache = before.cache;
        row.copiedCache = after.cache;
        if (!row.exactBytes) {
          row.originalPNG = pngInfo(await fs.readFile(before.cache));
          row.copiedPNG = pngInfo(await fs.readFile(after.cache));
        }
      } catch (error) {
        row.error = error.message;
      }
      report.files.push(row);
    }
  }
  report.summary = {
    files: report.files.length,
    exact: report.files.filter((f) => f.exactBytes).length,
    metadataOnly: report.files.filter((f) => f.integrity?.status === 'metadata-only').length,
    changedContent: report.files.filter((f) => f.integrity && !f.integrity.ok).length,
    unreadable: report.files.filter((f) => f.error).length,
    alignmentErrors: report.errors.length,
    unmatchedMessages: report.unmatched.length,
  };
  await atomicJSON(reportFile, report);
  return report;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const copiedFile = process.argv[2];
    if (!copiedFile)
      throw new Error(
        'Usage: node compare-exports.mjs "copied-test-channel.json" ["original-channel.json"]',
      );
    const last = JSON.parse(await fs.readFile(path.join(DATA, 'last-input.json'), 'utf8'));
    const original = await loadExport(process.argv[3] || last.path);
    const copied = await loadExport(copiedFile);
    if (String(original.channel.id) === String(copied.channel.id))
      throw new Error(
        'Both exports are from the original channel. Choose the copied #migration-test channel for the comparison export.',
      );
    const reportFile = path.join(DATA, 'attachment-comparison.json');
    const report = await compareExports(original, copied, reportFile);
    console.log(
      JSON.stringify(
        {
          ...report.summary,
          differences: report.files
            .filter((f) => !f.exactBytes)
            .map(({ originalPNG, copiedPNG, ...row }) => ({
              ...row,
              originalPNG: originalPNG
                ? {
                    width: originalPNG.width,
                    height: originalPNG.height,
                    bitDepth: originalPNG.bitDepth,
                  }
                : null,
              copiedPNG: copiedPNG
                ? { width: copiedPNG.width, height: copiedPNG.height, bitDepth: copiedPNG.bitDepth }
                : null,
            })),
          reportFile,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
