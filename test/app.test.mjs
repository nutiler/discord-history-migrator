import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { loadSettings } from '../lib/settings.mjs';
import { publicFiles, checkPublicFiles } from '../scripts/public-files.mjs';
import { phaseLabel, progressState } from '../web/status.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
async function workspace(t) {
  const parent = path.join(root, 'test', '.test-work');
  await fs.mkdir(parent, { recursive: true });
  const dir = await fs.mkdtemp(path.join(parent, 'app-'));
  t.after(async () => {
    const real = await fs.realpath(dir);
    assert.ok(real.startsWith(parent + path.sep));
    await fs.rm(real, { recursive: true, force: true });
  });
  return dir;
}

test('fresh installs have generic defaults while existing personal settings remain optional and local', async (t) => {
  const dir = await workspace(t),
    fresh = await loadSettings(dir, {});
  assert.equal(fresh.archiver.displayName, 'Channel Archiver');
  assert.equal(fresh.archiver.avatarURL, '');
  assert.deepEqual(fresh.missingEmbedImages, []);
  await fs.writeFile(
    path.join(dir, 'archiver-profile.json'),
    JSON.stringify({ displayName: 'Local archiver' }),
  );
  const custom = await loadSettings(dir, {});
  assert.equal(custom.archiver.displayName, 'Local archiver');
  assert.equal(
    (await loadSettings(root, { MIGRATOR_DATA_DIR: dir, MIGRATOR_CONFIG_DIR: dir })).dataDir,
    dir,
  );
});

test('copying, verification and paused progress have distinct user-facing states', () => {
  assert.equal(phaseLabel({ phase: 'complete', result: { plan: {} } }, true), 'Preview ready');
  assert.equal(
    phaseLabel(
      { phase: 'error', error: 'Import finished but verification found 2 issue(s).' },
      true,
    ),
    'Copied — review needed',
  );
  assert.equal(
    phaseLabel({ phase: 'error', error: 'Stopped between messages.' }, true),
    'Paused — progress saved',
  );
  const state = progressState({
    phase: 'importing',
    logs: [{ message: '#transmog: Copied 77/77 source messages.' }],
  });
  assert.equal(state.current, 77);
  assert.match(state.label, /checking/);
  assert.doesNotMatch(state.label, /verified/i);
  assert.equal(progressState({ phase: 'complete', logs: [] }), null);
});

test('the public allowlist excludes private settings, data and screenshots and rejects credential-like content', async (t) => {
  const dir = await workspace(t);
  for (const name of [
    'server.mjs',
    'archiver-profile.json',
    'media-exceptions.json',
    'private-chat.json',
    'private.png',
  ])
    await fs.writeFile(path.join(dir, name), 'private');
  await fs.mkdir(path.join(dir, 'data'));
  await fs.writeFile(path.join(dir, 'data', 'report.json'), 'private');
  await fs.mkdir(path.join(dir, 'test', '.test-work'), { recursive: true });
  await fs.writeFile(path.join(dir, 'test', '.test-work', 'secret.json'), 'private');
  const files = await publicFiles(dir);
  assert.deepEqual(files, ['server.mjs']);
  const credential = [
    'https://discord.com/api/webhooks',
    '123456789012345678',
    'x'.repeat(60),
  ].join('/');
  await fs.writeFile(path.join(dir, 'server.mjs'), credential);
  await assert.rejects(checkPublicFiles(dir, files), /Possible private data/);
  await fs.writeFile(path.join(dir, 'server.mjs'), 'export const safe = true;');
  await checkPublicFiles(dir, files);
  await fs.mkdir(path.join(dir, 'examples'));
  const archive = JSON.stringify({ guild: { id: '1' }, channel: { id: '2' }, messages: [] });
  await fs.writeFile(path.join(dir, 'examples', 'demo.json'), archive);
  await checkPublicFiles(dir, await publicFiles(dir));
  await fs.writeFile(path.join(dir, 'examples', 'other-export.json'), archive);
  await assert.rejects(
    checkPublicFiles(dir, await publicFiles(dir)),
    /Private migration data in public file: examples\/other-export\.json/,
  );
});

test('the local app prepares a synthetic preview and persists routing with no Discord credentials', async (t) => {
  const dir = await workspace(t);
  await fs.writeFile(
    path.join(dir, 'last-input.json'),
    JSON.stringify({ path: path.join(dir, 'moved-export.json'), planId: 'a'.repeat(20) }),
  );
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: root,
    env: {
      ...process.env,
      MIGRATOR_DATA_DIR: dir,
      MIGRATOR_CONFIG_DIR: dir,
      MIGRATOR_REUSE_RUNTIME: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  });
  let output = '',
    errors = '';
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`App startup timed out: ${errors}`)), 15000);
    timer.unref();
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = /http:\/\/127\.0\.0\.1:\d+\/#([a-f0-9]{64})/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(new URL(match[0]));
      }
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`App exited ${code}: ${errors}`));
    });
  });
  const token = url.hash.slice(1),
    origin = url.origin;
  const call = (route, body, extra = {}) =>
    fetch(`${origin}/api/${route}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'x-session-token': token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...extra,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  assert.equal((await fetch(`${origin}/api/bootstrap`)).status, 403);
  assert.equal((await call('bootstrap', undefined, { Origin: 'https://example.com' })).status, 403);
  const initial = await (await call('bootstrap')).json();
  assert.equal(initial.plan, null);
  assert.match(initial.restoreNotice, /last export could not be reopened/);
  for (const name of ['/', '/app.js', '/dom.js', '/status.js', '/style.css'])
    assert.equal((await fetch(origin + name)).status, 200);
  assert.equal((await call('demo', {})).status, 200);
  let state;
  for (let i = 0; i < 100; i++) {
    state = await (await call('status')).json();
    if (!state.busy) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(state.job.phase, 'complete', state.job.error);
  const plan = state.job.result.plan;
  assert.equal(plan.messages.length, 4);
  assert.equal(plan.archiver.avatarURL, '');
  assert.equal(plan.fileCount, 0);
  const routed = await (
    await call('route-messages', {
      planId: plan.id,
      includedIds: plan.messages.map((m) => m.id),
      transmogIds: ['103'],
      enabled: true,
    })
  ).json();
  assert.equal(routed.plan.routing.transmogCount, 1);
  assert.equal(routed.plan.routing.primaryCount, 3);
  const restored = await (await call('bootstrap')).json();
  assert.equal(restored.plan.id, routed.plan.id);
  assert.equal(restored.restoreNotice, null);
  assert.equal(
    (await call('check-target', { webhook: 'https://example.com/not-a-webhook' })).status,
    400,
  );
  assert.equal((await call('stop', {})).status, 200);
});
