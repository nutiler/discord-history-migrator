import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { compareMediaBytes } from './media-integrity.mjs';
import { buildCards, packCards, verifyCards, filesFromMessage } from './link-cards.mjs';
import { filterAnnouncements } from './announcement-filter.mjs';
import { refreshTwitchPreview } from './preview-refresh.mjs';

export const VERSION = 1;
export const MAX_SAMPLE = 50;
export const MAX_FILE = 50 * 1024 * 1024; // Local per-file ceiling; destination HTTP rejections still stop the import.
const MAX_BATCH = 24_000_000;
export const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const asArray = (value) => (Array.isArray(value) ? value : []);
const nameOf = (user) => String(user?.nickname || user?.name || 'Unknown author');

async function atomicRename(from, to) {
  // Windows indexers/OneDrive can briefly hold the destination open. Retrying
  // the same atomic rename preserves checkpoint safety; never delete it first.
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error) {
      if (
        process.platform !== 'win32' ||
        !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) ||
        attempt >= 6
      )
        throw error;
      await delay(25 * 2 ** attempt);
    }
  }
}

export async function atomicJSON(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.open(tmp, 'wx');
  try {
    await handle.writeFile(JSON.stringify(value, null, 2));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await atomicRename(tmp, file);
}

export async function readJSON(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export async function loadExport(input) {
  const file = path.resolve(String(input).trim().replace(/^"|"$/g, ''));
  if (path.extname(file).toLowerCase() !== '.json')
    throw new Error(
      'Choose a DiscordChatExporter JSON export. Re-export HTML as JSON with Download assets ON.',
    );
  const stat = await fs.stat(file);
  if (stat.size > 512 * 1024 * 1024)
    throw new Error('This export is larger than 512 MiB. Split it into smaller date ranges.');
  const raw = await fs.readFile(file);
  let data;
  try {
    data = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    if (
      raw
        .toString('utf8', 0, 300)
        .replace(/^\uFEFF/, '')
        .trimStart()
        .startsWith('<')
    )
      throw new Error(
        'This file contains HTML despite its .json filename. In DiscordChatExporter, change the format dropdown to JSON and export again; changing the filename alone does not change the format.',
      );
    throw new Error('This file is not valid JSON. Wait for the export to finish, then try again.');
  }
  if (!Array.isArray(data.messages) || !data.channel?.id || !data.guild?.id)
    throw new Error('Expected a DiscordChatExporter JSON file with guild, channel, and messages.');
  const ids = new Set();
  const messages = data.messages
    .map((m, i) => {
      if (typeof m.id !== 'string' || !/^\d+$/.test(m.id) || ids.has(m.id))
        throw new Error(`Invalid or duplicate message ID at row ${i + 1}. IDs must be strings.`);
      if (!m.timestamp || !Number.isFinite(Date.parse(m.timestamp)))
        throw new Error(`Invalid date at message ${m.id}.`);
      if (!m.author?.id) throw new Error(`Missing author at message ${m.id}.`);
      ids.add(m.id);
      return {
        ...m,
        content: String(m.content || ''),
        attachments: asArray(m.attachments),
        embeds: asArray(m.embeds),
        stickers: asArray(m.stickers),
        reactions: asArray(m.reactions),
        mentions: asArray(m.mentions),
        inlineEmojis: asArray(m.inlineEmojis),
      };
    })
    .sort(
      (a, b) =>
        Date.parse(a.timestamp) - Date.parse(b.timestamp) || (BigInt(a.id) < BigInt(b.id) ? -1 : 1),
    );
  if (!messages.length) throw new Error('This export has no messages.');
  return {
    file,
    root: await fs.realpath(path.dirname(file)),
    fingerprint: hash(raw),
    guild: data.guild,
    channel: data.channel,
    messages,
    byId: new Map(messages.map((m) => [m.id, m])),
  };
}

export function chooseSample(source, start = 'auto') {
  if (start === 'all') return { start: 1, scope: 'full', messages: source.messages.slice() };
  const count = Math.min(MAX_SAMPLE, source.messages.length);
  let index = 0;
  if (start !== 'auto') {
    index = Number(start) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= source.messages.length)
      throw new Error('Start message must be a valid row number, starting at 1.');
  } else {
    // A contiguous window retains conversational context while exercising pictures and replies.
    let best = -1;
    for (let i = 0; i <= source.messages.length - count; i++) {
      const window = source.messages.slice(i, i + count);
      const score =
        window.reduce(
          (s, m) =>
            s +
            Math.min(3, m.attachments.length) * 4 +
            (m.reference?.messageId ? 2 : 0) +
            (m.reactions.length ? 1 : 0) -
            assetsOf(m).filter((a) => /^https?:/.test(a.url)).length * 1000,
          0,
        ) + new Set(window.map((m) => m.author.id)).size;
      if (score > best) {
        best = score;
        index = i;
      }
    }
  }
  return {
    start: index + 1,
    scope: 'sample',
    messages: source.messages.slice(index, index + count),
  };
}

export function readable(text, message) {
  const mentions = new Map(asArray(message.mentions).map((u) => [String(u.id), nameOf(u)]));
  const roles = new Map(asArray(message.author?.roles).map((r) => [String(r.id), r.name]));
  return String(text || '')
    .replace(/<@!?(\d+)>/g, (_, id) => `@${mentions.get(id) || `user-${id}`}`)
    .replace(/<@&(\d+)>/g, (_, id) => `@${roles.get(id) || `role-${id}`}`)
    .replace(/<#(\d+)>/g, (_, id) => `#channel-${id}`)
    .replace(/<a?:([\w]+):\d+>/g, ':$1:');
}

export function safeName(value) {
  let name = String(value)
    .replace(/[\r\n\u0000-\u001f]/g, ' ')
    .trim();
  // Discord rejects these substrings in webhook names. Preserve the original in searchable text.
  name = name.replace(/discord/gi, 'Dıscord').replace(/clyde/gi, 'Clydе');
  return [...(name || 'Unknown author')].slice(0, 80).join('');
}

function plainLine(value, max = 150) {
  return String(value || '')
    .replace(/[\r\n`<>*_~|\\]/g, ' ')
    .slice(0, max);
}
function emojiName(emoji) {
  return emoji?.id && emoji.id !== '0'
    ? `:${emoji.name || 'emoji'}:`
    : emoji?.name || emoji?.code || '?';
}

export function bodyText(
  message,
  source,
  copied = {},
  destination = {},
  { includeReactions = true, includeEmbeds = true } = {},
) {
  const lines = [];
  const parentId = message.reference?.messageId;
  if (parentId && message.excludedReplyParent) lines.push('> Reply to an excluded message');
  else if (parentId) {
    const parent = source.byId.get(parentId);
    const label = parent
      ? `${plainLine(nameOf(parent.author), 80)}: ${plainLine(readable(parent.content, parent))}`
      : `original message ${parentId} (outside this export)`;
    const link = copied[parentId]?.[0];
    lines.push(
      link && destination.guild_id
        ? `> Reply to [${label.replace(/[\[\]()]/g, '')}](https://discord.com/channels/${destination.guild_id}/${destination.channel_id}/${link})`
        : `> Reply to ${label}`,
    );
  }
  if (message.content) lines.push(readable(message.content, message));
  if (message.unavailableImages?.length) {
    for (const image of message.unavailableImages)
      if (!message.content.includes(image.link)) lines.push(`<${image.link}>`);
    lines.push(
      `Pictures unavailable: ${message.unavailableImages.map((image) => image.name).join(', ')}. Original links preserved.`,
    );
  }
  if (message.forwardedMessage) {
    lines.push(
      `Forwarded message (${plainLine(message.forwardedMessage.timestamp)}):\n${readable(message.forwardedMessage.content, message)}`,
    );
  }
  for (const embed of includeEmbeds
    ? [...message.embeds, ...asArray(message.forwardedMessage?.embeds)]
    : []) {
    const parts = [
      embed.author?.name,
      embed.title,
      embed.description,
      ...asArray(embed.fields).map((f) => `${f.name}: ${f.value}`),
      embed.footer?.text,
    ].filter(Boolean);
    if (parts.length) lines.push(parts.map((p) => readable(p, message)).join('\n'));
    if (embed.url && !message.content.includes(embed.url) && /^https?:\/\//.test(embed.url))
      lines.push(`<${embed.url}>`);
  }
  if (includeReactions && message.reactions.length)
    lines.push(
      `Reactions: ${message.reactions.map((r) => `${emojiName(r.emoji)} ${r.count}`).join(' · ')}`,
    );
  if (message.isPinned) lines.push('📌 Originally pinned');
  if (message.timestampEdited) lines.push(`Edited originally: ${message.timestampEdited}`);
  if (
    !lines.length &&
    !message.attachments.length &&
    !message.stickers.length &&
    (includeReactions || !message.reactions.length) &&
    (includeEmbeds || ![...message.embeds, ...asArray(message.forwardedMessage?.embeds)].length)
  )
    lines.push(`[${message.type || 'Empty message'}]`);
  return lines.join('\n\n');
}

export function assetsOf(message) {
  const assets = [];
  const add = (url, name, kind = 'attachment') => {
    if (url && !assets.some((a) => a.url === url))
      assets.push({ url, name: name || path.basename(String(url).split('?')[0]) || 'file', kind });
  };
  for (const container of [message, message.forwardedMessage].filter(Boolean)) {
    for (const a of asArray(container.attachments)) add(a.url, a.fileName);
    for (const s of asArray(container.stickers)) {
      if (s.format === 'Lottie')
        throw new Error(
          `Sticker ${s.name} is a Lottie animation. This test importer cannot faithfully render it; choose another sample or export a rendered version.`,
        );
      add(
        s.sourceUrl,
        `${s.name || 'sticker'}${/gif/i.test(s.format) ? '.gif' : '.png'}`,
        'sticker',
      );
    }
    for (const e of asArray(container.embeds)) {
      for (const image of [e.image, e.thumbnail, ...asArray(e.images)].filter(Boolean))
        add(image.url, null, 'embed image');
      // Embed video URLs can be HTML players, even when the exporter saved a local file.
      // The associated embed URL remains in the searchable body; original video attachments are copied above.
    }
  }
  return assets;
}

function filename(value) {
  let name =
    path
      .basename(String(value).replace(/\\/g, '/'))
      .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
      .slice(0, 140) || 'file';
  return name;
}

async function localAsset(source, ref) {
  let candidates;
  if (/^file:/i.test(ref)) candidates = [fileURLToPath(ref)];
  else {
    let decoded;
    try {
      decoded = decodeURIComponent(ref);
    } catch {
      decoded = ref;
    }
    // DCE can save literal percent escapes in filenames (especially image
    // proxy URLs). Try the exported name before interpreting URI escapes.
    candidates = [
      ...new Set(
        [ref, decoded].map((value) => path.resolve(source.root, value.replace(/[\\/]/g, path.sep))),
      ),
    ];
  }
  for (const [index, candidate] of candidates.entries()) {
    let real;
    try {
      real = await fs.realpath(candidate);
    } catch (error) {
      if (error.code === 'ENOENT' && index < candidates.length - 1) continue;
      throw error;
    }
    const rel = path.relative(source.root, real);
    if (rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel))
      throw new Error(
        'An asset is outside the export folder. Copy the JSON and assets into the same folder and re-export with the default assets directory.',
      );
    return real;
  }
}

export function allowedMediaURL(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid media URL.');
  }
  const hosts = [
    'cdn.discordapp.com',
    'media.discordapp.net',
    'images-ext-1.discordapp.net',
    'images-ext-2.discordapp.net',
  ];
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !hosts.includes(url.hostname)
  )
    throw new Error(
      'Remote media must be on a Discord CDN. Export with Download assets ON to preserve other media locally.',
    );
  return url;
}

export async function downloadMediaBytes(value, fetcher = fetch) {
  const url = allowedMediaURL(value);
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(45_000) });
  if (!response.ok)
    throw Object.assign(
      new Error(
        `Media download failed (HTTP ${response.status}). The link may have expired; refresh the message or re-export with Download assets ON.`,
      ),
      { status: response.status },
    );
  if (Number(response.headers.get('content-length')) > MAX_FILE)
    throw new Error('A media file exceeds this importer’s 50 MiB limit.');
  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > MAX_FILE) throw new Error('A media file exceeds this importer’s 50 MiB limit.');
    chunks.push(Buffer.from(chunk));
  }
  if (!total) throw new Error('The downloaded media file is empty.');
  return Buffer.concat(chunks);
}

