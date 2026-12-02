import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadExport,
  chooseSample,
  prepare,
  selectPreparedMessages,
  assertMessageSelectionCompatible,
  messageParts,
  conversationUnits,
  bodyText,
  compactWhitespace,
  parseWebhook,
  allowedMediaURL,
  cacheAsset,
  MAX_FILE,
  Discord,
  importPlan,
  importFooter,
  footerPayload,
  reconcile,
  readJSON,
  atomicJSON,
  safeName,
  directAvatarURL,
  journalFileFor,
  JOURNAL_NAME,
  verifyJournal,
  suppressAutomaticPreviews,
} from '../core.mjs';
import { diagnosePreviousImport } from '../diagnose.mjs';
import { exportMessage, cardLength, verifyCards } from '../link-cards.mjs';

const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const TEST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '.test-work');
async function tempDir(t, prefix) {
  await fs.mkdir(TEST_ROOT, { recursive: true });
  const dir = await fs.mkdtemp(path.join(TEST_ROOT, prefix));
  t.after(async () => {
    const resolved = await fs.realpath(dir);
    if (!resolved.startsWith(TEST_ROOT + path.sep))
      throw new Error('Refusing test cleanup outside the test workspace.');
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return dir;
}
async function fixture(t, count = 60) {
  const dir = await tempDir(t, 'fixture-');
  await fs.mkdir(path.join(dir, 'archive_Files'));
  await fs.writeFile(path.join(dir, 'archive_Files', 'avatar.png'), png);
  await fs.writeFile(path.join(dir, 'archive_Files', 'picture.png'), png);
  const messages = Array.from({ length: count }, (_, i) => ({
    id: String(100000000000000000n + BigInt(i)),
    type: 'Default',
    timestamp: new Date(Date.UTC(2021, 0, 1, 0, i)).toISOString(),
    content: `Message ${i} <@123> <:raid:456> @everyone`,
    author: {
      id: String(123 + (i % 2)),
      nickname: 'Guild member',
      name: 'member',
      avatarUrl: 'archive_Files\\avatar.png',
    },
    attachments:
      i === 20
        ? [{ id: '900', url: 'archive_Files\\picture.png', fileName: 'SPOILER_picture.png' }]
        : [],
    embeds: [],
    reactions: [],
    mentions: [{ id: '123', nickname: 'Guild member' }],
    inlineEmojis: [],
    ...(i === 21 ? { reference: { messageId: String(100000000000000020n) } } : {}),
  }));
  const input = {
    guild: { id: '1', name: 'Old guild' },
    channel: { id: '2', name: 'raid-chat' },
    messages,
  };
  const file = path.join(dir, 'archive.json');
  await fs.writeFile(file, '\uFEFF' + JSON.stringify(input));
  const source = await loadExport(file);
  return { dir, file, source, input, data: path.join(dir, 'data') };
}

class FakeWebhook {
  constructor(id, channel) {
    this.webhook = { id };
    this.info = { id, guild_id: '3', channel_id: channel };
    this.posts = new Map();
    this.sent = 0;
    this.fileBytes = new Map();
  }
  async get() {
    return this.info;
  }
  async getMessage(id) {
    const post = this.posts.get(id);
    if (!post) throw new Error('message deleted');
    return post;
  }
  async send(payload, files = []) {
    this.sent++;
    const id = String(BigInt(this.webhook.id) * 10000n + BigInt(this.sent));
    const post = {
      id,
      channel_id: this.info.channel_id,
      content: payload.content,
      author: { username: payload.username },
      embeds: structuredClone(payload.embeds || []),
      attachments: files.map((f, i) => ({
        id: String(i),
        filename: f.name,
        size: f.size,
        url: `https://cdn.discordapp.com/attachments/${this.info.channel_id}/${id}/${f.name}?ex=expired&hm=signature`,
      })),
    };
    for (const [i, file] of files.entries())
      this.fileBytes.set(post.attachments[i].url, await fs.readFile(file.cache));
    const embedded = new Set();
    for (const embed of post.embeds)
      if (embed.image?.url.startsWith('attachment://')) {
        const file = post.attachments.find(
          (f) => f.filename === embed.image.url.slice('attachment://'.length),
        );
        embed.type = 'rich';
        embed.image.url = file.url;
        embedded.add(file.id);
      }
    post.attachments = post.attachments.filter((f) => !embedded.has(f.id));
    this.posts.set(id, post);
    return post;
  }
  async downloadAttachment(attachment) {
    const bytes = this.fileBytes.get(attachment.url);
    if (!bytes) throw new Error('attachment unavailable');
    return bytes;
  }
}

test('DCE schema: BOM, Unicode paths, chronological sorting, and exact string IDs', async (t) => {
  const f = await fixture(t);
  f.input.messages.reverse();
  await fs.writeFile(f.file, JSON.stringify(f.input));
  const source = await loadExport(f.file);
  assert.equal(source.messages[0].id, '100000000000000000');
  f.input.messages[1].id = 100000000000000001;
  await fs.writeFile(f.file, JSON.stringify(f.input));
  await assert.rejects(loadExport(f.file), /IDs must be strings/);
});

test('unchecked messages omit their text and files, update counts and reply context, and can be restored', async (t) => {
  const f = await fixture(t, 25),
    original = await fs.readFile(f.file);
  const base = await prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetch, {
    includeTransferFooter: true,
  });
  const omitted = base.messages[20],
    ids = base.messages.filter((m) => m.id !== omitted.id).map((m) => m.id);
  const plan = await selectPreparedMessages(base, ids, f.data);
  assert.equal(plan.messages.length, 24);
  assert.deepEqual(plan.manualSelection.excludedIds, [omitted.id]);
  assert.notEqual(plan.id, base.id);
  assert.equal(base.messages.length, 25);
  assert.deepEqual(await fs.readFile(f.file), original);
  assert.equal(
    plan.messages.some((m) => m.assets.some((a) => a.name === 'SPOILER_picture.png')),
    false,
  );
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5'),
    file = await journalFileFor(plan, f.data, target.webhook.id);
  const journal = await importPlan(plan, f.source, target, assets, file);
  assert.equal(journal.verification.ok, true);
  assert.equal(journal.verification.sourceMessages, 24);
  assert.equal(journal.copied[omitted.id], undefined);
  const texts = [...target.posts.values()].map((p) => p.content).join('\n');
  assert.doesNotMatch(texts, /Message 20 /);
  assert.match(texts, /Reply to an excluded message/);
  assert.match(texts, /\*\*24 messages\*\*/);
  assert.equal((await selectPreparedMessages(base, ids, f.data)).id, plan.id);
  assert.equal(
    (
      await selectPreparedMessages(
        base,
        base.messages.map((m) => m.id),
        f.data,
      )
    ).id,
    base.id,
  );
  await assertMessageSelectionCompatible(plan, await target.get(), f.data);
  await assert.rejects(
    assertMessageSelectionCompatible(base, await target.get(), f.data),
    /different message selection/,
  );
  await assertMessageSelectionCompatible(base, { guild_id: '3', channel_id: '50' }, f.data);
});
test('an empty message selection stays restorable and refuses importing; unknown IDs are rejected', async (t) => {
  const f = await fixture(t, 3),
    base = await prepare(f.source, chooseSample(f.source, 'all'), f.data);
  const empty = await selectPreparedMessages(base, [], f.data);
  assert.equal(empty.messages.length, 0);
  assert.equal(empty.manualSelection.excludedIds.length, 3);
  await assert.rejects(
    importPlan(
      empty,
      f.source,
      {
        get() {
          throw new Error('Must not contact Discord');
        },
      },
      null,
      path.join(f.data, 'empty.json'),
    ),
    /Select at least one/,
  );
  assert.equal(
    (await selectPreparedMessages(base, [base.messages[0].id], f.data)).messages.length,
    1,
  );
  await assert.rejects(selectPreparedMessages(base, ['unknown'], f.data), /unknown or duplicate/);
  await assert.rejects(
    selectPreparedMessages(base, [base.messages[0].id, base.messages[0].id], f.data),
    /unknown or duplicate/,
  );
  await assert.rejects(selectPreparedMessages(empty, [], f.data), /original prepared plan/);
});

test('preflight identifies the source message and failed media without saving a partial plan', async (t) => {
  const f = await fixture(t, 69);
  f.source.messages[67].embeds.push({
    thumbnail: { url: 'https://media.discordapp.net/attachments/1/2/missing.jpg' },
  });
  const fetcher = async () => new Response('Not found', { status: 404 });
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetcher),
    /Message 68 \(100000000000000067\), embed image missing\.jpg: Media download failed \(HTTP 404\)/,
  );
  await assert.rejects(fs.readdir(path.join(f.data, 'plans')), { code: 'ENOENT' });
});

