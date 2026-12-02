import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { publicFiles, checkPublicFiles } from './public-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { version } = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version))
  throw new Error('Set a numeric release version in package.json.');
const files = await publicFiles(root);
await checkPublicFiles(root, files);
// Always create a fresh review folder. Never clean up a user's earlier release
// or touch the private runtime data while preparing a public source snapshot.
await fs.mkdir(path.join(root, 'dist'), { recursive: true });
const output = await fs.mkdtemp(path.join(root, 'dist', `github-${version}-`));
const manifest = [];
for (const name of files) {
  const bytes = await fs.readFile(path.join(root, name));
  const target = path.join(output, name);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, bytes);
  manifest.push({
    file: name,
    bytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  });
}
await fs.writeFile(
  path.join(output, 'RELEASE-MANIFEST.json'),
  JSON.stringify(manifest, null, 2) + '\n',
);
console.log(`Prepared ${files.length} public source files: ${output}`);
console.log(
  'Private settings, exports, runtime data, reports and screenshots were excluded. Nothing was published.',
);