async function writeMediaCache(cache, bytes) {
  await fs.mkdir(path.dirname(cache), { recursive: true });
  const temporary = `${cache}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.open(temporary, 'wx');
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await atomicRename(temporary, cache);
}

export async function cacheAsset(source, asset, cacheDir, fetcher = fetch) {
  const key = hash(`${source.fingerprint}\n${asset.url}`);
  const cache = path.join(cacheDir, key);
  let bytes;
  try {
    bytes = await fs.readFile(cache);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!bytes) {
    if (/^https?:\/\//i.test(asset.url)) {
      bytes = await downloadMediaBytes(asset.url, fetcher);
    } else {
      let file;
      try {
        file = await localAsset(source, asset.url);
      } catch (error) {
        if (error.code === 'ENOENT')
          throw new Error(
            `Missing downloaded asset: ${asset.name}. Keep the export and its asset folder together.`,
          );
        throw error;
      }
      const stat = await fs.stat(file);
      if (!stat.isFile() || stat.size > MAX_FILE)
        throw new Error(
          `File ${asset.name} exceeds this importer’s 50 MiB limit or is not a regular file.`,
        );
      bytes = await fs.readFile(file);
    }
    if (!bytes.length) throw new Error(`Downloaded asset ${asset.name} is empty.`);
    await writeMediaCache(cache, bytes);
  }
  if (bytes.length > MAX_FILE || !bytes.length)
    throw new Error(`Cached asset ${asset.name} is empty or too large.`);
  return {
    key,
    cache,
    digest: hash(bytes),
    size: bytes.length,
    name: filename(asset.name),
    kind: asset.kind || 'attachment',
    sourceURL: asset.url,
  };
}

export function directAvatarURL(author) {
  if (!/^\d+$/.test(String(author?.id || ''))) return null;
  const ref = String(author.avatarUrl || '');
  let remote = null;
  if (/^https:\/\//i.test(ref)) {
    try {
      const parsed = new URL(ref);
      if (parsed.hostname === 'cdn.discordapp.com') remote = parsed;
      else if (/^images-ext-[12]\.discordapp\.net$/.test(parsed.hostname)) {
        const marker = '/https/cdn.discordapp.com/';
        const index = parsed.pathname.indexOf(marker);
        if (index >= 0)
          remote = new URL(
            `https://cdn.discordapp.com/${parsed.pathname.slice(index + marker.length)}`,
          );
      }
    } catch {
      return null;
    }
    if (!remote || remote.username || remote.password || remote.port) return null;
    if (
      !/^\/(?:avatars\/\d+\/(?:a_)?[a-f0-9]{32}\.(?:png|gif|webp)|guilds\/\d+\/users\/\d+\/avatars\/(?:a_)?[a-f0-9]{32}\.(?:png|gif|webp)|embed\/avatars\/[0-5]\.png)$/i.test(
        remote.pathname,
      )
    )
      return null;
    remote.search = remote.pathname.startsWith('/embed/') ? '' : '?size=256';
    remote.hash = '';
    return remote.href;
  }
  // DCE downloads retain the original avatar hash before a 16-character asset-cache suffix.
  // A filename alone cannot distinguish a guild avatar; the recovered global URL is checked online.
  const leaf = ref.split(/[\\/]/).at(-1) || '';
  const custom = /^((?:a_)?[a-f0-9]{32})(?:-[a-f0-9]{16})?\.(?:png|gif|webp)$/i.exec(leaf);
  if (custom)
    return `https://cdn.discordapp.com/avatars/${author.id}/${custom[1]}.${custom[1].startsWith('a_') ? 'gif' : 'png'}?size=256`;
  const defaultImage = /^([0-5])(?:-[a-f0-9]{16})?\.png$/i.exec(leaf);
  if (defaultImage) return `https://cdn.discordapp.com/embed/avatars/${defaultImage[1]}.png`;
  return null;
}