test('filtered full imports preserve engaged announcements, reply links, all other messages, and resumable identities', async (t) => {
  const f = await fixture(t, 70);
  for (const message of f.source.messages) message.author.isBot = false;
  for (let index = 64; index < 69; index++) {
    const message = f.source.messages[index];
    message.author = { id: '900', isBot: true, name: 'Warcraft #announcements' };
    message.content = `Update ${index}`;
  }
  f.source.messages[64].attachments = [{ url: 'missing-news.png', fileName: 'missing-news.png' }];
  f.source.messages[67].reactions = [{ emoji: { name: '🔥' }, count: 1 }];
  f.source.messages[69].reference = { messageId: f.source.messages[65].id };
  const plan = await prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetch, {
    filterAnnouncementRuns: true,
  });
  assert.equal(plan.messages.length, 68);
  assert.deepEqual(
    plan.announcementFilter.omitted.map((m) => m.row),
    [65, 67],
  );
  assert.equal(f.source.messages.length, 70);
  assert.ok(plan.messages.some((m) => m.id === f.source.messages[65].id));
  assert.match(plan.warnings.join(' '), /omitted 2/);
  const target = new FakeWebhook('10', '20'),
    assets = new FakeWebhook('11', '21'),
    file = path.join(f.data, 'filtered-journal.json');
  const journal = await importPlan(plan, f.source, target, assets, file);
  assert.equal(journal.verification.ok, true);
  assert.equal(Object.keys(journal.copied).length, 68);
  assert.equal(journal.copied[f.source.messages[64].id], undefined);
  const replyId = journal.copied[f.source.messages[69].id][0];
  assert.ok(
    target.posts.get(replyId).content.includes(`/${journal.copied[f.source.messages[65].id][0]})`),
  );
  const sent = target.sent;
  await importPlan(plan, f.source, target, assets, file);
  assert.equal(target.sent, sent);
  f.source.messages[64].attachments = [];
  const unfiltered = await prepare(f.source, chooseSample(f.source, 'all'), f.data);
  assert.equal(unfiltered.messages.length, 70);
  assert.notEqual(unfiltered.id, plan.id);
  f.source.messages[64].attachments = [{ url: 'missing-news.png', fileName: 'missing-news.png' }];
  f.source.messages[64].reactions = [{ count: 1 }];
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetch, {
      filterAnnouncementRuns: true,
    }),
    /Message 65 .*Missing downloaded asset/,
  );
});

test('files up to 50 MiB prepare and large archives use separate verified upload batches', async (t) => {
  const f = await fixture(t, 1);
  for (const name of ['large-one.rar', 'large-two.rar']) {
    const handle = await fs.open(path.join(f.dir, 'archive_Files', name), 'w');
    await handle.truncate(name === 'large-one.rar' ? MAX_FILE - 1024 * 1024 : MAX_FILE);
    await handle.close();
  }
  f.source.messages[0].attachments = ['large-one.rar', 'picture.png', 'large-two.rar'].map(
    (name) => ({ url: `archive_Files/${name}`, fileName: name }),
  );
  const plan = await prepare(f.source, chooseSample(f.source, 'all'), f.data);
  const parts = messageParts(plan.messages[0], f.source, {}, {}, null, 9);
  assert.equal(parts.length, 3);
  assert.equal(parts[0].files[0].size, MAX_FILE - 1024 * 1024);
  assert.equal(parts[0].files.length, 1);
  assert.equal(parts[1].files.length, 1);
  assert.equal(parts[1].files[0].name, 'picture.png');
  assert.equal(parts[2].files[0].size, MAX_FILE);
  const target = new FakeWebhook('10', '20'),
    assets = new FakeWebhook('11', '21');
  const journal = await importPlan(
    plan,
    f.source,
    target,
    assets,
    path.join(f.data, 'large-journal.json'),
  );
  assert.equal(journal.verification.ok, true);
  assert.equal(journal.verification.filesVerified, 4);
});

test('a selection containing only unattended announcement runs stops before posting', async (t) => {
  const f = await fixture(t, 2);
  for (const message of f.source.messages)
    message.author = { id: '900', isBot: true, name: 'Game #announcements' };
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetch, {
      filterAnnouncementRuns: true,
    }),
    /All selected messages are unattended/,
  );
});

test('sample is contiguous, capped at 50, and prefers offline assets', async (t) => {
  const f = await fixture(t, 70);
  f.source.messages[69].attachments.push({
    url: 'https://cdn.discordapp.com/attachments/1/2/missing.png',
  });
  const result = chooseSample(f.source);
  assert.equal(result.messages.length, 50);
  assert.ok(result.start <= 20);
  assert.equal(chooseSample(f.source, '1').start, 1);
  assert.throws(() => chooseSample(f.source, '-1'), /Start message/);
});

test('local assets prefer literal percent-escaped filenames and still resolve encoded paths safely', async (t) => {
  const f = await fixture(t, 1);
  const literal = 'https%3A%2F%2Fcdn.evbuc.com%2Fimages%2F324-752ee73254846839.20220726-172042';
  await fs.writeFile(path.join(f.dir, 'archive_Files', literal), png);
  const saved = await cacheAsset(
    f.source,
    { url: `archive_Files\\${literal}`, name: literal },
    path.join(f.data, 'media'),
  );
  assert.deepEqual(await fs.readFile(saved.cache), png);
  await fs.writeFile(path.join(f.dir, 'archive_Files', 'picture with spaces.png'), png);
  const encoded = await cacheAsset(
    f.source,
    { url: 'archive_Files/picture%20with%20spaces.png', name: 'picture.png' },
    path.join(f.data, 'media'),
  );
  assert.deepEqual(await fs.readFile(encoded.cache), png);
  // If both exist, the literal export filename wins over a decoded alias.
  await fs.writeFile(
    path.join(f.dir, 'archive_Files', 'picture%20with%20spaces.png'),
    Buffer.concat([png, Buffer.from([42])]),
  );
  const preferred = await cacheAsset(
    f.source,
    { url: 'archive_Files/picture%20with%20spaces.png', name: 'picture.png' },
    path.join(f.data, 'other-media'),
  );
  assert.equal(preferred.size, png.length + 1);
  const outside = await fixture(t, 1);
  const escape = path.relative(f.dir, outside.file).replaceAll('..', '%2E%2E');
  await assert.rejects(
    cacheAsset(f.source, { url: escape, name: 'escape' }, path.join(f.data, 'media')),
    /outside the export folder/,
  );
});

test('percent-escaped preview filenames verify with literal and URL-encoded CDN names without accepting other files', async (t) => {
  const f = await fixture(t, 2);
  const names = [
    'https%3A%2F%2Fcdn.evbuc.com%2Fimages%2F324-752ee73254846839.20220726-172042',
    '41DpynPUmUL._SR600%2c315_PIWhiteStrip%2cBo-fd86b8132bbcbb47.jpg',
  ];
  for (const [index, name] of names.entries()) {
    await fs.writeFile(path.join(f.dir, 'archive_Files', name), png);
    f.source.messages[index].embeds = [
      {
        title: `Card ${index}`,
        url: `https://example.com/${index}`,
        thumbnail: { url: `archive_Files/${name}` },
      },
    ];
    const card = { title: `Card ${index}`, image: { url: `attachment://${name}` } };
    for (const uploaded of [name, encodeURIComponent(name)])
      assert.doesNotThrow(() =>
        verifyCards(
          [card],
          [
            {
              title: card.title,
              image: { url: `https://cdn.discordapp.com/attachments/4/5/${uploaded}?ex=1` },
            },
          ],
        ),
      );
    assert.throws(
      () =>
        verifyCards(
          [card],
          [
            {
              title: card.title,
              image: { url: `https://cdn.discordapp.com/attachments/4/5/other-${name}` },
            },
          ],
        ),
      /filename differs/,
    );
    assert.throws(
      () =>
        verifyCards(
          [card],
          [{ title: card.title, image: { url: `https://evil.test/attachments/4/5/${name}` } }],
        ),
      /uploaded Discord file/,
    );
  }
  const plan = await prepare(f.source, chooseSample(f.source, 'all'), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const result = await importPlan(
    plan,
    f.source,
    target,
    assets,
    path.join(f.data, 'encoded-name.json'),
  );
  assert.equal(result.verification.ok, true);
  assert.equal(result.verification.sourceMessages, 2);
  assert.equal(result.verification.exactFiles, 3);
});

test('explicit missing-picture exceptions retain the message and links, verify, and never omit other failed media', async (t) => {
  const f = await fixture(t, 69);
  const message = f.source.messages[67];
  const url = 'https://media.discordapp.net/attachments/1/2/missing.jpg';
  message.content = 'https://media.discordapp.net/attachments/1/2/missing.jpg?old=1';
  message.embeds = [{ url: message.content, thumbnail: { url } }];
  const missingEmbedImages = [{ messageId: message.id, url }];
  const fetcher = async () => new Response('Not found', { status: 404 });
  const plan = await prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetcher, {
    missingEmbedImages,
  });
  assert.equal(plan.messages.length, 69);
  assert.equal(message.unavailableImages, undefined);
  const prepared = plan.messages[67];
  const parts = messageParts(prepared, f.source, {}, {}, null, 9);
  assert.match(
    parts[0].payload.content,
    /Pictures unavailable: missing\.jpg\. Original links preserved\./,
  );
  assert.ok(parts[0].payload.content.includes(message.content));
  assert.equal(parts[0].payload.embeds?.length || 0, 0);
  const target = new FakeWebhook('10', '20'),
    assets = new FakeWebhook('11', '21');
  const result = await importPlan(
    plan,
    f.source,
    target,
    assets,
    path.join(f.data, 'journal.json'),
  );
  assert.equal(result.verification.ok, true);
  assert.equal(result.verification.sourceMessages, 69);
  await assert.rejects(
    prepare(
      f.source,
      chooseSample(f.source, 'all'),
      f.data,
      () => {},
      async () => new Response('', { status: 500 }),
      { missingEmbedImages },
    ),
    /HTTP 500/,
  );
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetcher, {
      missingEmbedImages: [{ messageId: 'other', url }],
    }),
    /HTTP 404/,
  );
  message.attachments.push({ url, fileName: 'missing.jpg' });
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetcher, {
      missingEmbedImages,
    }),
    /attachment missing\.jpg/,
  );
});

