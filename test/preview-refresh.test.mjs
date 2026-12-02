import test from 'node:test';
import assert from 'node:assert/strict';
import { refreshTwitchPreview } from '../preview-refresh.mjs';

const imageURL =
  'https://static-cdn.jtvnw.net/jtv_user_pictures/current-avatar-profile_image-300x300.png';
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const htmlResponse = (html) => new Response(html, { headers: { 'content-type': 'text/html' } });

test('refresh reads only public channel metadata and an approved Twitch profile image', async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push({ url, redirect: options.redirect });
    return url === imageURL
      ? new Response(png, { headers: { 'content-type': 'image/png' } })
      : htmlResponse(`<meta content='${imageURL}' property='og:image'>`);
  };
  const result = await refreshTwitchPreview('https://twitch.tv/some_user?tracking=1', fetcher);
  assert.equal(result.page, 'https://www.twitch.tv/some_user');
  assert.equal(result.url, imageURL);
  assert.deepEqual(result.bytes, png);
  assert.deepEqual(
    calls.map((c) => c.url),
    ['https://www.twitch.tv/some_user', imageURL],
  );
  assert.ok(calls.every((c) => c.redirect === 'error'));
});

test('exported links and hostile metadata cannot redirect refreshes to arbitrary hosts or credentials', async () => {
  const forbidden = async () => {
    throw new Error('Must not fetch');
  };
  for (const url of [
    'http://www.twitch.tv/name',
    'https://twitch.tv.evil.test/name',
    'https://www.twitch.tv:444/name',
    'https://x:y@www.twitch.tv/name',
    'https://www.twitch.tv/videos/1',
    'https://localhost/name',
  ])
    assert.equal(await refreshTwitchPreview(url, forbidden), null);
  for (const url of [
    'https://127.0.0.1/image.png',
    'https://static-cdn.jtvnw.net.evil.test/jtv_user_pictures/a-profile_image-300x300.png',
    'https://static-cdn.jtvnw.net/other/image.png',
    'https://user:secret@static-cdn.jtvnw.net/jtv_user_pictures/a-profile_image-300x300.png',
  ]) {
    let calls = 0;
    const result = await refreshTwitchPreview('https://www.twitch.tv/name', async () => {
      calls++;
      return htmlResponse(`<meta property="og:image" content="${url}">`);
    });
    assert.equal(result, null);
    assert.equal(calls, 1);
  }
});

test('refresh bounds downloads and rejects redirects, wrong media types, and non-image bytes', async () => {
  const page = `<meta name="twitter:image" content="${imageURL}">`;
  const fetcher = (image) => async (url) => (url === imageURL ? image() : htmlResponse(page));
  await assert.rejects(
    refreshTwitchPreview(
      'https://www.twitch.tv/name',
      fetcher(
        () =>
          new Response(png, { headers: { 'content-type': 'image/png', 'content-length': '1000' } }),
      ),
      100,
    ),
    /download limit/,
  );
  await assert.rejects(
    refreshTwitchPreview(
      'https://www.twitch.tv/name',
      fetcher(() => new Response(png, { headers: { 'content-type': 'image/png' } })),
      5,
    ),
    /download limit/,
  );
  await assert.rejects(
    refreshTwitchPreview(
      'https://www.twitch.tv/name',
      fetcher(() => new Response('html', { headers: { 'content-type': 'text/html' } })),
    ),
    /supported image/,
  );
  await assert.rejects(
    refreshTwitchPreview(
      'https://www.twitch.tv/name',
      fetcher(() => new Response('html', { headers: { 'content-type': 'image/png' } })),
    ),
    /invalid image/,
  );
  await assert.rejects(
    refreshTwitchPreview(
      'https://www.twitch.tv/name',
      async () => new Response('', { status: 302, headers: { 'content-type': 'text/html' } }),
    ),
    /HTTP 302/,
  );
});