export async function checkDirectAvatar(url, fetcher = fetch) {
  const allowed = allowedMediaURL(url);
  if (allowed.hostname !== 'cdn.discordapp.com')
    throw new Error('Use a direct Discord CDN avatar URL.');
  let response;
  try {
    response = await fetcher(allowed, {
      method: 'HEAD',
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error(
      'Could not check the direct avatar link. Check your connection or use Backup channel mode.',
    );
  }
  if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('image/'))
    throw new Error(
      `Direct avatar link is unavailable (HTTP ${response.status}). Use Backup channel mode to preserve the exported avatar.`,
    );
  return allowed.href;
}

export function analyzeSelection(source, selection, filterAnnouncementRuns = false) {
  const importScope = selection.scope === 'full' ? 'full' : 'sample';
  if (
    importScope === 'full' &&
    (selection.start !== 1 ||
      selection.messages.length !== source.messages.length ||
      selection.messages.some((m, i) => m.id !== source.messages[i].id))
  )
    throw new Error('A full-channel import must include every message in chronological order.');
  let messages = selection.messages,
    announcementFilter = null;
  if (filterAnnouncementRuns) {
    const filtered = filterAnnouncements(source),
      selectedIds = new Set(messages.map((m) => m.id));
    const { messages: kept, ...review } = filtered;
    messages = kept.filter((m) => selectedIds.has(m.id));
    announcementFilter = {
      ...review,
      omitted: review.omitted.filter((m) => selectedIds.has(m.id)),
      retained: review.retained.filter((m) => selectedIds.has(m.id)),
      selectedTotal: selectedIds.size,
    };
    if (!messages.length)
      throw new Error(
        'All selected messages are unattended announcement runs. Turn off the announcement filter or choose another selection.',
      );
  }
  return { importScope, messages, announcementFilter };
}

export async function prepare(
  source,
  selection,
  dataDir,
  log = () => {},
  fetcher = fetch,
  {
    avatarMode = 'backup',
    archiver = {},
    missingEmbedImages = [],
    filterAnnouncementRuns = false,
    includeTransferFooter = false,
    repairPreviews = false,
  } = {},
) {
  if (!['backup', 'direct'].includes(avatarMode))
    throw new Error('Choose Direct Discord links or Backup channel for avatars.');
  const { importScope, messages, announcementFilter } = analyzeSelection(
    source,
    selection,
    filterAnnouncementRuns,
  );
  const originalRows = new Map(source.messages.map((message, index) => [message.id, index + 1]));
  if (announcementFilter)
    log(
      `Announcement filter: keeping ${messages.length}/${announcementFilter.selectedTotal} selected messages; omitting ${announcementFilter.omitted.length} unattended feed posts.`,
    );
  const profile = {
    displayName: safeName(archiver.displayName || 'Channel Archiver'),
    inviteURL: '',
    avatarURL: '',
  };
  if (archiver.inviteURL) {
    const invite = new URL(archiver.inviteURL);
    if (
      invite.protocol !== 'https:' ||
      invite.hostname !== 'discord.gg' ||
      invite.port ||
      invite.username ||
      invite.password ||
      !/^\/[a-z0-9-]+$/i.test(invite.pathname) ||
      invite.search ||
      invite.hash
    )
      throw new Error('Use an https://discord.gg/invite-code link for the original server.');
    profile.inviteURL = invite.href;
  }
  if (archiver.avatarURL) profile.avatarURL = await checkDirectAvatar(archiver.avatarURL, fetcher);
  const plan = {
    version: VERSION,
    presentationVersion: 9,
    importScope,
    ...(announcementFilter ? { announcementFilter } : {}),
    id: hash(
      `${source.fingerprint}:${messages.map((m) => m.id).join(',')}${avatarMode === 'direct' ? ':direct' : ''}:header:${hash(JSON.stringify(profile))}:scope:${importScope}${announcementFilter ? ':announcement-filter:v1' : ''}`,
    ).slice(0, 20),
    fingerprint: source.fingerprint,
    sourceFile: source.file,
    sourceGuild: source.guild,
    sourceChannel: source.channel,
    start: selection.start,
    avatarMode,
    archiver: profile,
    directAvatars: {},
    messages: [],
    avatars: {},
    warnings: [],
  };
  if (includeTransferFooter) plan.transferFooterVersion = 2;
  plan.repairPreviews = repairPreviews;
  if (profile.avatarURL)
    plan.headerAvatar = await cacheAsset(
      source,
      { url: profile.avatarURL, name: 'channel-archiver.png', kind: 'avatar' },
      path.join(dataDir, 'media'),
      fetcher,
    );
  const seenAvatar = new Set();
  for (const [i, message] of messages.entries()) {
    const sourceRow = originalRows.get(message.id);
    log(`Checking message ${i + 1}/${messages.length} (source row ${sourceRow}) and its files…`);
    const assets = [],
      unavailableImages = [];
    for (const asset of assetsOf(message)) {
      try {
        assets.push(await cacheAsset(source, asset, path.join(dataDir, 'media'), fetcher));
      } catch (error) {
        if (
          asset.kind === 'embed image' &&
          ((repairPreviews && [404, 410, 415].includes(error.status)) ||
            (error.status === 404 &&
              missingEmbedImages.some(
                (entry) => entry.messageId === message.id && entry.url === asset.url,
              )))
        ) {
          const embed = [...message.embeds, ...asArray(message.forwardedMessage?.embeds)].find(
            (e) =>
              [e.image, e.thumbnail, ...asArray(e.images)].some(
                (image) => image?.url === asset.url,
              ),
          );
          const link = embed?.url && /^https?:\/\//.test(embed.url) ? embed.url : asset.url;
          if (repairPreviews) {
            let refreshed;
            try {
              refreshed = await refreshTwitchPreview(link, fetcher, MAX_FILE);
            } catch (refreshError) {
              log(
                `Could not refresh preview for message ${sourceRow}: ${refreshError.message} Keeping its message and link.`,
              );
            }
            if (refreshed) {
              const digest = hash(refreshed.bytes),
                key = hash(
                  `${source.fingerprint}\nrefreshed:${asset.url}\n${refreshed.url}\n${digest}`,
                ),
                cache = path.join(dataDir, 'media', key);
              await writeMediaCache(cache, refreshed.bytes);
              assets.push({
                key,
                cache,
                digest,
                size: refreshed.bytes.length,
                name: filename(new URL(refreshed.url).pathname),
                kind: asset.kind,
                sourceURL: asset.url,
                refreshedPreview: {
                  page: refreshed.page,
                  url: refreshed.url,
                  checkedAt: new Date().toISOString(),
                },
              });
              plan.warnings.push(
                `Message ${sourceRow}: an unavailable Twitch preview was refreshed using the channel’s current profile image. The exported image is unavailable; this is the current picture.`,
              );
              log(
                `Refreshed preview image for message ${sourceRow} from the current Twitch channel profile.`,
              );
              continue;
            }
          }
          unavailableImages.push({ url: asset.url, name: filename(asset.name), link });
          plan.warnings.push(
            `Message ${sourceRow}: ${filename(asset.name)} returned HTTP ${error.status}. Its original link and an unavailable-picture note are preserved, as requested.`,
          );
        } else
          throw new Error(
            `Message ${sourceRow} (${message.id}), ${asset.kind || 'attachment'} ${filename(asset.name)}: ${error.message}`,
            { cause: error },
          );
      }
    }
    let avatarKey = null;
    if (message.author.avatarUrl) {
      avatarKey = hash(message.author.avatarUrl);
      if (!seenAvatar.has(avatarKey)) {
        const url = message.author.avatarUrl;
        const ext = path.extname(String(url).split('?')[0]) || '.png';
        plan.avatars[avatarKey] = await cacheAsset(
          source,
          { url, name: `avatar-${message.author.id}${ext}`, kind: 'avatar' },
          path.join(dataDir, 'media'),
          fetcher,
        );
        if (avatarMode === 'direct') {
          const direct = directAvatarURL(message.author);
          if (!direct)
            throw new Error(
              `Cannot recover a direct avatar link for ${plainLine(nameOf(message.author))}. Choose Backup channel mode instead.`,
            );
          log(`Checking direct avatar link for ${plainLine(nameOf(message.author))}…`);
          plan.directAvatars[avatarKey] = await checkDirectAvatar(direct, fetcher);
        }
        seenAvatar.add(avatarKey);
      }
    }
    const view = {
      ...message,
      ...(unavailableImages.length ? { unavailableImages } : {}),
      assets,
      avatarKey,
      displayName: nameOf(message.author),
      webhookName: safeName(nameOf(message.author)),
    };
    view.body = bodyText(view, source);
    plan.messages.push(view);
    if (view.displayName !== view.webhookName)
      plan.warnings.push(`Webhook name adjusted for ${plainLine(view.displayName)}.`);
    if (message.inlineEmojis.length || /<a?:\w+:\d+>/.test(message.content))
      plan.warnings.push(
        'Custom server emoji become :name: text. Their image files remain in your original export.',
      );
    if (message.embeds.length)
      plan.warnings.push(
        'Link previews use compact cards with their exported titles and pictures. YouTube videos open from the card link. Bot embed descriptions and fields stay inside their cards.',
      );
    if (message.reference)
      plan.warnings.push(
        'Historical replies become quotes, with a link when the parent is also in this sample. New replies work normally.',
      );
  }
  if (avatarMode === 'direct')
    plan.warnings.push(
      'Avatars use checked Discord profile-image links; no assets channel is needed. Local avatar backups are kept. The links reference these specific images and do not automatically follow future avatar changes.',
    );
  if (announcementFilter)
    plan.warnings.push(
      `Announcement filter omitted ${announcementFilter.omitted.length} unattended feed posts from consecutive runs. Reactions, human replies, pins, recorded thread activity, and nearby human discussion keep announcements. Review the excluded posts below; originals remain in your export.`,
    );
  if (conversationUnits(plan).some((m) => m.sourceIds.length > 1))
    plan.warnings.push(
      'Consecutive messages from the same person are combined. Each block shows its original date range and total reaction counts. Text appears first, followed by files in their original order.',
    );
  for (const unit of conversationUnits(plan))
    messageParts(unit, source, {}, {}, null, plan.presentationVersion);
  plan.warnings = [...new Set(plan.warnings)];
  const missing = plan.messages
    .filter((m) => m.unavailableImages?.length)
    .map((m) => ({ messageId: m.id, images: m.unavailableImages }));
  if (missing.length)
    plan.id = hash(`${plan.id}:unavailable:${JSON.stringify(missing)}`).slice(0, 20);
  const refreshed = plan.messages.flatMap((m) =>
    m.assets
      .filter((a) => a.refreshedPreview)
      .map((a) => ({
        messageId: m.id,
        original: a.sourceURL,
        current: a.refreshedPreview.url,
        digest: a.digest,
      })),
  );
  if (refreshed.length)
    plan.id = hash(`${plan.id}:refreshed:${JSON.stringify(refreshed)}`).slice(0, 20);
  await atomicJSON(path.join(dataDir, 'plans', `${plan.id}.json`), plan);
  return plan;
}

export async function selectPreparedMessages(basePlan, includedIds, dataDir) {
  if (basePlan.manualSelection)
    throw new Error('Restore the original prepared plan before changing message selection.');
  if (!Array.isArray(includedIds) || includedIds.some((id) => typeof id !== 'string'))
    throw new Error('Choose messages from the prepared preview.');
  const included = new Set(includedIds),
    known = new Set(basePlan.messages.map((m) => m.id));
  if (included.size !== includedIds.length || [...included].some((id) => !known.has(id)))
    throw new Error('Message selection contains an unknown or duplicate message.');
  const excludedIds = basePlan.messages.filter((m) => !included.has(m.id)).map((m) => m.id);
  if (!excludedIds.length) return basePlan;
  const excluded = new Set(excludedIds);
  const messages = basePlan.messages
    .filter((m) => included.has(m.id))
    .map((m) => ({
      ...m,
      ...(excluded.has(m.reference?.messageId) ? { excludedReplyParent: true } : {}),
    }));
  const avatarKeys = new Set(messages.map((m) => m.avatarKey));
  const plan = {
    ...basePlan,
    id: hash(`${basePlan.id}:manual-selection:v1:${excludedIds.join(',')}`).slice(0, 20),
    messages,
    manualSelection: {
      basePlanId: basePlan.id,
      excludedIds,
      originalCount: basePlan.messages.length,
    },
    avatars: Object.fromEntries(
      Object.entries(basePlan.avatars).filter(([key]) => avatarKeys.has(key)),
    ),
    directAvatars: Object.fromEntries(
      Object.entries(basePlan.directAvatars || {}).filter(([key]) => avatarKeys.has(key)),
    ),
    warnings: [
      ...basePlan.warnings,
      `${excludedIds.length} messages unchecked in the local preview. They will not be transferred.`,
    ],
  };
  await atomicJSON(path.join(dataDir, 'plans', `${plan.id}.json`), plan);
  return plan;
}

export async function assertMessageSelectionCompatible(plan, info, dataDir) {
  const family = plan.manualSelection?.basePlanId || plan.id;
  const names = await fs.readdir(path.join(dataDir, 'journals')).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names.filter((name) => JOURNAL_NAME.test(name))) {
    const journal = await readJSON(path.join(dataDir, 'journals', name), null);
    if (
      !journal ||
      !/^[a-f0-9]{20}$/.test(journal.planId || '') ||
      journal.planId === plan.id ||
      journal.destination?.channel_id !== String(info.channel_id) ||
      journal.destination?.guild_id !== String(info.guild_id) ||
      !Object.keys(journal.posts || {}).length
    )
      continue;
    const other = await readJSON(path.join(dataDir, 'plans', `${journal.planId}.json`), null);
    if (other && (other.manualSelection?.basePlanId || other.id) === family)
      throw new Error(
        'This channel already has a different message selection from this prepared import. Restore that selection to resume, or use another destination. Existing posts will not be repeated or removed.',
      );
  }
}