test('broken Twitch previews refresh from current metadata, keep original exports, verify, and resume with stable identities', async (t) => {
  const f = await fixture(t, 3),
    before = await fs.readFile(f.file),
    message = f.source.messages[0];
  const oldURL =
    'https://images-ext-1.discordapp.net/external/old/https/static-cdn.jtvnw.net/old.png';
  const page = 'https://www.twitch.tv/some_user',
    currentURL =
      'https://static-cdn.jtvnw.net/jtv_user_pictures/current-avatar-profile_image-300x300.png';
  message.content = page;
  message.embeds = [{ title: 'Some user - Twitch', url: page, thumbnail: { url: oldURL } }];
  let imageBytes = png;
  const fetcher = async (url) => {
    if (String(url) === oldURL) return new Response('', { status: 404 });
    if (String(url) === page)
      return new Response(`<meta property="og:image" content="${currentURL}">`, {
        headers: { 'content-type': 'text/html' },
      });
    if (String(url) === currentURL)
      return new Response(imageBytes, { headers: { 'content-type': 'image/png' } });
    throw new Error('Unexpected host');
  };
  const plan = await prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetcher, {
    repairPreviews: true,
  });
  const asset = plan.messages[0].assets[0];
  assert.equal(asset.sourceURL, oldURL);
  assert.equal(asset.refreshedPreview.url, currentURL);
  assert.equal(asset.refreshedPreview.page, page);
  assert.deepEqual(await fs.readFile(asset.cache), png);
  assert.match(plan.warnings.join(' '), /current profile image/);
  assert.equal(message.embeds[0].thumbnail.url, oldURL);
  assert.deepEqual(await fs.readFile(f.file), before);
  const again = await prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetcher, {
    repairPreviews: true,
  });
  assert.equal(again.id, plan.id);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5'),
    file = path.join(f.data, 'refresh.json');
  const journal = await importPlan(plan, f.source, target, assets, file);
  assert.equal(journal.verification.ok, true);
  await importPlan(plan, f.source, target, assets, file);
  assert.equal(target.sent, 4);
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetcher),
    /HTTP 404/,
  );
  imageBytes = Buffer.concat([png, Buffer.from([42])]);
  const changed = await prepare(
    f.source,
    chooseSample(f.source, 'all'),
    f.data,
    () => {},
    fetcher,
    { repairPreviews: true },
  );
  assert.notEqual(changed.id, plan.id);
});

test('preview repair can skip gone pictures but never skips attachments, avatars, or transient failures', async (t) => {
  const f = await fixture(t, 1),
    message = f.source.messages[0],
    url = 'https://media.discordapp.net/attachments/1/2/missing.png';
  message.content = 'https://example.com/video';
  message.embeds = [{ title: 'Original title', url: message.content, thumbnail: { url } }];
  const gone = async () => new Response('', { status: 410 });
  const plan = await prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, gone, {
    repairPreviews: true,
  });
  assert.equal(plan.messages.length, 1);
  assert.equal(plan.messages[0].assets.length, 0);
  assert.equal(plan.messages[0].unavailableImages.length, 1);
  const parts = messageParts(plan.messages[0], f.source, {}, {}, null, 9);
  assert.match(parts[0].payload.content, /Pictures unavailable: missing.png/);
  assert.ok(parts[0].payload.content.includes(message.content));
  assert.equal(parts[0].payload.embeds[0].title, 'Original title');
  assert.equal(parts[0].payload.embeds[0].image, undefined);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  assert.equal(
    (await importPlan(plan, f.source, target, assets, path.join(f.data, 'skip.json'))).verification
      .ok,
    true,
  );
  await assert.rejects(
    prepare(
      f.source,
      chooseSample(f.source, 'all'),
      f.data,
      () => {},
      async () => new Response('', { status: 500 }),
      { repairPreviews: true },
    ),
    /HTTP 500/,
  );
  message.attachments = [{ url, fileName: 'missing.png' }];
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, gone, {
      repairPreviews: true,
    }),
    /attachment missing.png/,
  );
  message.attachments = [];
  message.author.avatarUrl = url;
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, gone, {
      repairPreviews: true,
    }),
    /HTTP 410/,
  );
});

test('unsupported preview images (415) keep the message, link and card while attachments and strict mode still fail', async (t) => {
  const f = await fixture(t, 1),
    message = f.source.messages[0];
  const url =
    'https://images-ext-1.discordapp.net/external/old/https/link.clashofclans.com/clashofclans_og.jpg';
  message.content =
    'Raw Dawgs\nhttps://link.clashofclans.com/en?action=OpenClanProfile&tag=2YUURYU0P';
  message.embeds = [
    { title: 'Clash of Clans', url: message.content.split('\n')[1], thumbnail: { url } },
  ];
  const unsupported = async () => new Response('', { status: 415 });
  const plan = await prepare(
    f.source,
    chooseSample(f.source, 'all'),
    f.data,
    () => {},
    unsupported,
    { repairPreviews: true },
  );
  assert.equal(plan.messages.length, 1);
  assert.equal(plan.messages[0].unavailableImages.length, 1);
  assert.match(plan.warnings.join(' '), /HTTP 415/);
  const parts = messageParts(plan.messages[0], f.source, {}, {}, null, 9);
  assert.ok(parts[0].payload.content.includes('Raw Dawgs'));
  assert.ok(parts[0].payload.content.includes(message.embeds[0].url));
  assert.match(parts[0].payload.content, /Pictures unavailable: clashofclans_og.jpg/);
  assert.equal(parts[0].payload.embeds[0].title, 'Clash of Clans');
  assert.equal(parts[0].payload.embeds[0].image, undefined);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  assert.equal(
    (await importPlan(plan, f.source, target, assets, path.join(f.data, 'unsupported.json')))
      .verification.ok,
    true,
  );
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, unsupported),
    /HTTP 415/,
  );
  message.attachments = [{ url, fileName: 'attachment.jpg' }];
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, unsupported, {
      repairPreviews: true,
    }),
    /attachment attachment.jpg.*HTTP 415/,
  );
  message.attachments = [];
  message.author.avatarUrl = url;
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, unsupported, {
      repairPreviews: true,
    }),
    /HTTP 415/,
  );
});

test('full-channel mode imports every message beyond 50 and resumes without duplicates', async (t) => {
  const f = await fixture(t, 70);
  const selection = chooseSample(f.source, 'all');
  assert.equal(selection.scope, 'full');
  assert.equal(selection.start, 1);
  assert.equal(selection.messages.length, 70);
  assert.equal(chooseSample(f.source, '1').messages.length, 50);
  const plan = await prepare(f.source, selection, f.data);
  assert.equal(plan.importScope, 'full');
  assert.equal(plan.messages.length, 70);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journalFile = await journalFileFor(plan, f.data, '100');
  const journal = await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(journal.verification.ok, true);
  assert.equal(journal.verification.sourceMessages, 70);
  assert.equal(journal.verification.messages, 70);
  assert.equal(target.sent, 71);
  assert.ok(journal.copied[f.source.messages[69].id]?.length);
  assert.match(target.posts.get(journal.copied[f.source.messages[69].id][0]).content, /Message 69/);
  assert.match(target.posts.get(journal.posts.header.id).content, /Importing: \*\*70 messages\*\*/);
  await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(target.sent, 71);
});

test('full preparation checks media past message 50 and refuses a partial selection marked as full', async (t) => {
  const f = await fixture(t, 70);
  f.source.messages[69].attachments = [
    { url: 'archive_Files/missing.png', fileName: 'missing.png' },
  ];
  await prepare(f.source, chooseSample(f.source, '1'), f.data);
  await assert.rejects(
    prepare(f.source, chooseSample(f.source, 'all'), f.data),
    /Missing downloaded asset/,
  );
  await assert.rejects(
    prepare(f.source, { ...chooseSample(f.source, '1'), scope: 'full' }, f.data),
    /every message/,
  );
  const small = await fixture(t, 2);
  const sample = await prepare(small.source, chooseSample(small.source, '1'), small.data);
  const full = await prepare(small.source, chooseSample(small.source, 'all'), small.data);
  assert.equal(sample.messages.length, full.messages.length);
  assert.notEqual(sample.id, full.id);
});

