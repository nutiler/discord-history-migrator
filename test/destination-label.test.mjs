import test from 'node:test';
import assert from 'node:assert/strict';
import { destinationKey, resolveDestinationLabel } from '../destination-label.mjs';

const info = { id: '10', guild_id: '3', channel_id: '4', name: 'Captain Hook' };
test('entered channel names are remembered against the exact destination, separately from the webhook name', async () => {
  const label = await resolveDestinationLabel(info, ' #📱┃socials ');
  assert.equal(label.channelName, '📱┃socials');
  assert.equal(label.source, 'entered');
  const saved = { [destinationKey(info)]: label };
  assert.equal((await resolveDestinationLabel(info, '', saved)).channelName, '📱┃socials');
  assert.equal(await resolveDestinationLabel({ ...info, channel_id: '5' }, '', saved), null);
  assert.equal(await resolveDestinationLabel(info, ''), null);
});
test('a channel invite resolves a name only when both channel and guild match the verified webhook', async () => {
  const fetcher = async (url, options) => {
    assert.equal(url, 'https://discord.com/api/v10/invites/private-code');
    assert.equal(options.redirect, 'error');
    return Response.json({
      guild: { id: '3', name: 'New guild' },
      channel: { id: '4', name: '📱┃socials' },
    });
  };
  const label = await resolveDestinationLabel(info, 'https://discord.gg/private-code', {}, fetcher);
  assert.equal(label.channelName, '📱┃socials');
  assert.equal(label.source, 'invite');
  assert.equal(label.guildName, 'New guild');
  assert.ok(!JSON.stringify(label).includes('private-code'));
  await assert.rejects(
    resolveDestinationLabel(
      { ...info, channel_id: '8' },
      'https://discord.gg/private-code',
      {},
      fetcher,
    ),
    /different channel or server/,
  );
  await assert.rejects(
    resolveDestinationLabel(
      { ...info, guild_id: '8' },
      'https://discord.gg/private-code',
      {},
      fetcher,
    ),
    /different channel or server/,
  );
});
test('label lookup rejects webhook secrets and arbitrary URL targets without fetching or storing them', async () => {
  const forbidden = async () => {
    throw new Error('Must not fetch');
  };
  for (const value of [
    'https://discord.com/api/webhooks/1/secret',
    'https://discord.gg.evil.test/code',
    'http://discord.gg/code',
    'https://user:secret@discord.gg/code',
    'https://discord.gg:444/code',
    'https://discord.gg/code?token=secret',
    'one\ntwo',
  ])
    await assert.rejects(resolveDestinationLabel(info, value, {}, forbidden));
});