export function parseWebhook(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error('Paste a complete Discord webhook URL.');
  }
  const match = /^\/api(?:\/v10)?\/webhooks\/(\d+)\/([A-Za-z0-9._-]+)\/?$/.exec(url.pathname);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'discord.com' ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !match
  )
    throw new Error('Use a Discord webhook URL beginning https://discord.com/api/webhooks/.');
  return { id: match[1], url: `https://discord.com/api/v10/webhooks/${match[1]}/${match[2]}` };
}

export class Discord {
  constructor(webhook, { fetcher = fetch, sleep = delay } = {}) {
    this.webhook = parseWebhook(webhook);
    this.fetch = fetcher;
    this.sleep = sleep;
    this.nextAt = 0;
  }
  async request(method, suffix = '', payload, files = []) {
    for (let attempt = 0; attempt < 8; attempt++) {
      await this.sleep(Math.max(0, this.nextAt - Date.now()));
      const headers = {};
      let body;
      if (payload) {
        if (files.length) {
          body = new FormData();
          body.set(
            'payload_json',
            JSON.stringify({
              ...payload,
              attachments: files.map((file, i) => ({ id: i, filename: file.name })),
            }),
          );
          for (const [i, file] of files.entries())
            body.set(`files[${i}]`, new Blob([await fs.readFile(file.cache)]), file.name);
        } else {
          body = JSON.stringify(payload);
          headers['Content-Type'] = 'application/json';
        }
      }
      let response;
      try {
        response = await this.fetch(this.webhook.url + suffix, {
          method,
          headers,
          body,
          redirect: 'error',
          signal: AbortSignal.timeout(60_000),
        });
      } catch {
        const error = new Error(
          method === 'POST'
            ? 'Discord did not confirm receipt. Import paused to avoid duplicates. Check the destination and reconcile the pending post.'
            : 'Could not connect to Discord. Check the internet connection.',
        );
        error.uncertain = method === 'POST';
        throw error;
      }
      let data;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (response.status === 429) {
        const wait = Number(data?.retry_after ?? response.headers.get('Retry-After'));
        if (!Number.isFinite(wait) || wait < 0)
          throw new Error(
            'Discord returned a rate limit without a valid retry time. Try again later.',
          );
        this.nextAt = Date.now() + wait * 1000 + 300;
        continue;
      }
      if (!response.ok) {
        const error = new Error(
          `Discord returned HTTP ${response.status}${data?.code ? ` (code ${data.code})` : ''}. ${response.status === 413 ? 'A file or upload batch is too large.' : 'Check the webhook and its channel; no automatic resend was attempted.'}`,
        );
        error.uncertain = method === 'POST' && response.status >= 500;
        throw error;
      }
      if (response.headers.get('X-RateLimit-Remaining') === '0') {
        const wait = Number(response.headers.get('X-RateLimit-Reset-After'));
        this.nextAt = Date.now() + (Number.isFinite(wait) ? wait * 1000 : 1500) + 200;
      }
      if (!data || (method === 'POST' && (!data.id || !data.channel_id))) {
        const error = new Error(
          'Discord returned an incomplete confirmation. Reconcile the pending post before continuing.',
        );
        error.uncertain = method === 'POST';
        throw error;
      }
      return data;
    }
    throw new Error('Discord kept rate limiting this webhook. Resume the import later.');
  }
  get() {
    return this.request('GET');
  }
  getMessage(id) {
    if (!/^\d+$/.test(id)) throw new Error('Message ID must contain digits only.');
    return this.request('GET', `/messages/${id}`);
  }
  downloadAttachment(attachment) {
    return downloadMediaBytes(attachment.url, this.fetch);
  }
  send(payload, files = []) {
    return this.request('POST', '?wait=true', payload, files);
  }
}

