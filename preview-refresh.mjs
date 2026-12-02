// Public Twitch metadata only. Exported page URLs cannot choose arbitrary
// hosts, credentials, redirects, paths, or executable content.
function channelPage(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      !['twitch.tv', 'www.twitch.tv'].includes(url.hostname) ||
      url.port ||
      url.username ||
      url.password ||
      !/^\/[a-z0-9_]{1,25}\/?$/i.test(url.pathname)
    )
      return null;
    return `https://www.twitch.tv/${url.pathname.split('/')[1]}`;
  } catch {
    return null;
  }
}

function profileImage(value) {
  try {
    const url = new URL(value.replaceAll('&amp;', '&'));
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'static-cdn.jtvnw.net' ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/jtv_user_pictures\/[a-z0-9_-]+-profile_image-\d+x\d+\.(?:png|jpe?g|webp)$/i.test(
        url.pathname,
      )
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}

async function readLimited(response, limit) {
  if (!response.ok) throw new Error(`Preview refresh returned HTTP ${response.status}.`);
  if (Number(response.headers.get('content-length')) > limit)
    throw new Error('Preview refresh exceeds the download limit.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > limit) throw new Error('Preview refresh exceeds the download limit.');
    chunks.push(Buffer.from(chunk));
  }
  if (!size) throw new Error('Preview refresh returned an empty file.');
  return Buffer.concat(chunks);
}

export async function refreshTwitchPreview(
  value,
  fetcher = fetch,
  maxImageBytes = 25 * 1024 * 1024,
) {
  const page = channelPage(value);
  if (!page) return null;
  const options = { redirect: 'error', signal: AbortSignal.timeout(20_000) };
  const response = await fetcher(page, options);
  if (!response.headers.get('content-type')?.toLowerCase().includes('text/html'))
    throw new Error('Preview refresh did not return a web page.');
  const html = (await readLimited(response, 2 * 1024 * 1024)).toString('utf8');
  let url = null;
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const attributes = Object.fromEntries(
      [...tag.matchAll(/([a-z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi)].map(
        (match) => [match[1].toLowerCase(), match[2] ?? match[3] ?? match[4]],
      ),
    );
    if (
      ['og:image', 'twitter:image'].includes(
        (attributes.property || attributes.name || '').toLowerCase(),
      )
    )
      url ||= profileImage(attributes.content || '');
  }
  if (!url) return null;
  const image = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!/^image\/(?:png|jpeg|webp)(?:;|$)/i.test(image.headers.get('content-type') || ''))
    throw new Error('Preview refresh did not return a supported image.');
  const bytes = await readLimited(image, maxImageBytes);
  const png = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const webp =
    bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
  if (!png && !jpeg && !webp) throw new Error('Preview refresh returned invalid image data.');
  return { page, url, bytes };
}
