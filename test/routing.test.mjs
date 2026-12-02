import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadExport,
  prepare,
  chooseSample,
  conversationUnits,
  atomicJSON,
  readJSON,
  reconcile,
} from '../core.mjs';
import {
  routePreparedMessages,
  splitPreparedRoutes,
  checkRouteTargets,
  importRoutedPlan,
} from '../routing.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '.test-work');
async function fixture(t) {
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'routing-'));
  t.after(async () => {
    const real = await fs.realpath(dir);
    if (!real.startsWith(root + path.sep)) throw new Error('Unsafe test cleanup');
    await fs.rm(real, { recursive: true, force: true });
  });
  await fs.mkdir(path.join(dir, 'files'));
  const messages = [];
  for (let i = 1; i <= 5; i++) {
    await fs.writeFile(path.join(dir, 'files', `${i}.png`), Buffer.from(`original-picture-${i}`));
    messages.push({
      id: String(i),
      timestamp: `2023-01-0${i}T12:00:00Z`,
      content: `Text ${i}`,
      author: { id: '99', name: 'Player' },
      attachments: [{ fileName: `${i}.png`, url: `files/${i}.png` }],
      embeds: [],
      reactions: [],
      ...(i === 2 || i === 3 ? { reference: { messageId: String(i - 1) } } : {}),
    });
  }
  const file = path.join(dir, 'export.json');
  await atomicJSON(file, {
    guild: { id: '1', name: 'Old guild' },
    channel: { id: '2', name: 'wow' },
    messages,
  });
  const source = await loadExport(file),
    data = path.join(dir, 'data'),
    base = await prepare(source, chooseSample(source, 'all'), data, () => {}, fetch, {
      includeTransferFooter: true,
    });
  return { dir, source, data, base };
}
class Webhook {
  constructor(id, channel) {
    this.webhook = { id };
    this.info = { id, guild_id: '10', channel_id: channel };
    this.posts = new Map();
    this.bytes = new Map();
    this.sent = 0;
  }
  async get() {
    return { ...this.info };
  }
  async getMessage(id) {
    const post = this.posts.get(id);
    if (!post) throw new Error('missing post');
    return post;
  }
  async send(payload, files = []) {
    const id = String(BigInt(this.webhook.id) * 1000n + BigInt(++this.sent));
    const attachments = await Promise.all(
      files.map(async (file, i) => {
        const url = `https://cdn.discordapp.com/attachments/${this.info.channel_id}/${id}/${file.name}`;
        this.bytes.set(url, await fs.readFile(file.cache));
        return { id: String(i), filename: file.name, url, size: file.size };
      }),
    );
    const post = {
      id,
      channel_id: this.info.channel_id,
      content: payload.content,
      author: { username: payload.username },
      embeds: payload.embeds || [],
      attachments,
    };
    this.posts.set(id, post);
    return post;
  }
  async downloadAttachment(file) {
    return this.bytes.get(file.url);
  }
}
const expected = { channelId: '20', transmogChannelId: '21' };
test('whole messages split into disjoint routes with correct captions, counts, media and reply context; resumes send nothing twice', async (t) => {
  const f = await fixture(t),
    routed = await routePreparedMessages(f.base, ['1', '2', '3', '4', '5'], ['2', '4'], f.data);
  assert.equal(conversationUnits(f.base).length, 1);
  assert.equal(conversationUnits(routed).length, 5);
  const restored = await readJSON(path.join(f.data, 'plans', `${routed.id}.json`));
  assert.deepEqual(restored.routing.transmogIds, ['2', '4']);
  const parts = await splitPreparedRoutes(routed, f.data);
  assert.deepEqual(
    parts.map((r) => r.plan.messages.map((m) => m.id)),
    [
      ['1', '3', '5'],
      ['2', '4'],
    ],
  );
  const primary = new Webhook('100', '20'),
    transmog = new Webhook('101', '21');
  const results = await importRoutedPlan(
    routed,
    f.source,
    f.data,
    primary,
    transmog,
    null,
    expected,
  );
  assert.deepEqual(
    results.map((r) => r.verification.sourceMessages),
    [3, 2],
  );
  assert.deepEqual(
    results.map((r) => r.verification.exactFiles),
    [3, 2],
  );
  assert.ok(
    [...primary.posts.values()].some((p) => p.content.includes('Importing: **3 messages**')),
  );
  assert.ok(
    [...transmog.posts.values()].some((p) => p.content.includes('Importing: **2 messages**')),
  );
  const primaryText = [...primary.posts.values()].map((p) => p.content).join('\n'),
    secondaryText = [...transmog.posts.values()].map((p) => p.content).join('\n');
  assert.ok(primaryText.includes('Reply to Player: Text 2'));
  assert.ok(secondaryText.includes('Reply to Player: Text 1'));
  assert.ok(!primaryText.includes('excluded message'));
  assert.ok(!secondaryText.includes('excluded message'));
  assert.deepEqual(
    [...primary.posts.values()].flatMap((p) => p.attachments.map((a) => a.filename)),
    ['1.png', '3.png', '5.png'],
  );
  assert.deepEqual(
    [...transmog.posts.values()].flatMap((p) => p.attachments.map((a) => a.filename)),
    ['2.png', '4.png'],
  );
  const sent = [primary.sent, transmog.sent];
  await importRoutedPlan(routed, f.source, f.data, primary, transmog, null, expected);
  assert.deepEqual([primary.sent, transmog.sent], sent);
  transmog.info.channel_id = '22';
  await assert.rejects(
    importRoutedPlan(routed, f.source, f.data, primary, transmog, null, {
      ...expected,
      transmogChannelId: '22',
    }),
    /webhook moved/,
  );
  transmog.info.channel_id = '21';
  const changed = await routePreparedMessages(f.base, ['1', '2', '3', '4', '5'], ['2'], f.data);
  await assert.rejects(
    importRoutedPlan(changed, f.source, f.data, primary, transmog, null, expected),
    /different message selection/,
  );
  assert.deepEqual([primary.sent, transmog.sent], sent);
});
test('destinations and all local bytes are checked before either route can post', async (t) => {
  const f = await fixture(t),
    routed = await routePreparedMessages(f.base, ['1', '2', '3', '4', '5'], ['2', '4'], f.data);
  const primary = new Webhook('100', '20'),
    transmog = new Webhook('101', '21');
  await assert.rejects(
    checkRouteTargets(routed, f.data, primary, null),
    /Paste the second channel webhook/,
  );
  transmog.info.channel_id = '20';
  await assert.rejects(checkRouteTargets(routed, f.data, primary, transmog), /different channel/);
  transmog.info.channel_id = '21';
  transmog.info.guild_id = '11';
  await assert.rejects(
    checkRouteTargets(routed, f.data, primary, transmog),
    /same destination server/,
  );
  transmog.info.guild_id = '10';
  await assert.rejects(
    importRoutedPlan(routed, f.source, f.data, primary, transmog, null, {
      ...expected,
      transmogChannelId: '22',
    }),
    /destination changed/,
  );
  await fs.appendFile(routed.messages.find((m) => m.id === '4').assets[0].cache, 'damaged');
  await assert.rejects(
    importRoutedPlan(routed, f.source, f.data, primary, transmog, null, expected),
    /backup file changed/,
  );
  assert.equal(primary.sent + transmog.sent, 0);
});
test('stopping after the main destination resumes only the unfinished transmog route', async (t) => {
  const f = await fixture(t),
    routed = await routePreparedMessages(f.base, ['1', '2', '3', '4', '5'], ['2', '4'], f.data);
  const primary = new Webhook('100', '20'),
    transmog = new Webhook('101', '21');
  await assert.rejects(
    importRoutedPlan(
      routed,
      f.source,
      f.data,
      primary,
      transmog,
      null,
      expected,
      () => {},
      () => primary.sent === 3,
    ),
    /Stopped between messages/,
  );
  assert.equal(primary.sent, 3);
  assert.equal(transmog.sent, 0);
  const result = await importRoutedPlan(
    routed,
    f.source,
    f.data,
    primary,
    transmog,
    null,
    expected,
  );
  assert.equal(result.length, 2);
  assert.equal(primary.sent, 3);
  assert.equal(transmog.sent, 3);
});
test('an uncertain send in either destination blocks both routes until it is reconciled', async (t) => {
  const f = await fixture(t),
    routed = await routePreparedMessages(f.base, ['1', '2', '3', '4', '5'], ['2', '4'], f.data);
  const primary = new Webhook('100', '20'),
    transmog = new Webhook('101', '21'),
    send = transmog.send.bind(transmog);
  let accepted;
  transmog.send = async (...args) => {
    accepted = await send(...args);
    throw Object.assign(new Error('unknown outcome'), { uncertain: true });
  };
  await assert.rejects(
    importRoutedPlan(routed, f.source, f.data, primary, transmog, null, expected),
    /unknown outcome/,
  );
  const sent = [primary.sent, transmog.sent];
  transmog.send = send;
  await assert.rejects(
    importRoutedPlan(routed, f.source, f.data, primary, transmog, null, expected),
    /Resolve the interrupted post/,
  );
  assert.deepEqual([primary.sent, transmog.sent], sent);
  const checked = await checkRouteTargets(routed, f.data, primary, transmog);
  await reconcile(checked.routes[1].journalFile, 'header', 'found', accepted.id, transmog);
  await importRoutedPlan(routed, f.source, f.data, primary, transmog, null, expected);
  assert.equal(primary.sent, 3);
  assert.equal(transmog.sent, 3);
});
test('unchecked messages stay excluded, empty routes send nothing, and turning routing off restores a normal selection', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    routePreparedMessages(f.base, ['1', '2'], ['3'], f.data),
    /Only included messages/,
  );
  await assert.rejects(
    routePreparedMessages(f.base, ['1', '2'], ['2', '2'], f.data),
    /valid messages/,
  );
  const routed = await routePreparedMessages(f.base, ['2', '3'], ['2', '3'], f.data);
  assert.equal(routed.messages[0].excludedReplyParent, true);
  const primary = new Webhook('100', '20'),
    transmog = new Webhook('101', '21');
  const result = await importRoutedPlan(
    routed,
    f.source,
    f.data,
    primary,
    transmog,
    null,
    expected,
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].key, 'transmog');
  assert.equal(primary.sent, 0);
  const off = await routePreparedMessages(f.base, ['2', '3'], [], f.data, false);
  assert.equal(off.routing, undefined);
  assert.equal(off.messages.length, 2);
});