function splitText(text, size) {
  const chunks = [];
  let part = '';
  for (const char of text) {
    if (part.length + char.length > size) {
      chunks.push(part);
      part = '';
    }
    part += char;
  }
  if (part || !chunks.length) chunks.push(part);
  return chunks;
}

export function importHeader(
  plan,
  presentationVersion = plan.presentationVersion || 1,
  destination = {},
) {
  const channel = `\`#${plainLine(plan.sourceChannel.name, 100).replace(/^#/, '').trim()}\``;
  const guild = plainLine(plan.sourceGuild.name, 100).trim();
  if (presentationVersion < 6)
    return `# ${channel} from ${guild} → here\nImport: **${plan.messages.length} messages**`;
  const linkedGuild = plan.archiver?.inviteURL
    ? `[${guild.replace(/[\[\]()]/g, '')}](${plan.archiver.inviteURL})`
    : guild;
  const first = new Date(plan.messages[0].timestamp).toISOString().slice(0, 10);
  const last = new Date(plan.messages.at(-1).timestamp).toISOString().slice(0, 10);
  const target =
    presentationVersion >= 7
      ? /^\d+$/.test(String(destination.channel_id || ''))
        ? `<#${destination.channel_id}>`
        : '`#destination channel`'
      : '`here`';
  return `# ${channel} from ${linkedGuild} → ${target}\nFrom **${first} to ${last}**\n${presentationVersion >= 7 ? 'Importing' : 'Import'}: **${plan.messages.length} messages**`;
}

export function headerPayload(
  plan,
  presentationVersion = plan.presentationVersion || 1,
  destination = {},
) {
  return {
    username:
      presentationVersion >= 6
        ? plan.archiver?.displayName || 'Channel Archiver'
        : 'Channel archive',
    ...(presentationVersion >= 6 && plan.archiver?.avatarURL
      ? { avatar_url: plan.archiver.avatarURL }
      : {}),
    content: importHeader(plan, presentationVersion, destination),
    allowed_mentions: { parse: [] },
    flags: 4096 | 4,
  };
}

export function importFooter(
  plan,
  presentationVersion = plan.presentationVersion || 1,
  destination = {},
  footerVersion = plan.transferFooterVersion || 1,
) {
  if (footerVersion >= 2)
    return `# End Transfer\n\`#${plainLine(plan.sourceChannel.name, 100).replace(/^#/, '').trim()}\` · **${plan.messages.length} messages**`;
  const [route, dates] = importHeader(plan, Math.max(7, presentationVersion), destination).split(
    '\n',
  );
  return `# End of transfer\n${route.replace(/^# /, '')}\n${dates}\nTransferred: **${plan.messages.length} messages**`;
}

export function footerPayload(
  plan,
  presentationVersion = plan.presentationVersion || 1,
  destination = {},
  footerVersion = plan.transferFooterVersion || 1,
) {
  return {
    ...headerPayload(plan, Math.max(6, presentationVersion), destination),
    content: importFooter(plan, presentationVersion, destination, footerVersion),
  };
}

function combinedUnit(members) {
  const reactions = new Map();
  for (const message of members)
    for (const reaction of message.reactions) {
      const key =
        reaction.emoji?.id && reaction.emoji.id !== '0'
          ? reaction.emoji.id
          : emojiName(reaction.emoji);
      const previous = reactions.get(key);
      reactions.set(key, {
        emoji: reaction.emoji,
        count: (previous?.count || 0) + Number(reaction.count),
      });
    }
  return {
    ...members[0],
    members,
    sourceIds: members.map((m) => m.id),
    endTimestamp: members.at(-1).timestamp,
    assets: members.flatMap((m) => m.assets),
    reactions: [...reactions.values()],
  };
}