test('preflight copies original bytes and avatars without changing the export', async (t) => {
  const f = await fixture(t);
  const before = await fs.readFile(f.file);
  const plan = await prepare(f.source, chooseSample(f.source, '1'), f.data);
  assert.equal(plan.messages.length, 50);
  assert.equal(Object.keys(plan.avatars).length, 1);
  assert.equal(plan.messages[20].assets[0].name, 'SPOILER_picture.png');
  assert.deepEqual(await fs.readFile(plan.messages[20].assets[0].cache), png);
  assert.deepEqual(await fs.readFile(f.file), before);
});

test('missing and oversized assets fail preflight instead of disappearing', async (t) => {
  const f = await fixture(t, 1);
  f.source.messages[0].attachments.push({ url: 'archive_Files/no.png', fileName: 'no.png' });
  await assert.rejects(
    prepare(f.source, chooseSample(f.source), f.data),
    /Missing downloaded asset/,
  );
  await fs.writeFile(path.join(f.dir, 'archive_Files', 'large.bin'), 'x');
  const handle = await fs.open(path.join(f.dir, 'archive_Files', 'large.bin'), 'r+');
  await handle.truncate(MAX_FILE + 1);
  await handle.close();
  await assert.rejects(
    cacheAsset(
      f.source,
      { url: 'archive_Files/large.bin', name: 'large.bin' },
      path.join(f.data, 'media'),
    ),
    /50 MiB/,
  );
});

test('assets cannot escape the export directory and remote URLs cannot target local services', async (t) => {
  const f = await fixture(t, 1);
  const other = await tempDir(t, 'outside-');
  const outside = path.join(other, 'private.txt');
  await fs.writeFile(outside, 'private');
  await assert.rejects(
    cacheAsset(f.source, { url: outside, name: 'private.txt' }, f.data),
    /outside the export folder/,
  );
  for (const value of [
    'http://127.0.0.1:8080/a',
    'https://evil.example/a',
    'https://cdn.discordapp.com.evil.example/a',
    'https://cdn.discordapp.com:444/a',
  ])
    assert.throws(() => allowedMediaURL(value));
  assert.equal(
    allowedMediaURL('https://cdn.discordapp.com/attachments/1/2/a.png').hostname,
    'cdn.discordapp.com',
  );
});

test('splits long Unicode messages and attachments within Discord limits; disables all mentions', async (t) => {
  const f = await fixture(t, 1);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const message = {
    ...plan.messages[0],
    content: '😀'.repeat(4000),
    assets: Array.from({ length: 12 }, (_, i) => ({ name: `${i}.png`, size: 5_000_000 })),
  };
  const parts = messageParts(message, f.source, {}, {}, null);
  assert.ok(parts.length > 1);
  for (const part of parts) {
    assert.ok(part.payload.content.length <= 2000);
    assert.ok(part.files.length <= 10);
    assert.ok(part.files.reduce((n, a) => n + a.size, 0) <= 24_000_000);
    assert.deepEqual(part.payload.allowed_mentions.parse, []);
    assert.ok(!/[\uD800-\uDBFF]$/.test(part.payload.content));
  }
});

test('quotes replies, replaces mentions/emoji, and links to the copied parent', async (t) => {
  const f = await fixture(t);
  const m = f.source.messages[21];
  const text = bodyText(
    m,
    f.source,
    { [m.reference.messageId]: ['999'] },
    { guild_id: '3', channel_id: '4' },
  );
  assert.match(text, /https:\/\/discord.com\/channels\/3\/4\/999/);
  assert.match(text, /@Guild member/);
  assert.match(text, /:raid:/);
  assert.doesNotMatch(text, /<@123>/);
  assert.notEqual(safeName('Discord Clyde'), 'Discord Clyde');
});

test('webhook validation rejects credential exfiltration destinations and query strings', () => {
  assert.equal(parseWebhook('https://discord.com/api/webhooks/123/secret').id, '123');
  for (const value of [
    'http://discord.com/api/webhooks/123/secret',
    'https://evil.example/api/webhooks/123/secret',
    'https://discord.com/api/webhooks/123/secret?x=1',
    'https://discord.com/api/webhooks/123/secret#x',
    'https://discord.com/api/webhooks/123/secret/messages/1',
  ])
    assert.throws(() => parseWebhook(value));
});

test('Discord transport honors rate limits and uploads multipart bytes', async (t) => {
  const f = await fixture(t, 1);
  let calls = 0,
    captured,
    sleeps = [];
  const client = new Discord('https://discord.com/api/webhooks/123/secret', {
    sleep: async (ms) => sleeps.push(ms),
    fetcher: async (url, init) => {
      calls++;
      captured = init;
      assert.equal(String(url), 'https://discord.com/api/v10/webhooks/123/secret?wait=true');
      if (calls === 1) return new Response(JSON.stringify({ retry_after: 0.01 }), { status: 429 });
      return new Response(JSON.stringify({ id: '5', channel_id: '6' }), {
        status: 200,
        headers: { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '0.1' },
      });
    },
  });
  await client.send({ content: 'test', allowed_mentions: { parse: [] } }, [
    { cache: path.join(f.dir, 'archive_Files', 'picture.png'), name: 'picture.png' },
  ]);
  assert.equal(calls, 2);
  assert.ok(sleeps[1] > 0);
  assert.ok(captured.body instanceof FormData);
  assert.deepEqual(Buffer.from(await captured.body.get('files[0]').arrayBuffer()), png);
  assert.deepEqual(JSON.parse(captured.body.get('payload_json')).allowed_mentions.parse, []);
});