test('a completed primary import with deleted posts can continue transmog only without reading or recreating primary posts', async (t) => {
  const f = await fixture(t),
    routed = await routePreparedMessages(f.base, ['1', '2', '3', '4', '5'], ['2', '4'], f.data);
  const primary = new Webhook('100', '20'),
    transmog = new Webhook('101', '21'),
    getMessage = primary.getMessage.bind(primary);
  primary.getMessage = async (id) => {
    const post = await getMessage(id);
    if (post.content.includes('Text 1')) throw new Error('Deleted by owner');
    return post;
  };
  await assert.rejects(
    importRoutedPlan(routed, f.source, f.data, primary, transmog, null, expected),
    /verification found 1/,
  );
  assert.equal(primary.sent, 3);
  assert.equal(transmog.sent, 0);
  const checked = await checkRouteTargets(routed, f.data, primary, transmog),
    journalBefore = await fs.readFile(checked.routes[0].journalFile, 'utf8');
  primary.getMessage = async () => {
    throw new Error('Continuation must not read old primary posts');
  };
  primary.send = async () => {
    throw new Error('Continuation must not send primary posts');
  };
  // An older open app tab omits the new flag; the safe continuation still works.
  const result = await importRoutedPlan(
    routed,
    f.source,
    f.data,
    primary,
    transmog,
    null,
    expected,
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].key, 'transmog');
  assert.equal(result[0].verification.ok, true);
  assert.equal(primary.sent, 3);
  assert.equal(transmog.sent, 3);
  assert.equal(await fs.readFile(checked.routes[0].journalFile, 'utf8'), journalBefore);
  const auditFiles = await fs.readdir(path.join(f.data, 'routing-continuations'));
  const audit = await readJSON(path.join(f.data, 'routing-continuations', auditFiles[0]));
  assert.equal(audit.action, 'transmog-only');
  assert.equal(audit.primaryVerification.ok, false);
  assert.equal(audit.transmogMessages, 2);
  await importRoutedPlan(
    routed,
    f.source,
    f.data,
    primary,
    transmog,
    null,
    expected,
    () => {},
    () => false,
    { onlyTransmog: true },
  );
  assert.equal(transmog.sent, 3);
});

test('transmog-only continuation refuses an unfinished primary transfer', async (t) => {
  const f = await fixture(t),
    routed = await routePreparedMessages(f.base, ['1', '2', '3', '4', '5'], ['2', '4'], f.data);
  const primary = new Webhook('100', '20'),
    transmog = new Webhook('101', '21');
  await assert.rejects(
    importRoutedPlan(
      routed,
      f.source,
      f.data,
      primary,
      transmog,
      null,
      expected,
      () => {},
      () => false,
      { onlyTransmog: true },
    ),
    /every main-channel post/,
  );
  assert.equal(primary.sent + transmog.sent, 0);
});