export function conversationUnits(plan, presentationVersion = plan.presentationVersion || 1) {
  if (presentationVersion < 4) return plan.messages.map((m) => ({ ...m, sourceIds: [m.id] }));
  const units = [];
  for (const message of plan.messages) {
    const previous = units.at(-1);
    const candidate = previous && combinedUnit([...previous.members, message]);
    // Preserve identity changes, and avoid Discord renaming duplicate filenames.
    const canCombine =
      previous &&
      String(previous.author.id) === String(message.author.id) &&
      previous.displayName === message.displayName &&
      previous.avatarKey === message.avatarKey &&
      previous.migrationRoute === message.migrationRoute &&
      (presentationVersion < 9 ||
        !previous.members.some(
          (m) => m.embeds.length || asArray(m.forwardedMessage?.embeds).length,
        )) &&
      candidate.assets.length <= 10 &&
      candidate.assets.reduce((n, a) => n + a.size, 0) <= MAX_BATCH &&
      new Set(candidate.assets.map((a) => a.name)).size === candidate.assets.length &&
      messageCaption(candidate, 4).length <= 1100;
    if (canCombine) units[units.length - 1] = candidate;
    else units.push(combinedUnit([message]));
  }
  return units;
}

export function compactWhitespace(text, { tightQuotes = false } = {}) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n'),
    output = [];
  let fence = null;
  const quote = (line) => /^\s*>/.test(line || '');
  const list = (line) => /^\s*(?:[-+*]|\d+[.)])\s+/.test(line || '');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      output.push(line);
      if (
        marker &&
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      )
        fence = null;
    } else if (marker) {
      output.push(line);
      fence = { char: marker[1][0], length: marker[1].length };
    } else if (!line.trim()) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      const previous = output.at(-1),
        following = lines[next];
      // One empty line can terminate a Markdown quote or list. Keeping that
      // boundary prevents normal text from becoming part of the preceding block.
      if (
        previous &&
        following &&
        ((!tightQuotes && quote(previous) && !quote(following)) ||
          (list(previous) && !list(following) && !/^\s{2,}\S/.test(following)))
      )
        output.push('');
      i = next - 1;
    } else output.push(line.trimEnd());
  }
  return output.join('\n');
}

export function suppressAutomaticPreviews(text) {
  let fence = null;
  return text
    .split('\n')
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        if (
          marker &&
          marker[1][0] === fence.char &&
          marker[1].length >= fence.length &&
          !marker[2].trim()
        )
          fence = null;
        return line;
      }
      if (marker) {
        fence = { char: marker[1][0], length: marker[1].length };
        return line;
      }
      if (/^> Reply to /.test(line)) return line;
      return line
        .split(/(`+[^`]*`+|\[[^\]]*\]\([^\s]*\))/g)
        .map((part, i) =>
          i % 2 ? part : part.replace(/(?<![<(])https?:\/\/[^\s<>]+/g, (url) => `<${url}>`),
        )
        .join('');
    })
    .join('\n');
}

export function messageBody(
  message,
  source,
  copied = {},
  destination = {},
  presentationVersion = 9,
) {
  if (presentationVersion < 4)
    return bodyText(message, source, copied, destination, {
      includeReactions: presentationVersion < 3,
    });
  const members = message.members || [message];
  const memberIds = new Set(members.map((m) => m.id));
  // A reply within one combined post stays a quote. Its URL must not change
  // after checkpointing that post, or resume/verification would render new text.
  const externalCopies = Object.fromEntries(
    Object.entries(copied).filter(([id]) => !memberIds.has(id)),
  );
  let body = members
    .map((m) =>
      bodyText(m, source, externalCopies, destination, {
        includeReactions: false,
        includeEmbeds: presentationVersion < 9,
      }),
    )
    .filter(Boolean)
    .join('\n\n');
  if (
    presentationVersion >= 9 &&
    members.some((m) => m.embeds.length || asArray(m.forwardedMessage?.embeds).length)
  )
    body = suppressAutomaticPreviews(body);
  return presentationVersion >= 8
    ? compactWhitespace(body, { tightQuotes: presentationVersion >= 9 })
    : body;
}

export function messageCaption(message, presentationVersion = 5) {
  const author = plainLine(message.displayName, 100);
  const date = new Date(message.timestamp).toISOString().replace('T', ' ').replace(/Z$/, ' UTC');
  const shortDate = (timestamp) =>
    new Date(timestamp)
      .toISOString()
      .slice(0, presentationVersion >= 5 ? 10 : 16)
      .replace('T', ' ');
  const range =
    message.sourceIds?.length > 1 &&
    shortDate(message.endTimestamp) !== shortDate(message.timestamp)
      ? ` to ${shortDate(message.endTimestamp)}`
      : '';
  const caption =
    presentationVersion >= 4
      ? `-# Originally posted ${shortDate(message.timestamp)}${range}`
      : presentationVersion >= 2
        ? `-# Originally ${new Date(message.timestamp).toISOString().slice(0, 16).replace('T', ' ')}`
        : `-# Originally ${date} · ${author} · ref ${message.id}`;
  const reactions = asArray(message.reactions)
    .map((r) => `${emojiName(r.emoji)} ${r.count}`)
    .join(' · ');
  return (
    caption +
    (presentationVersion >= 3 && reactions
      ? ` · Reactions${presentationVersion === 4 && message.sourceIds?.length > 1 ? ' (total)' : ''}: ${reactions}`
      : '')
  );
}

export function messageParts(
  message,
  source,
  copied,
  destination,
  avatarURL,
  presentationVersion = 9,
) {
  const body = messageBody(message, source, copied, destination, presentationVersion);
  const header = messageCaption(message, presentationVersion);
  if (header.length > 1900)
    throw new Error('This reaction summary is too long for a Discord caption.');
  const chunks = splitText(body, Math.min(1750, 1960 - header.length));
  // Retain the existing packing for every earlier (<=20 MiB) import. Larger
  // files fit alone without increasing the size of ordinary upload batches.
  const batchLimit = Math.max(MAX_BATCH, ...message.assets.map((file) => file.size));
  const batches = [[]];
  let bytes = 0;
  for (const file of message.assets) {
    if (batches.at(-1).length >= 10 || bytes + file.size > batchLimit) {
      batches.push([]);
      bytes = 0;
    }
    batches.at(-1).push(file);
    bytes += file.size;
  }
  const resources =
    presentationVersion >= 9
      ? packCards(message.assets, buildCards(message), batchLimit)
      : batches.map((files) => ({ files, embeds: [] }));
  const count = Math.max(chunks.length, resources.length);
  return Array.from({ length: count }, (_, i) => ({
    files: resources[i]?.files || [],
    payload: {
      username: message.webhookName,
      ...(avatarURL ? { avatar_url: avatarURL } : {}),
      content:
        `${header}${count > 1 ? ` · part ${i + 1}/${count}` : ''}\n${chunks[i] || (i ? '(continued files)' : '')}`.trimEnd(),
      allowed_mentions: { parse: [], replied_user: false },
      ...(resources[i]?.embeds.length ? { embeds: resources[i].embeds } : {}),
      flags: 4096 | (resources[i]?.embeds.length ? 0 : 4),
    },
  }));
}