test('uncertain POSTs are not automatically resent, and errors hide webhook tokens', async () => {
  for (const mode of ['network', 'server', 'empty']) {
    let calls = 0;
    const client = new Discord('https://discord.com/api/webhooks/123/VERY_SECRET_TOKEN', {
      sleep: async () => {},
      fetcher: async () => {
        calls++;
        if (mode === 'network') throw new Error('VERY_SECRET_TOKEN');
        return new Response(mode === 'empty' ? '{}' : '{"message":"error"}', {
          status: mode === 'server' ? 500 : 200,
        });
      },
    });
    await assert.rejects(client.send({ content: 'x' }), (error) => {
      assert.equal(error.uncertain, true);
      assert.ok(!error.message.includes('VERY_SECRET_TOKEN'));
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('end-to-end mocked import verifies files, preserves avatar URLs, and resumes without duplicates', async (t) => {
  const f = await fixture(t);
  const plan = await prepare(f.source, chooseSample(f.source, '1'), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journalFile = path.join(f.data, 'journal.json');
  const result = await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(result.verification.ok, true);
  assert.equal(result.verification.sourceMessages, 50);
  assert.equal(target.sent, 51);
  assert.equal(assets.sent, 1);
  assert.match(
    target.posts.get(result.posts.header.id).content,
    /^# `#.*` from .* → <#4>\nFrom \*\*2021-01-01 to 2021-01-01\*\*\nImporting: \*\*50 messages\*\*$/,
  );
  const firstMessage = target.posts.get(result.copied[plan.messages[0].id][0]);
  assert.match(firstMessage.content, /^-# Originally posted 2021-01-01\n/);
  assert.doesNotMatch(firstMessage.content.split('\n')[0], /UTC|ref |Guild member/);
  assert.ok(!Object.values(result.avatars)[0].includes('?'));
  await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(target.sent, 51);
  assert.equal(assets.sent, 1);
  const onDisk = await fs.readFile(journalFile, 'utf8');
  assert.ok(!onDisk.includes('/api/webhooks/'));
});

test('interrupted checkpoint blocks resends until matched to an existing message', async (t) => {
  const f = await fixture(t, 2);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const originalSend = target.send.bind(target);
  target.send = async (payload, files) => {
    await originalSend(payload, files);
    const e = new Error('Uncertain');
    e.uncertain = true;
    throw e;
  };
  const journalFile = path.join(f.data, 'journal.json');
  await assert.rejects(importPlan(plan, f.source, target, assets, journalFile), /Uncertain/);
  target.send = originalSend;
  await assert.rejects(importPlan(plan, f.source, target, assets, journalFile), /unknown outcome/);
  assert.equal(target.sent, 1);
  const journal = await readJSON(journalFile);
  const key = Object.keys(journal.posts).find((k) => journal.posts[k].status === 'pending');
  await assert.rejects(reconcile(journalFile, key, 'found', '999', target), /deleted/);
  await reconcile(journalFile, key, 'found', [...target.posts.keys()][0], target);
  const result = await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(result.verification.ok, true);
  assert.equal(target.sent, 3);
});

test('definite rejection allows a later retry and never records it as delivered', async (t) => {
  const f = await fixture(t, 1);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  target.send = async () => {
    throw new Error('HTTP 400');
  };
  const journalFile = path.join(f.data, 'journal.json');
  await assert.rejects(importPlan(plan, f.source, target, assets, journalFile), /HTTP 400/);
  assert.ok(
    Object.keys((await readJSON(journalFile)).posts).every((k) => !k.startsWith('message:')),
  );
});

test('verification detects changed text and missing attachments without reporting success', async (t) => {
  const f = await fixture(t, 22);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journalFile = path.join(f.data, 'journal.json');
  await importPlan(plan, f.source, target, assets, journalFile);
  const first = target.posts.values().next().value;
  first.content = 'changed';
  const picture = [...target.posts.values()].find((p) => p.attachments.length);
  picture.attachments = [];
  await assert.rejects(
    importPlan(plan, f.source, target, assets, journalFile),
    /verification found 2 issue/,
  );
  const journal = await readJSON(journalFile);
  assert.equal(journal.verification.ok, false);
});

test('test refuses the source server and separate-server avatar storage', async (t) => {
  const f = await fixture(t, 1);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  target.info.guild_id = '1';
  await assert.rejects(
    importPlan(plan, f.source, target, assets, path.join(f.data, 'journal.json')),
    /other server/,
  );
  target.info.guild_id = '3';
  assets.info.guild_id = '9';
  await assert.rejects(
    importPlan(plan, f.source, target, assets, path.join(f.data, 'journal.json')),
    /separate channel/,
  );
});

test('changed backup bytes stop the import before any Discord posts', async (t) => {
  const f = await fixture(t, 1);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const avatar = Object.values(plan.avatars)[0];
  await fs.writeFile(avatar.cache, Buffer.alloc(avatar.size, 1));
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  await assert.rejects(
    importPlan(plan, f.source, target, assets, path.join(f.data, 'journal.json')),
    /backup file changed/,
  );
  assert.equal(target.sent + assets.sent, 0);
});

test('recovers direct avatar links from DCE filenames, animated hashes, default avatars, and the Discord image proxy', () => {
  const id = '100000000000000001',
    avatarHash = '0123456789abcdef0123456789abcdef';
  assert.equal(
    directAvatarURL({ id, avatarUrl: `archive_Files\\${avatarHash}-0123456789abcdef.png` }),
    `https://cdn.discordapp.com/avatars/${id}/${avatarHash}.png?size=256`,
  );
  assert.equal(
    directAvatarURL({ id, avatarUrl: `archive_Files\\a_${avatarHash}-0123456789abcdef.gif` }),
    `https://cdn.discordapp.com/avatars/${id}/a_${avatarHash}.gif?size=256`,
  );
  assert.equal(
    directAvatarURL({ id, avatarUrl: 'archive_Files\\1-0123456789abcdef.png' }),
    'https://cdn.discordapp.com/embed/avatars/1.png',
  );
  assert.equal(
    directAvatarURL({
      id,
      avatarUrl: `https://images-ext-1.discordapp.net/external/proxy/%3Fsize%3D1024/https/cdn.discordapp.com/avatars/${id}/${avatarHash}.png?format=webp&quality=lossless`,
    }),
    `https://cdn.discordapp.com/avatars/${id}/${avatarHash}.png?size=256`,
  );
  assert.equal(
    directAvatarURL({
      id,
      avatarUrl: `https://cdn.discordapp.com/guilds/1/users/${id}/avatars/${avatarHash}.png`,
    }),
    `https://cdn.discordapp.com/guilds/1/users/${id}/avatars/${avatarHash}.png?size=256`,
  );
  for (const url of [
    'archive/avatar.png',
    'https://evil.example/avatar.png',
    'https://cdn.discordapp.com/attachments/1/2/avatar.png',
  ])
    assert.equal(directAvatarURL({ id, avatarUrl: url }), null);
});

async function directFixture(
  t,
  count = 2,
  fetcher = async () =>
    new Response(null, { status: 200, headers: { 'Content-Type': 'image/png' } }),
) {
  const f = await fixture(t, count);
  const leaf = '0123456789abcdef0123456789abcdef-0123456789abcdef.png';
  await fs.writeFile(path.join(f.dir, 'archive_Files', leaf), png);
  for (const m of f.input.messages) m.author.avatarUrl = `archive_Files\\${leaf}`;
  await fs.writeFile(f.file, JSON.stringify(f.input));
  f.source = await loadExport(f.file);
  f.plan = await prepare(f.source, chooseSample(f.source), f.data, () => {}, fetcher, {
    avatarMode: 'direct',
  });
  return f;
}

test('direct-avatar mode verifies links, keeps local backups, and imports without an assets webhook', async (t) => {
  let requests = 0;
  const f = await directFixture(t, 2, async (url, options) => {
    requests++;
    assert.equal(options.method, 'HEAD');
    assert.equal(new URL(url).hostname, 'cdn.discordapp.com');
    return new Response(null, { status: 200, headers: { 'Content-Type': 'image/png' } });
  });
  assert.equal(requests, 1);
  assert.deepEqual(await fs.readFile(Object.values(f.plan.avatars)[0].cache), png);
  const target = new FakeWebhook('100', '4'),
    payloads = [];
  const send = target.send.bind(target);
  target.send = async (payload, files) => {
    payloads.push(payload);
    return send(payload, files);
  };
  const journal = await importPlan(
    f.plan,
    f.source,
    target,
    null,
    path.join(f.data, 'journal.json'),
  );
  assert.equal(journal.verification.ok, true);
  assert.equal(journal.verification.avatars, 0);
  assert.equal(journal.verification.avatarLinks, 1);
  assert.equal(journal.assetDestination, null);
  assert.equal(target.sent, 3);
  assert.ok(
    payloads.slice(1).every((p) => p.avatar_url === Object.values(f.plan.directAvatars)[0]),
  );
});

test('unavailable or non-image direct avatar links fail preparation before posting', async (t) => {
  await assert.rejects(
    directFixture(t, 1, async () => new Response(null, { status: 404 })),
    /unavailable.*404/,
  );
  await assert.rejects(
    directFixture(
      t,
      1,
      async () => new Response(null, { status: 200, headers: { 'Content-Type': 'text/html' } }),
    ),
    /unavailable/,
  );
});

test('avatar options can be tested in the same channel with independent resumable checkpoints', async (t) => {
  const f = await directFixture(t);
  const backup = await prepare(f.source, chooseSample(f.source), f.data);
  assert.notEqual(f.plan.id, backup.id);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journals = path.join(f.data, 'journals');
  await importPlan(backup, f.source, target, assets, path.join(journals, `${backup.id}-100.json`));
  const directFile = await journalFileFor(f.plan, f.data, target.webhook.id);
  await importPlan(f.plan, f.source, target, null, directFile);
  assert.equal(target.sent, 6);
  await importPlan(
    f.plan,
    f.source,
    target,
    null,
    await journalFileFor(f.plan, f.data, target.webhook.id),
  );
  assert.equal(target.sent, 6);
});

test('read-only diagnostic distinguishes API size metadata from downloaded attachment bytes', async (t) => {
  const f = await fixture(t, 22);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journalFile = await journalFileFor(plan, f.data, target.webhook.id);
  const journal = await importPlan(plan, f.source, target, assets, journalFile);
  const sourceId = f.source.messages[20].id;
  const copied = target.posts.get(journal.copied[sourceId][0]);
  copied.attachments[0].size += 1;
  journal.verification = {
    ok: false,
    errors: [`message:${sourceId}:0: attachment count or size differs`],
  };
  await atomicJSON(journalFile, journal);
  const previousSent = target.sent;
  target.send = async () => {
    throw new Error('The diagnostic must not post.');
  };
  const report = await diagnosePreviousImport(
    target,
    f.data,
    () => {},
    async () => new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }),
  );
  assert.equal(report.files.length, 1);
  assert.equal(report.files[0].exactBytes, true);
  assert.equal(report.files[0].actualMetadataBytes, png.length + 1);
  assert.equal(report.files[0].actualDownloadBytes, png.length);
  assert.equal(target.sent, previousSent);
  copied.attachments[0].filename = 'Discord-renamed-picture.png';
  const renamed = await diagnosePreviousImport(
    target,
    f.data,
    () => {},
    async () => new Response(png, { headers: { 'Content-Type': 'image/png' } }),
  );
  assert.equal(renamed.files.length, 1);
  assert.equal(renamed.files[0].exactBytes, true);
  assert.equal(renamed.files[0].actualName, 'Discord-renamed-picture.png');
  assert.match(renamed.errors.join(' '), /filename differs/);
  assert.equal(target.sent, previousSent);
});

test('a .json filename containing HTML explains the exporter format setting', async (t) => {
  const f = await fixture(t, 1);
  await fs.writeFile(f.file, '<!doctype html><html>Transcript</html>');
  await assert.rejects(loadExport(f.file), /format dropdown to JSON/);
});

test('production verification catches equal-size attachment corruption without resending posts', async (t) => {
  const f = await fixture(t, 22);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journalFile = path.join(f.data, 'journal.json');
  const journal = await importPlan(plan, f.source, target, assets, journalFile);
  const post = target.posts.get(journal.copied[f.source.messages[20].id][0]);
  const url = post.attachments[0].url;
  const corrupted = Buffer.from(target.fileBytes.get(url));
  corrupted[0] ^= 1;
  target.fileBytes.set(url, corrupted);
  await assert.rejects(
    importPlan(plan, f.source, target, assets, journalFile),
    /verification found 1 issue/,
  );
  const report = (await readJSON(journalFile)).verification;
  assert.match(report.errors[0], /attachment content differs/);
  assert.equal(target.sent, 23);
});

test('legacy imports retain their layout and their checkpoint cannot be overwritten by a new layout', async (t) => {
  const f = await fixture(t, 2);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const oldPlan = { ...plan };
  delete oldPlan.presentationVersion;
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journalFile = path.join(f.data, 'journal.json');
  const legacy = await importPlan(oldPlan, f.source, target, assets, journalFile);
  assert.equal(target.sent, 2);
  assert.equal(legacy.verification.ok, true);
  assert.match([...target.posts.values()][0].content, / UTC · Guild member · ref /);
  await assert.rejects(
    importPlan(plan, f.source, target, assets, journalFile),
    /earlier message layout/,
  );
  assert.equal(target.sent, 2);
  await importPlan(oldPlan, f.source, target, assets, journalFile);
  assert.equal(target.sent, 2);
});

test('a new layout reuses the same channel and webhook without overwriting old checkpoints or resending on retry', async (t) => {
  const f = await fixture(t, 2);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const oldPlan = { ...plan, presentationVersion: 3 };
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const oldFile = path.join(f.data, 'journals', `${plan.id}-100.json`);
  await importPlan(oldPlan, f.source, target, assets, oldFile);
  const oldCheckpoint = await fs.readFile(oldFile);
  const newFile = await journalFileFor(plan, f.data, target.webhook.id);
  assert.notEqual(newFile, oldFile);
  assert.ok(JOURNAL_NAME.test(path.basename(newFile)));
  const result = await importPlan(plan, f.source, target, assets, newFile);
  assert.equal(result.verification.ok, true);
  assert.equal(target.sent, 6);
  assert.deepEqual(await fs.readFile(oldFile), oldCheckpoint);
  assert.equal(await journalFileFor(plan, f.data, target.webhook.id), newFile);
  await importPlan(plan, f.source, target, assets, newFile);
  assert.equal(target.sent, 6);
  assert.equal(await journalFileFor(oldPlan, f.data, target.webhook.id), oldFile);
  const oldPosts = [...target.posts.values()].slice(0, 3).map((post) => post.content);
  assert.match(oldPosts[1], /^-# Originally /);
  assert.match([...target.posts.values()][4].content, /^-# Originally posted /);
});

test('an existing checkpoint without a layout suffix still resumes its current layout', async (t) => {
  const f = await fixture(t, 2);
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const originalFile = path.join(f.data, 'journals', `${plan.id}-100.json`);
  await importPlan(plan, f.source, target, assets, originalFile);
  const resolvedFile = await journalFileFor(plan, f.data, target.webhook.id);
  assert.equal(resolvedFile, originalFile);
  await importPlan(plan, f.source, target, assets, resolvedFile);
  assert.equal(target.sent, 3);
});

test('the archive heading uses its own checked avatar, invite, date range, and resumable profile identity', async (t) => {
  const f = await fixture(t, 2);
  f.source.messages[1].timestamp = '2021-02-02T12:34:00Z';
  const archiver = {
    displayName: 'Channel Archiver',
    inviteURL: 'https://discord.gg/example-source',
    avatarURL:
      'https://cdn.discordapp.com/avatars/100000000000000002/abcdef0123456789abcdef0123456789.png?size=256',
  };
  const fetcher = async (url, options) =>
    new Response(options?.method === 'HEAD' ? null : png, {
      headers: { 'Content-Type': 'image/png' },
    });
  const plan = await prepare(f.source, chooseSample(f.source), f.data, () => {}, fetcher, {
    archiver,
  });
  assert.deepEqual(await fs.readFile(plan.headerAvatar.cache), png);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5'),
    payloads = [];
  const send = target.send.bind(target);
  target.send = async (payload, files) => {
    payloads.push(payload);
    return send(payload, files);
  };
  const journalFile = await journalFileFor(plan, f.data, target.webhook.id);
  const journal = await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(journal.verification.ok, true);
  assert.equal(payloads[0].username, 'Channel Archiver');
  assert.equal(payloads[0].avatar_url, archiver.avatarURL);
  assert.equal(
    payloads[0].content,
    '# `#raid-chat` from [Old guild](https://discord.gg/example-source) → <#4>\nFrom **2021-01-01 to 2021-02-02**\nImporting: **2 messages**',
  );
  assert.equal(payloads[1].username, 'Guild member');
  await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(target.sent, 3);
  const changed = await prepare(f.source, chooseSample(f.source), f.data, () => {}, fetcher, {
    archiver: { ...archiver, inviteURL: 'https://discord.gg/new-invite' },
  });
  assert.notEqual(plan.id, changed.id);
  assert.equal(
    (await readJSON(path.join(f.data, 'plans', `${plan.id}.json`))).archiver.inviteURL,
    archiver.inviteURL,
  );
  await fs.writeFile(plan.headerAvatar.cache, Buffer.alloc(png.length, 1));
  await assert.rejects(
    importPlan(plan, f.source, target, assets, journalFile),
    /backup file changed/,
  );
  assert.equal(target.sent, 3);
});

test('end-of-transfer bookend uses the archiver style, appears last once, and is verified', async (t) => {
  const f = await fixture(t, 2);
  f.source.messages[1].timestamp = '2021-02-02T12:34:00Z';
  const archiver = {
    displayName: 'Channel Archiver',
    inviteURL: 'https://discord.gg/example-source',
    avatarURL: 'https://cdn.discordapp.com/embed/avatars/1.png',
  };
  const fetcher = async (url, options) =>
    new Response(options?.method === 'HEAD' ? null : png, {
      headers: { 'Content-Type': 'image/png' },
    });
  const plan = await prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetcher, {
    archiver,
    includeTransferFooter: true,
  });
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5'),
    payloads = [];
  const send = target.send.bind(target);
  target.send = async (payload, files) => {
    payloads.push(payload);
    return send(payload, files);
  };
  const file = await journalFileFor(plan, f.data, target.webhook.id);
  const journal = await importPlan(plan, f.source, target, assets, file);
  const ending = payloads.at(-1);
  assert.equal(ending.content, '# End Transfer\n`#raid-chat` · **2 messages**');
  assert.doesNotMatch(ending.content, /https?:|discord|2021-|From |→|<#/);
  assert.equal(ending.username, payloads[0].username);
  assert.equal(ending.avatar_url, payloads[0].avatar_url);
  assert.deepEqual(ending.allowed_mentions, { parse: [] });
  assert.equal(journal.posts.footer.kind, 'footer');
  assert.equal(journal.transferFooterVersion, 2);
  assert.equal(journal.verification.ok, true);
  assert.equal(journal.verification.messages, 2);
  assert.equal(target.sent, 4);
  await importPlan(plan, f.source, target, assets, file);
  assert.equal(target.sent, 4);
  target.posts.get(journal.posts.footer.id).content += ' changed';
  assert.match(
    (await verifyJournal(plan, f.source, journal, target, assets)).errors.join(' '),
    /footer: end-of-transfer message differs/,
  );
  target.posts.delete(journal.posts.footer.id);
  assert.match(
    (await verifyJournal(plan, f.source, journal, target, assets)).errors.join(' '),
    /footer: message deleted/,
  );
});

test('adding the footer to an existing import reuses all its copied posts and its original journal', async (t) => {
  const f = await fixture(t, 2),
    selection = chooseSample(f.source, 'all');
  const old = await prepare(f.source, selection, f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5'),
    file = await journalFileFor(old, f.data, target.webhook.id);
  const previous = await importPlan(old, f.source, target, assets, file);
  const plan = await prepare(f.source, selection, f.data, () => {}, fetch, {
    includeTransferFooter: true,
  });
  assert.equal(plan.id, old.id);
  assert.equal(await journalFileFor(plan, f.data, target.webhook.id), file);
  assert.equal((await verifyJournal(plan, f.source, previous, target, assets)).ok, true);
  const updated = await importPlan(plan, f.source, target, assets, file);
  assert.equal(target.sent, 4);
  assert.deepEqual(updated.copied, previous.copied);
  assert.equal(updated.posts.header.id, previous.posts.header.id);
  assert.equal(updated.verification.ok, true);
  await importPlan(plan, f.source, target, assets, file);
  assert.equal(target.sent, 4);
});

test('earlier verbose end markers retain their original verification and are never duplicated by the compact style', async (t) => {
  const f = await fixture(t, 2),
    selection = chooseSample(f.source, 'all');
  const old = await prepare(f.source, selection, f.data, () => {}, fetch, {
    includeTransferFooter: true,
  });
  old.transferFooterVersion = 1;
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5'),
    file = path.join(f.data, 'legacy-footer.json');
  const previous = await importPlan(old, f.source, target, assets, file);
  assert.match(target.posts.get(previous.posts.footer.id).content, /^# End of transfer/);
  const compact = await prepare(f.source, selection, f.data, () => {}, fetch, {
    includeTransferFooter: true,
  });
  assert.equal(compact.id, old.id);
  assert.equal(compact.transferFooterVersion, 2);
  const resumed = await importPlan(compact, f.source, target, assets, file);
  assert.equal(resumed.verification.ok, true);
  assert.equal(resumed.transferFooterVersion, 1);
  assert.equal(resumed.posts.footer.id, previous.posts.footer.id);
  assert.equal(target.sent, 4);
});

test('stopping before the end marker leaves it unsent and a resume adds it without repeating history', async (t) => {
  const f = await fixture(t, 2),
    plan = await prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetch, {
      includeTransferFooter: true,
    });
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5'),
    file = path.join(f.data, 'footer-stop.json');
  await assert.rejects(
    importPlan(
      plan,
      f.source,
      target,
      assets,
      file,
      () => {},
      () => target.sent >= 3,
    ),
    /Stopped between messages/,
  );
  const stopped = await readJSON(file);
  assert.equal(stopped.posts.footer, undefined);
  assert.equal(stopped.completedAt, undefined);
  const complete = await importPlan(plan, f.source, target, assets, file);
  assert.equal(complete.verification.ok, true);
  assert.equal(target.sent, 4);
});

test('an uncertain footer send requires reconciliation and cannot duplicate the end marker', async (t) => {
  const f = await fixture(t, 2),
    plan = await prepare(f.source, chooseSample(f.source, 'all'), f.data, () => {}, fetch, {
      includeTransferFooter: true,
    });
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5'),
    file = path.join(f.data, 'footer-pending.json');
  const send = target.send.bind(target);
  target.send = async (payload, files) => {
    const response = await send(payload, files);
    if (payload.content.startsWith('# End Transfer'))
      throw Object.assign(new Error('Uncertain footer'), { uncertain: true });
    return response;
  };
  await assert.rejects(importPlan(plan, f.source, target, assets, file), /Uncertain footer/);
  const pending = await readJSON(file);
  assert.equal(pending.posts.footer.status, 'pending');
  assert.equal(pending.posts.footer.kind, 'footer');
  await assert.rejects(importPlan(plan, f.source, target, assets, file), /unknown outcome/);
  assert.equal(target.sent, 4);
  target.send = send;
  const existing = [...target.posts.values()].find((p) => p.content.startsWith('# End Transfer'));
  await reconcile(file, 'footer', 'found', existing.id, target);
  const complete = await importPlan(plan, f.source, target, assets, file);
  assert.equal(complete.verification.ok, true);
  assert.equal(target.sent, 4);
});

test('reaction counts share the original-date caption and do not repeat in the message body', async (t) => {
  const f = await fixture(t, 2);
  f.source.messages[0].reactions = [
    { emoji: { name: '💯' }, count: 3 },
    { emoji: { name: 'raid', id: '456' }, count: 2 },
  ];
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const parts = messageParts(plan.messages[0], f.source, {}, {}, null);
  assert.match(
    parts[0].payload.content,
    /^-# Originally posted 2021-01-01 · Reactions: 💯 3 · :raid: 2\n/,
  );
  assert.equal(parts[0].payload.content.match(/Reactions:/g).length, 1);
  const previous = messageParts(plan.messages[0], f.source, {}, {}, null, 2)[0].payload.content;
  assert.match(previous, /^-# Originally 2021-01-01 00:00\n/);
  assert.match(previous, /\n\nReactions: 💯 3 · :raid: 2/);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journal = await importPlan(
    plan,
    f.source,
    target,
    assets,
    path.join(f.data, 'journal.json'),
  );
  assert.equal(journal.verification.ok, true);
});

test('consecutive authors combine with date ranges, media, reaction totals, and stable internal/external replies', async (t) => {
  const f = await fixture(t, 6);
  for (const [i, m] of f.source.messages.entries()) {
    m.author.id = String(i < 3 ? 123 : i < 5 ? 124 : 123);
    m.timestamp = new Date(Date.UTC(2021, 0, i + 1, 0, i)).toISOString();
  }
  const [first, second, third, fourth] = f.source.messages;
  first.attachments = [{ url: 'archive_Files/picture.png', fileName: 'first.png' }];
  third.attachments = [{ url: 'archive_Files/picture.png', fileName: 'second.png' }];
  first.reactions = [{ emoji: { name: '😂' }, count: 2 }];
  third.reactions = [{ emoji: { name: '😂' }, count: 3 }];
  second.reference = { messageId: first.id };
  fourth.reference = { messageId: third.id };
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const units = conversationUnits(plan);
  assert.deepEqual(
    units.map((m) => m.sourceIds.length),
    [3, 2, 1],
  );
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journalFile = path.join(f.data, 'journal.json');
  const journal = await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(journal.verification.ok, true);
  assert.equal(journal.verification.sourceMessages, 6);
  assert.equal(journal.verification.messages, 3);
  assert.equal(journal.verification.filesVerified, 3);
  assert.equal(target.sent, 4);
  assert.deepEqual(journal.copied[first.id], journal.copied[third.id]);
  const merged = target.posts.get(journal.copied[first.id][0]);
  assert.match(
    merged.content,
    /^-# Originally posted 2021-01-01 to 2021-01-03 · Reactions: 😂 5\n/,
  );
  const legacyCaption = messageParts(units[0], f.source, {}, {}, null, 4)[0].payload.content.split(
    '\n',
  )[0];
  assert.equal(
    legacyCaption,
    '-# Originally posted 2021-01-01 00:00 to 2021-01-03 00:02 · Reactions (total): 😂 5',
  );
  assert.ok(merged.content.indexOf('Message 0') < merged.content.indexOf('Message 1'));
  assert.ok(merged.content.indexOf('Message 1') < merged.content.indexOf('Message 2'));
  assert.doesNotMatch(merged.content, /discord.com\/channels/);
  assert.deepEqual(
    merged.attachments.map((a) => a.filename),
    ['first.png', 'second.png'],
  );
  assert.match(
    target.posts.get(journal.copied[fourth.id][0]).content,
    new RegExp(`discord.com/channels/3/4/${merged.id}`),
  );
  await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(target.sent, 4);
  journal.copied[second.id] = ['999'];
  await atomicJSON(journalFile, journal);
  // The verifier must reject a corrupt mapping rather than silently repairing it.
  const { verifyJournal } = await import('../core.mjs');
  const checked = await verifyJournal(plan, f.source, journal, target, assets);
  assert.equal(checked.ok, false);
  assert.match(checked.errors.join('\n'), /source message mapping differs/);
});

test('an uncertain combined post can be reconciled and resumed without losing source IDs or duplicating media', async (t) => {
  const f = await fixture(t, 4);
  for (const [i, m] of f.source.messages.entries()) m.author.id = i < 2 ? '123' : '124';
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const originalSend = target.send.bind(target);
  target.send = async (payload, files) => {
    const result = await originalSend(payload, files);
    if (target.sent === 2) {
      const error = new Error('Uncertain combined post');
      error.uncertain = true;
      throw error;
    }
    return result;
  };
  const journalFile = path.join(f.data, 'journal.json');
  await assert.rejects(
    importPlan(plan, f.source, target, assets, journalFile),
    /Uncertain combined post/,
  );
  const interrupted = await readJSON(journalFile);
  const key = Object.keys(interrupted.posts).find((k) => interrupted.posts[k].status === 'pending');
  await assert.rejects(importPlan(plan, f.source, target, assets, journalFile), /unknown outcome/);
  await reconcile(journalFile, key, 'found', [...target.posts.keys()][1], target);
  target.send = originalSend;
  const resumed = await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(resumed.verification.ok, true);
  assert.equal(target.sent, 3);
  assert.equal(Object.keys(resumed.copied).length, 4);
  assert.deepEqual(
    resumed.copied[f.source.messages[0].id],
    resumed.copied[f.source.messages[1].id],
  );
});

test('combined blocks split at identity changes and attachment limits while long text stays within Discord limits', async (t) => {
  const f = await fixture(t, 3);
  for (const m of f.source.messages) m.author.id = '123';
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const [first, second, third] = plan.messages;
  first.assets = Array.from({ length: 10 }, (_, i) => ({ name: `${i}.png`, size: 1 }));
  second.assets = [{ name: 'other.png', size: 1 }];
  third.webhookName = third.displayName = 'Changed nickname';
  assert.deepEqual(
    conversationUnits(plan).map((m) => m.sourceIds.length),
    [1, 1, 1],
  );
  first.assets = [{ name: 'duplicate.png', size: 1 }];
  second.assets = [{ name: 'duplicate.png', size: 1 }];
  assert.equal(conversationUnits(plan).length, 3);
  first.assets = [];
  second.assets = [];
  third.displayName = first.displayName;
  third.webhookName = first.webhookName;
  first.content = '😀'.repeat(3000);
  second.content = 'A'.repeat(3000);
  const unit = conversationUnits(plan)[0];
  const parts = messageParts(unit, f.source, {}, {}, null);
  assert.ok(parts.length > 1);
  assert.ok(
    parts.every(
      (p) => p.payload.content.length <= 2000 && !/[\uD800-\uDBFF]$/.test(p.payload.content),
    ),
  );
  first.assets = [{ name: 'big.png', size: 20_000_000 }];
  second.assets = [{ name: 'next.png', size: 5_000_000 }];
  assert.equal(conversationUnits(plan).length, 2);
});

test('combined chat removes extra blank lines and whitespace, verifies, and resumes without duplicates', async (t) => {
  const f = await fixture(t, 2);
  f.source.messages[1].author.id = f.source.messages[0].author.id;
  f.source.messages[0].content = '\r\n\r\nim gonna try this game  \r\n  \r\n';
  f.source.messages[1].content = '\n\nI hope I dont get fat\t \n\n';
  f.source.messages[0].reactions = [{ emoji: { name: '😂' }, count: 1 }];
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journalFile = await journalFileFor(plan, f.data, target.webhook.id);
  const journal = await importPlan(plan, f.source, target, assets, journalFile);
  const actual = target.posts.get(journal.copied[plan.messages[0].id][0]);
  assert.equal(
    actual.content,
    '-# Originally posted 2021-01-01 · Reactions: 😂 1\nim gonna try this game\nI hope I dont get fat',
  );
  assert.equal(journal.verification.ok, true);
  const old = messageParts(conversationUnits(plan)[0], f.source, {}, {}, null, 7)[0].payload
    .content;
  assert.ok(old.includes('\n\n'));
  await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(target.sent, 2);
});

test('compact spacing preserves fenced-code whitespace and necessary quote/list boundaries', () => {
  const input =
    '\n\nIntro  \n\n\nnext\n\n> quoted\n\n\nreply  \n\n- first\n\n- second\n\nnormal\n\n```python\n  x = 1  \n\n    y = 2\n```\n\nend\n\n';
  assert.equal(
    compactWhitespace(input),
    'Intro\nnext\n> quoted\n\nreply\n- first\n- second\n\nnormal\n```python\n  x = 1  \n\n    y = 2\n```\nend',
  );
});

test('reply quotes have no empty line before the reply while the earlier layout still renders unchanged', async (t) => {
  const f = await fixture(t, 2);
  f.source.messages[0].content = 'A special table for league of legends players';
  f.source.messages[1].content = 'yummy';
  f.source.messages[1].reference = { messageId: f.source.messages[0].id };
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  const journal = await importPlan(
    plan,
    f.source,
    target,
    assets,
    await journalFileFor(plan, f.data, '100'),
  );
  const actual = target.posts.get(journal.copied[plan.messages[1].id][0]);
  assert.match(
    actual.content,
    /\n> Reply to \[Guild member: A special table for league of legends players\]\(https:\/\/discord.com\/channels\/3\/4\/\d+\)\nyummy$/,
  );
  assert.ok(!actual.content.includes('\n\n'));
  assert.equal(journal.verification.ok, true);
  assert.ok(
    messageParts(plan.messages[1], f.source, {}, {}, null, 8)[0].payload.content.includes(
      '\n\nyummy',
    ),
  );
});

test('YouTube cards preserve title, author, color, and uploaded image without description spam or duplicate images', async (t) => {
  const f = await fixture(t, 3);
  for (const m of f.source.messages) m.author.id = '123';
  f.source.messages[0].content = "Yeah that's true its gonna be hype i love their opening stuff";
  f.source.messages[1].content = 'https://www.youtube.com/watch?v=example';
  f.source.messages[1].embeds = [
    {
      title: 'Opening Ceremony',
      url: f.source.messages[1].content,
      author: { name: 'League of Legends', url: 'https://www.youtube.com/@league' },
      description: 'A long preview description that should stay out of the chat.',
      color: '#FF0000',
      thumbnail: { url: 'archive_Files/picture.png' },
      video: { url: 'https://www.youtube.com/embed/example' },
    },
  ];
  f.source.messages[2].content = 'Another message after the card';
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  assert.deepEqual(
    conversationUnits(plan).map((m) => m.sourceIds.length),
    [2, 1],
  );
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5'),
    payloads = [];
  let lostResponse = true;
  const send = target.send.bind(target);
  target.send = async (payload, files) => {
    payloads.push(payload);
    const result = await send(payload, files);
    if (payload.embeds?.length && lostResponse) {
      lostResponse = false;
      const error = new Error('Uncertain card post');
      error.uncertain = true;
      throw error;
    }
    return result;
  };
  const journalFile = await journalFileFor(plan, f.data, '100');
  await assert.rejects(
    importPlan(plan, f.source, target, assets, journalFile),
    /Uncertain card post/,
  );
  const interrupted = await readJSON(journalFile),
    pendingKey = Object.keys(interrupted.posts).find(
      (k) => interrupted.posts[k].status === 'pending',
    );
  const existingCard = [...target.posts.values()].find((post) => post.embeds.length);
  existingCard.embeds[0].title = 'Wrong card';
  await assert.rejects(
    reconcile(journalFile, pendingKey, 'found', existingCard.id, target),
    /link card text/,
  );
  existingCard.embeds[0].title = 'Opening Ceremony';
  await reconcile(journalFile, pendingKey, 'found', existingCard.id, target);
  const journal = await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(journal.verification.ok, true);
  assert.equal(journal.verification.filesVerified, 2);
  const copied = target.posts.get(journal.copied[plan.messages[0].id][0]);
  assert.equal(copied.attachments.length, 0);
  assert.equal(copied.embeds.length, 1);
  assert.equal(copied.embeds[0].title, 'Opening Ceremony');
  assert.equal(copied.embeds[0].author.name, 'League of Legends');
  assert.equal(copied.embeds[0].color, 0xff0000);
  assert.equal(copied.embeds[0].description, undefined);
  assert.ok(copied.content.includes('\n<https://www.youtube.com/watch?v=example>'));
  assert.ok(!copied.content.includes('preview description'));
  assert.ok(!copied.content.includes('League of Legends'));
  assert.equal(payloads[1].flags & 4, 0);
  assert.equal(payloads[1].embeds[0].image.url, 'attachment://picture.png');
  assert.equal(payloads[1].allowed_mentions.parse.length, 0);
  await importPlan(plan, f.source, target, assets, journalFile);
  assert.equal(target.sent, 3);
  const offline = {
    getMessage: async (id) => {
      const actual = await target.getMessage(id);
      return exportMessage({
        ...actual,
        author: { name: actual.author.username },
        attachments: actual.attachments.map((a) => ({
          ...a,
          fileName: a.filename,
          fileSizeBytes: a.size,
        })),
        embeds: actual.embeds.map((e) => ({
          ...e,
          image: undefined,
          color: '#FF0000',
          images: [{ url: 'downloaded/picture-copy.png', canonicalUrl: e.image.url }],
        })),
      });
    },
    downloadAttachment: (attachment) => target.downloadAttachment(attachment),
  };
  assert.equal((await verifyJournal(plan, f.source, journal, offline, assets)).ok, true);
  copied.embeds[0].title = 'Changed title';
  assert.equal((await verifyJournal(plan, f.source, journal, target, assets)).ok, false);
  copied.embeds[0].title = 'Opening Ceremony';
  const bytes = Buffer.from(target.fileBytes.get(copied.embeds[0].image.url));
  bytes[0] ^= 1;
  target.fileBytes.set(copied.embeds[0].image.url, bytes);
  const corrupted = await verifyJournal(plan, f.source, journal, target, assets);
  assert.equal(corrupted.ok, false);
  assert.match(corrupted.errors.join('\n'), /attachment content differs/);
});

test('card packing respects Discord limits and bot descriptions/fields are kept inside cards', async (t) => {
  const f = await fixture(t, 1);
  const m = f.source.messages[0];
  m.author.isBot = true;
  m.content = '';
  m.embeds = Array.from({ length: 11 }, (_, i) => ({
    title: `Card ${i}`,
    description: 'D'.repeat(700),
    fields: [{ name: 'Status', value: 'Saved', isInline: true }],
    url: `https://example.com/${i}`,
  }));
  const plan = await prepare(f.source, chooseSample(f.source), f.data);
  const parts = messageParts(conversationUnits(plan)[0], f.source, {}, {}, null);
  assert.ok(parts.length > 1);
  assert.equal(parts.flatMap((p) => p.payload.embeds || []).length, 11);
  for (const part of parts) {
    assert.ok((part.payload.embeds || []).length <= 10);
    assert.ok((part.payload.embeds || []).reduce((n, e) => n + cardLength(e), 0) <= 6000);
    assert.ok(!part.payload.content.includes('DDDD'));
  }
  assert.equal(parts[0].payload.embeds[0].description.length, 700);
  assert.deepEqual(parts[0].payload.embeds[0].fields[0], {
    name: 'Status',
    value: 'Saved',
    inline: true,
  });
  const target = new FakeWebhook('100', '4'),
    assets = new FakeWebhook('200', '5');
  assert.equal(
    (await importPlan(plan, f.source, target, assets, await journalFileFor(plan, f.data, '100')))
      .verification.ok,
    true,
  );
});

test('automatic link previews are suppressed without changing code, masked links, or existing angle links', () => {
  const input =
    'https://example.com\n[title](https://example.com)\n<https://example.com>\n`https://example.com`\n```text\nhttps://example.com\n```';
  assert.equal(
    suppressAutomaticPreviews(input),
    '<https://example.com>\n[title](https://example.com)\n<https://example.com>\n`https://example.com`\n```text\nhttps://example.com\n```',
  );
});
