import path from 'node:path';
import { readJSON } from '../core.mjs';

export const DEFAULT_ARCHIVER = Object.freeze({
  displayName: 'Channel Archiver',
  avatarURL: '',
  inviteURL: '',
});

// Personal settings are deliberately optional and excluded from source control.
// Existing installs keep their filenames and archived plan identities.
export async function loadSettings(root, env = process.env) {
  const configDir = path.resolve(env.MIGRATOR_CONFIG_DIR || root);
  return {
    dataDir: path.resolve(env.MIGRATOR_DATA_DIR || path.join(root, 'data')),
    archiver: {
      ...DEFAULT_ARCHIVER,
      ...(await readJSON(path.join(configDir, 'archiver-profile.json'), {})),
    },
    missingEmbedImages: await readJSON(path.join(configDir, 'media-exceptions.json'), []),
  };
}