export const JOURNAL_NAME = /^[a-f0-9]{20}(?:-v[1-9]\d*)?-\d+\.json$/;

export async function journalFileFor(plan, dataDir, webhookId) {
  if (!/^[a-f0-9]{20}$/.test(plan.id) || !/^\d+$/.test(String(webhookId)))
    throw new Error('Invalid checkpoint identity.');
  const version = plan.presentationVersion || 1;
  const legacyFile = path.join(dataDir, 'journals', `${plan.id}-${webhookId}.json`);
  const legacy = await readJSON(legacyFile, null);
  // Existing runs keep their original filename. A new layout gets its own
  // checkpoint in the same channel, without changing any previous run.
  if (legacy && (legacy.presentationVersion || 1) === version) return legacyFile;
  return path.join(dataDir, 'journals', `${plan.id}-v${version}-${webhookId}.json`);
}

export async function assertJournalCompatible(plan, targetInfo, journalFile) {
  const currentJournal = await readJSON(journalFile, null);
  if (
    currentJournal &&
    ((currentJournal.presentationVersion || 1) !== (plan.presentationVersion || 1) ||
      currentJournal.planId !== plan.id ||
      currentJournal.destination.webhook_id !== targetInfo.id)
  )
    throw new Error(
      'This checkpoint belongs to an earlier message layout or another test. Use its own checkpoint to resume.',
    );
}

export async function assertPreparedMedia(plan) {
  const files = [
    ...Object.values(plan.avatars),
    ...plan.messages.flatMap((m) => m.assets),
    ...(plan.headerAvatar ? [plan.headerAvatar] : []),
  ];
  for (const file of files) {
    const bytes = await fs.readFile(file.cache);
    if (bytes.length !== file.size || !file.digest || hash(bytes) !== file.digest)
      throw new Error(
        'A prepared backup file changed or is incomplete. Prepare the same sample again before importing.',
      );
  }
}

export async function importPlan(
  plan,
  source,
  target,
  assetTarget,
  journalFile,
  log = () => {},
  shouldStop = () => false,
) {
  if (!plan.messages.length) throw new Error('Select at least one message before importing.');
  // Validate all prepared bytes before any remote writes, including on resume.
  await assertPreparedMedia(plan);
  const targetInfo = await target.get();
  if (String(targetInfo.guild_id) === String(plan.sourceGuild.id))
    throw new Error('The test destination must be in the other server.');
  await assertJournalCompatible(plan, targetInfo, journalFile);
  const avatarCount = Object.keys(plan.avatars).length;
  let assetInfo = null;
  const directMode = plan.avatarMode === 'direct';
  if (directMode && Object.keys(plan.directAvatars || {}).length !== avatarCount)
    throw new Error('This direct-avatar plan is incomplete. Prepare the sample again.');
  if (avatarCount && !directMode) {
    if (!assetTarget)
      throw new Error('Add the #migration-assets webhook to preserve the downloaded avatars.');
    assetInfo = await assetTarget.get();
    if (
      String(assetInfo.guild_id) !== String(targetInfo.guild_id) ||
      String(assetInfo.channel_id) === String(targetInfo.channel_id)
    )
      throw new Error('Avatar storage must be a separate channel in the destination server.');
  }
  const journal = await readJSON(journalFile, {
    version: VERSION,
    presentationVersion: plan.presentationVersion || 1,
    planId: plan.id,
    destination: {
      guild_id: targetInfo.guild_id,
      channel_id: targetInfo.channel_id,
      webhook_id: targetInfo.id,
    },
    assetDestination: assetInfo
      ? { channel_id: assetInfo.channel_id, webhook_id: assetInfo.id }
      : null,
    posts: {},
    avatars: {},
    copied: {},
  });
  if (
    journal.planId !== plan.id ||
    journal.destination.webhook_id !== targetInfo.id ||
    (journal.assetDestination?.webhook_id || null) !== (assetInfo?.id || null)
  )
    throw new Error(
      'The saved import belongs to another plan or webhook. Use the same webhooks to resume.',
    );
  const unresolved = Object.entries(journal.posts).filter(([, post]) => post.status === 'pending');
  if (unresolved.length)
    throw new Error(
      'A previous post has an unknown outcome. Use Resolve interrupted post below before resuming.',
    );
  // Adding the bookend reuses every existing message checkpoint. Older journals
  // require it only after the user resumes an import with the footer enabled.
  if ([1, 2].includes(plan.transferFooterVersion) && !journal.posts.footer)
    journal.transferFooterVersion = plan.transferFooterVersion;
  if (directMode) journal.avatars = { ...plan.directAvatars };
  const checkpoint = () => atomicJSON(journalFile, journal);
  async function sendOnce(key, client, payload, files) {
    if (shouldStop())
      throw new Error(
        'Stopped between messages. Confirmed posts are saved; resume with the same export and webhooks.',
      );
    if (journal.posts[key]?.status === 'sent') return client.getMessage(journal.posts[key].id);
    journal.posts[key] = {
      status: 'pending',
      content: payload.content,
      kind: ['header', 'footer'].includes(key)
        ? key
        : key.startsWith('avatar:')
          ? 'avatar'
          : 'message',
      ...(journal.presentationVersion >= 9 ? { embeds: payload.embeds || [], files } : {}),
    };
    await checkpoint();
    let response;
    try {
      response = await client.send(payload, files);
    } catch (error) {
      if (!error.uncertain) {
        delete journal.posts[key];
        await checkpoint();
      }
      throw error;
    }
    journal.posts[key] = { ...journal.posts[key], status: 'sent', id: response.id };
    await checkpoint();
    return response;
  }
  for (const [key, asset] of Object.entries(directMode ? {} : plan.avatars)) {
    log(`Preserving avatar ${Object.keys(journal.avatars).length + 1}/${avatarCount}…`);
    const response = await sendOnce(
      `avatar:${key}`,
      assetTarget,
      {
        username: 'Migration assets',
        content: `Avatar backup · ${plan.id} · ${key}`,
        allowed_mentions: { parse: [] },
        flags: 4096,
      },
      [asset],
    );
    const url = response.attachments?.[0]?.url;
    if (!url)
      throw new Error(
        'Discord did not return the avatar attachment. Keep the asset message and resume after checking it.',
      );
    // Discord accepts an unsigned CDN attachment URL here and refreshes it internally.
    const avatar = new URL(url);
    avatar.search = '';
    journal.avatars[key] = avatar.href;
    await checkpoint();
  }
  if (journal.presentationVersion >= 2) {
    await sendOnce(
      'header',
      target,
      headerPayload(plan, journal.presentationVersion, journal.destination),
      [],
    );
  }
  let copiedCount = 0;
  for (const message of conversationUnits(plan, journal.presentationVersion || 1)) {
    const parts = messageParts(
      message,
      source,
      journal.copied,
      journal.destination,
      journal.avatars[message.avatarKey],
      journal.presentationVersion || 1,
    );
    const copiedIds = [];
    for (const [part, value] of parts.entries()) {
      const result = await sendOnce(
        `message:${message.id}:${part}`,
        target,
        value.payload,
        value.files,
      );
      copiedIds.push(result.id);
    }
    for (const id of message.sourceIds) journal.copied[id] = copiedIds;
    await checkpoint();
    copiedCount += message.sourceIds.length;
    log(`Copied ${copiedCount}/${plan.messages.length} source messages.`);
  }
  if ([1, 2].includes(journal.transferFooterVersion)) {
    log('Posting the end-of-transfer message…');
    await sendOnce(
      'footer',
      target,
      footerPayload(
        plan,
        journal.presentationVersion,
        journal.destination,
        journal.transferFooterVersion,
      ),
      [],
    );
  }
  journal.completedAt = new Date().toISOString();
  await checkpoint();
  log('Import complete. Verifying every copied post and attachment…');
  const verification = await verifyJournal(plan, source, journal, target, assetTarget);
  journal.verification = verification;
  await checkpoint();
  if (!verification.ok)
    throw new Error(
      `Import finished but verification found ${verification.errors.length} issue(s). See the saved report; keep the old server.`,
    );
  log(
    `Verified ${verification.messages} conversation posts, ${verification.avatars} uploaded avatar backups, and ${verification.avatarLinks} direct avatar links in the plan.`,
  );
  return journal;
}

