import fs from 'node:fs/promises';
import path from 'node:path';

const ROOT_FILES = new Set([
  '.gitignore',
  '.gitattributes',
  '.prettierrc.json',
  '.prettierignore',
  'package.json',
  'package-lock.json',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'SECURITY.md',
  'CONTRIBUTING.md',
  'Start Migrator.cmd',
  'Start-Migrator.ps1',
  'archiver-profile.example.json',
  'media-exceptions.example.json',
  'core.mjs',
  'server.mjs',
  'announcement-filter.mjs',
  'audit-export.mjs',
  'compare-exports.mjs',
  'destination-label.mjs',
  'diagnose.mjs',
  'link-cards.mjs',
  'media-integrity.mjs',
  'preview-refresh.mjs',
  'routing.mjs',
]);
const SOURCE_DIRS = ['lib', 'web', 'test', 'scripts', 'docs', 'examples', '.github'];
const EXTENSIONS = new Set(['.mjs', '.js', '.json', '.html', '.css', '.md', '.yml', '.yaml']);

export async function publicFiles(root) {
  const files = [];
  async function walk(relative) {
    const info = await fs.lstat(path.join(root, relative)).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info) return;
    if (info.isSymbolicLink())
      throw new Error(`Release directories cannot be symlinks: ${relative}`);
    const entries = await fs
      .readdir(path.join(root, relative), { withFileTypes: true })
      .catch((error) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.name !== '.github') continue;
      const name = path.posix.join(relative, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Release files cannot be symlinks: ${name}`);
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) files.push(name);
    }
  }
  for (const name of ROOT_FILES)
    if (
      await fs.stat(path.join(root, name)).then(
        () => true,
        () => false,
      )
    )
      files.push(name);
  for (const dir of SOURCE_DIRS) await walk(dir);
  return files.sort();
}

export async function checkPublicFiles(root, files) {
  for (const name of files) {
    const file = path.join(root, name);
    if ((await fs.lstat(file)).isSymbolicLink())
      throw new Error(`Release files cannot be symlinks: ${name}`);
    const text = await fs.readFile(file, 'utf8');
    const secret =
      /https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d{15,}\/[A-Za-z0-9._-]{40,}/;
    const privatePath = /[A-Z]:[\\/]Users[\\/][^\s\\/'"<>]+[\\/](?:OneDrive|Desktop|AppData)/i;
    if (secret.test(text) || privatePath.test(text))
      throw new Error(`Possible private data in public file: ${name}`);
    if (!name.endsWith('.json') || name === 'examples/demo.json') continue;
    const value = JSON.parse(text);
    const archive =
      Array.isArray(value?.messages) &&
      ((value.guild && value.channel) || (value.sourceFile && value.sourceChannel));
    const journal = value?.planId && value.destination && value.posts;
    if (archive || journal) throw new Error(`Private migration data in public file: ${name}`);
  }
}
