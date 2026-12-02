import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { publicFiles, checkPublicFiles } from './public-files.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = await publicFiles(root);
await checkPublicFiles(root, files);
function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
for (const file of files.filter((file) => /\.(mjs|js)$/.test(file))) run(['--check', file]);
run(['node_modules/prettier/bin/prettier.cjs', '--check', '.']);
run(['--test', ...files.filter((file) => file.startsWith('test/') && file.endsWith('.test.mjs'))]);
console.log('Syntax, formatting, public-file checks and offline tests passed.');
