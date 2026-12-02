export function destinationKey(info) {
  if (!/^\d+$/.test(String(info.guild_id)) || !/^\d+$/.test(String(info.channel_id)))
    throw new Error('Discord did not return a valid destination channel.');
  return `${info.guild_id}:${info.channel_id}`;
}

function channelName(value) {
  const name = String(value || '')
    .trim()
    .replace(/^#+/, '')
    .trim();
  if (!name || [...name].length > 100 || /[\x00-\x1f\x7f]|https?:|\/api\/.*webhooks\//i.test(name))
    throw new Error('Enter a channel name, or an invite to that destination channel.');
  return name;
}

export async function resolveDestinationLabel(info, input, saved = {}, fetcher = fetch) {
  const key = destinationKey(info),
    value = String(input || '').trim();
  if (!value) {
    const cached = saved[key];
    if (
      !cached ||
      cached.guildId !== String(info.guild_id) ||
      cached.channelId !== String(info.channel_id)
    )
      return null;
    return { ...cached, channelName: channelName(cached.channelName) };
  }
  let name,
    guildName = null,
    source = 'entered';
  if (/https?:|discord\.gg\//i.test(value)) {
    let url;
    try {
      url = new URL(/^discord\.gg\//i.test(value) ? `https://${value}` : value);
    } catch {
      throw new Error('Enter a valid Discord channel invite.');
    }
    const pattern =
      url.hostname === 'discord.gg'
        ? /^\/([a-z0-9-]+)\/?$/i
        : ['discord.com', 'www.discord.com'].includes(url.hostname)
          ? /^\/invite\/([a-z0-9-]+)\/?$/i
          : null;
    const code = pattern?.exec(url.pathname)?.[1];
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !code
    )
      throw new Error('Use a discord.gg invite or enter the channel name.');
    const response = await fetcher(`https://discord.com/api/v10/invites/${code}`, {
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok)
      throw new Error(
        `Channel invite lookup returned HTTP ${response.status}. Use an active invite or enter the channel name.`,
      );
    const invite = await response.json();
    if (
      String(invite.channel?.id) !== String(info.channel_id) ||
      String(invite.guild?.id) !== String(info.guild_id)
    )
      throw new Error('That invite points to a different channel or server than the webhook.');
    name = channelName(invite.channel?.name);
    guildName = String(invite.guild.name || '') || null;
    source = 'invite';
  } else name = channelName(value);
  return {
    guildId: String(info.guild_id),
    channelId: String(info.channel_id),
    channelName: name,
    guildName,
    source,
    updatedAt: new Date().toISOString(),
  };
}
