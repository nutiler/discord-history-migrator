// Rich preview cards use uploaded copies of exported pictures. No third-party
// image URLs are needed after the old server is removed.
const array = (value) => (Array.isArray(value) ? value : []);
function httpURL(value) {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
const colorOf = (value) =>
  typeof value === 'string' && /^#[a-f0-9]{6}$/i.test(value)
    ? parseInt(value.slice(1), 16)
    : Number.isInteger(value) && value >= 0 && value <= 0xffffff
      ? value
      : undefined;
export const cardLength = (card) =>
  [
    card.title,
    card.description,
    card.author?.name,
    card.footer?.text,
    ...array(card.fields).flatMap((f) => [f.name, f.value]),
  ].reduce((n, text) => n + String(text || '').length, 0);

function validateCard(card) {
  for (const [text, max] of [
    [card.title, 256],
    [card.description, 4096],
    [card.author?.name, 256],
    [card.footer?.text, 2048],
    ...array(card.fields).flatMap((f) => [
      [f.name, 256],
      [f.value, 1024],
    ]),
  ]) {
    if (String(text || '').length > max)
      throw new Error(
        'An exported embed exceeds Discord’s text limits. Its original remains in the export.',
      );
  }
  if (array(card.fields).length > 25 || cardLength(card) > 6000)
    throw new Error('An exported embed exceeds Discord’s card limits.');
}

export function buildCards(message) {
  const cards = [];
  for (const member of message.members || [message]) {
    for (const original of [...array(member.embeds), ...array(member.forwardedMessage?.embeds)]) {
      const card = {},
        url = httpURL(original.url);
      const preview =
        !!url &&
        (!!original.video ||
          member.content.includes(original.url) ||
          (!member.author?.isBot && /https?:\/\//.test(member.content)));
      if (original.title) card.title = String(original.title);
      if (url) card.url = url;
      if (original.author?.name)
        card.author = {
          name: String(original.author.name),
          ...(httpURL(original.author.url) ? { url: httpURL(original.author.url) } : {}),
        };
      // Native video/link previews are compact: author, title, picture. Bot
      // embeds retain their descriptions and fields inside the card.
      if ((!preview || !original.title) && original.description)
        card.description = String(original.description);
      if (!preview && array(original.fields).length)
        card.fields = original.fields.map((f) => ({
          name: String(f.name || '\u200b'),
          value: String(f.value || '\u200b'),
          inline: !!f.isInline || !!f.inline,
        }));
      if (original.footer?.text) card.footer = { text: String(original.footer.text) };
      if (colorOf(original.color) !== undefined) card.color = colorOf(original.color);
      const originalImages = [original.image, original.thumbnail, ...array(original.images)].filter(
        (i) => i?.url,
      );
      const images = [
        ...new Map(
          originalImages
            .filter((i) => !member.unavailableImages?.some((missing) => missing.url === i.url))
            .map((i) => [i.url, i]),
        ).values(),
      ];
      if (
        originalImages.length &&
        !images.length &&
        !card.title &&
        !card.description &&
        !card.author &&
        !card.footer &&
        !card.fields?.length
      )
        continue;
      if (!card.title && !card.description && !card.author && !images.length)
        card.description = url || '[Embedded content]';
      if (!images.length) {
        validateCard(card);
        cards.push({ embed: card, files: [] });
        continue;
      }
      for (const [index, image] of images.entries()) {
        const file = member.assets.find((a) => a.sourceURL === image.url);
        if (!file)
          throw new Error('An embed picture has no downloaded backup. Prepare the export again.');
        const embed = { ...(index ? {} : card), image: { url: `attachment://${file.name}` } };
        validateCard(embed);
        cards.push({ embed, files: [file] });
      }
    }
  }
  return cards;
}

export function packCards(files, cards, maxBytes = 24_000_000, isolateAboveBytes = 24_000_000) {
  const packs = [{ files: [], embeds: [] }],
    used = new Set();
  const fits = (pack, additions, embed) => {
    const merged = [...new Set([...pack.files, ...additions])];
    return (
      merged.length <= 10 &&
      !(merged.length > 1 && merged.some((f) => f.size > isolateAboveBytes)) &&
      new Set(merged.map((f) => f.name)).size === merged.length &&
      merged.reduce((n, f) => n + f.size, 0) <= maxBytes &&
      pack.embeds.length + (embed ? 1 : 0) <= 10 &&
      pack.embeds.reduce((n, e) => n + cardLength(e), 0) + (embed ? cardLength(embed) : 0) <=
        6000 &&
      (!embed?.url || !pack.embeds.some((e) => e.url === embed.url))
    );
  };
  for (const card of cards) {
    let pack = packs.at(-1);
    if (!fits(pack, card.files, card.embed)) {
      pack = { files: [], embeds: [] };
      packs.push(pack);
    }
    if (!fits(pack, card.files, card.embed))
      throw new Error('A link card exceeds Discord’s upload limits.');
    pack.embeds.push(card.embed);
    for (const file of card.files) {
      if (!pack.files.includes(file)) pack.files.push(file);
      used.add(file);
    }
  }
  for (const file of files.filter((f) => !used.has(f))) {
    let pack = packs.at(-1);
    if (!fits(pack, [file])) {
      pack = { files: [], embeds: [] };
      packs.push(pack);
    }
    if (!fits(pack, [file])) throw new Error('An attachment exceeds Discord’s upload limits.');
    pack.files.push(file);
  }
  return packs;
}

function normalized(card) {
  return {
    title: card.title || '',
    description: card.description || '',
    url: card.url || '',
    color: colorOf(card.color) ?? null,
    author: card.author ? { name: card.author.name || '', url: card.author.url || '' } : null,
    footer: card.footer?.text || '',
    fields: array(card.fields).map((f) => ({
      name: f.name,
      value: f.value,
      inline: !!f.inline || !!f.isInline,
    })),
  };
}
function uploadedPath(value) {
  const url = new URL(value);
  if (
    !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname) ||
    url.protocol !== 'https:' ||
    !url.pathname.startsWith('/attachments/')
  )
    throw new Error('embedded picture does not point to an uploaded Discord file');
  return url.pathname;
}

function uploadedFilenameMatches(value, expected) {
  const path = uploadedPath(value),
    name = path.slice(path.lastIndexOf('/') + 1);
  // Discord URLs can retain literal percent escapes from an exported filename
  // or URL-encode those percent signs. Decode only the filename, at most once;
  // decoding the whole path turns literal %2F characters into separators.
  if (name === expected) return true;
  try {
    return decodeURIComponent(name) === expected;
  } catch {
    return false;
  }
}

export function verifyCards(expected, received) {
  if (expected.length !== array(received).length) throw new Error('link card count differs');
  for (const [i, card] of expected.entries()) {
    const actual = received[i];
    if (JSON.stringify(normalized(card)) !== JSON.stringify(normalized(actual)))
      throw new Error('link card text or styling differs');
    if (!!card.image !== !!actual.image)
      throw new Error('link card picture is missing or unexpected');
    if (card.image) {
      const name = card.image.url.slice('attachment://'.length);
      if (!uploadedFilenameMatches(actual.image.url, name))
        throw new Error('link card picture filename differs');
    }
  }
}

export function filesFromMessage(part, actual) {
  const files = [...array(actual.attachments)];
  for (const [i, card] of array(part.payload.embeds).entries()) {
    if (!card.image) continue;
    const name = card.image.url.slice('attachment://'.length),
      image = actual.embeds?.[i]?.image;
    if (!image) throw new Error('link card picture is missing');
    const attached = files.find((f) => f.filename === name);
    if (attached) {
      if (uploadedPath(attached.url) !== uploadedPath(image.url))
        throw new Error('embedded picture references a different attachment');
    } else
      files.push({ id: `embed-${i}`, filename: name, url: image.url, localURL: image.localURL });
  }
  return files;
}

export function exportMessage(message) {
  return {
    id: message.id,
    content: message.content,
    author: { username: message.author.name },
    attachments: array(message.attachments).map((a) => ({
      id: a.id,
      filename: a.fileName,
      size: a.fileSizeBytes,
      url: a.canonicalUrl || a.url,
      localURL: a.url,
    })),
    embeds: array(message.embeds).map((e) => {
      const image = e.image || array(e.images)[0];
      return {
        ...e,
        image: image ? { url: image.canonicalUrl || image.url, localURL: image.url } : undefined,
      };
    }),
  };
}