export async function verifyJournal(
  plan,
  source,
  journal,
  target,
  assetTarget,
  { verifyAvatars = true } = {},
) {
  const errors = [],
    attachments = [],
    warnings = [];
  let messages = 0;
  let avatars = 0;
  if (journal.presentationVersion >= 2) {
    try {
      const header = journal.posts.header;
      if (header?.status !== 'sent') throw new Error('missing checkpoint');
      const actual = await target.getMessage(header.id);
      if (
        actual.content !== importHeader(plan, journal.presentationVersion, journal.destination) ||
        actual.attachments?.length
      )
        throw new Error('import header differs');
      if (
        journal.presentationVersion >= 6 &&
        actual.author?.username !== headerPayload(plan).username
      )
        throw new Error('archiver display name differs');
    } catch (error) {
      errors.push(`header: ${error.message}`);
    }
  }
  if ([1, 2].includes(journal.transferFooterVersion)) {
    try {
      const footer = journal.posts.footer;
      if (footer?.status !== 'sent') throw new Error('missing checkpoint');
      const actual = await target.getMessage(footer.id),
        expected = footerPayload(
          plan,
          journal.presentationVersion,
          journal.destination,
          journal.transferFooterVersion,
        );
      if (
        actual.content !== expected.content ||
        actual.attachments?.length ||
        actual.embeds?.length
      )
        throw new Error('end-of-transfer message differs');
      if (actual.author?.username !== expected.username)
        throw new Error('archiver display name differs');
    } catch (error) {
      errors.push(`footer: ${error.message}`);
    }
  }
  for (const message of conversationUnits(plan, journal.presentationVersion || 1)) {
    const parts = messageParts(
      message,
      source,
      journal.copied,
      journal.destination,
      journal.avatars[message.avatarKey],
      journal.presentationVersion || 1,
    );
    for (const [i, part] of parts.entries()) {
      const key = `message:${message.id}:${i}`;
      try {
        const post = journal.posts[key];
        if (post?.status !== 'sent') throw new Error('missing checkpoint');
        for (const id of message.sourceIds)
          if (journal.copied[id]?.[i] !== post.id)
            throw new Error('source message mapping differs');
        const actual = await target.getMessage(post.id);
        if (actual.content !== part.payload.content) throw new Error('message text differs');
        if (journal.presentationVersion >= 9)
          verifyCards(part.payload.embeds || [], actual.embeds || []);
        const received =
          journal.presentationVersion >= 9
            ? filesFromMessage(part, actual)
            : actual.attachments || [];
        const checked = await verifyAttachmentSet(part.files, received, target);
        attachments.push(
          ...checked.map((file, index) => ({
            ...file,
            sourceMessageId:
              message.members?.find((m) => m.assets.includes(part.files[index]))?.id || message.id,
            sourceMessageIds: message.sourceIds,
            copiedMessageId: post.id,
            role: 'conversation',
          })),
        );
        warnings.push(...checked.flatMap((file) => file.warnings));
        messages++;
      } catch (error) {
        errors.push(`${key}: ${error.message}`);
      }
    }
  }
  for (const [key, asset] of Object.entries(
    !verifyAvatars || plan.avatarMode === 'direct' ? {} : plan.avatars,
  )) {
    try {
      const actual = await assetTarget.getMessage(journal.posts[`avatar:${key}`].id);
      const checked = await verifyAttachmentSet([asset], actual.attachments || [], assetTarget);
      attachments.push(
        ...checked.map((file) => ({ ...file, copiedMessageId: actual.id, role: 'avatar' })),
      );
      warnings.push(...checked.flatMap((file) => file.warnings));
      avatars++;
    } catch (error) {
      errors.push(`avatar:${key}: ${error.message}`);
    }
  }
  return {
    ok: errors.length === 0,
    scope: verifyAvatars ? 'full' : 'conversation-only',
    messages,
    avatars,
    avatarLinks: plan.avatarMode === 'direct' ? Object.keys(plan.directAvatars).length : 0,
    sourceMessages: plan.messages.length,
    filesVerified: attachments.length,
    exactFiles: attachments.filter((a) => a.status === 'exact').length,
    metadataOnlyFiles: attachments.filter((a) => a.status === 'metadata-only').length,
    attachments,
    warnings: [...new Set(warnings)],
    checkedAt: new Date().toISOString(),
    errors,
  };
}

export async function verifyAttachmentSet(expected, received, client) {
  if (expected.length !== received.length)
    throw new Error(
      `attachment count differs (expected ${expected.length}; received ${received.length})`,
    );
  const unused = [...received],
    results = [];
  for (const file of expected) {
    const index = unused.findIndex((actual) => actual.filename === file.name);
    if (index < 0) throw new Error(`attachment filename differs: ${file.name} is missing`);
    const actual = unused.splice(index, 1)[0];
    const original = await fs.readFile(file.cache);
    if (file.digest && hash(original) !== file.digest)
      throw new Error(`original backup changed: ${file.name}`);
    // Byte comparison is required even when API sizes match: MOV date fields can
    // change in place without changing the file length.
    const bytes = await client.downloadAttachment(actual);
    const comparison = compareMediaBytes(original, bytes);
    if (!comparison.ok)
      throw new Error(`attachment content differs: ${file.name}. ${comparison.detail}`);
    const warnings = [];
    if (comparison.status === 'metadata-only')
      warnings.push(
        `${file.name}: ${comparison.detail} The untouched original remains in the local backup.`,
      );
    if (Number.isFinite(Number(actual.size)) && Number(actual.size) !== bytes.length)
      warnings.push(
        `${file.name}: Discord reported ${actual.size} bytes but the downloaded file has ${bytes.length}; verification used the actual file bytes.`,
      );
    results.push({
      name: file.name,
      attachmentId: actual.id,
      ...comparison,
      apiReportedBytes: actual.size,
      warnings,
    });
  }
  return results;
}

export async function reconcile(journalFile, key, action, messageId, client) {
  const journal = await readJSON(journalFile, null);
  if (!journal || journal.posts[key]?.status !== 'pending')
    throw new Error('No pending post with that key.');
  if (action === 'found') {
    const actual = await client.getMessage(String(messageId));
    if (actual.content !== journal.posts[key].content)
      throw new Error('That Discord message does not match the pending post.');
    if (journal.posts[key].embeds) {
      const expected = {
        payload: { embeds: journal.posts[key].embeds },
        files: journal.posts[key].files,
      };
      verifyCards(expected.payload.embeds, actual.embeds || []);
      await verifyAttachmentSet(expected.files, filesFromMessage(expected, actual), client);
    }
    journal.posts[key] = { ...journal.posts[key], status: 'sent', id: actual.id };
  } else if (action === 'absent') delete journal.posts[key];
  else throw new Error('Choose found or absent.');
  await atomicJSON(journalFile, journal);
  return journal;
}
