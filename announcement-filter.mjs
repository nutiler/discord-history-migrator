const DAY = 24 * 60 * 60 * 1000;
const array = (value) => (Array.isArray(value) ? value : []);
const human = (message) => message.author?.isBot === false;

// Followed Discord announcement channels carry an external message reference.
// Other bots require a feed-like channel name; being a bot alone is insufficient.
export function isAnnouncement(message, channelId) {
  if (message.author?.isBot !== true || message.interaction || message.interactionMetadata)
    return false;
  const external =
    message.reference?.messageId &&
    message.reference.channelId &&
    String(message.reference.channelId) !== String(channelId);
  const name = `${message.author.name || ''} ${message.author.nickname || ''}`;
  return !!external || /#[^\s]*(?:announcements?|news|updates?|patch)[^\s]*/i.test(name);
}

const title = (message) =>
  String(
    message.content ||
      array(message.embeds).find((e) => e.title)?.title ||
      '[Announcement with media]',
  )
    .split('\n')
    .map((line) => line.replace(/^[#*\s]+|[*\s]+$/g, ''))
    .find((line) => line && !line.startsWith('@'))
    ?.slice(0, 180) || '[Announcement with media]';

export function filterAnnouncements(source) {
  const messages = source.messages,
    candidates = new Set(
      messages.filter((m) => isAnnouncement(m, source.channel.id)).map((m) => m.id),
    );
  const byId = new Map(messages.map((m) => [m.id, m]));
  const reasons = new Map(),
    runs = new Map();
  const protect = (id, reason) => {
    if (!candidates.has(id)) return;
    if (!reasons.has(id)) reasons.set(id, new Set());
    reasons.get(id).add(reason);
  };
  let run = [];
  const finish = () => {
    for (const m of run) runs.set(m.id, run.length);
    run = [];
  };
  for (const message of messages) {
    if (candidates.has(message.id)) run.push(message);
    else finish();
    if (array(message.reactions).some((r) => Number(r.count) > 0))
      protect(message.id, 'Has reactions');
    if (message.isPinned) protect(message.id, 'Originally pinned');
    if (
      Number(message.thread?.messageCount || message.threadMessageCount || message.replyCount) > 0
    )
      protect(message.id, 'Has recorded thread activity');
  }
  finish();

  // Traverse actual reply chains, including bot replies between a human and a
  // feed post. An unrelated bot reference is not itself engagement.
  const aliases = new Map();
  for (const message of messages.filter((m) => candidates.has(m.id))) {
    const parent = message.reference?.messageId;
    if (parent && !byId.has(parent))
      aliases.set(parent, [...(aliases.get(parent) || []), message.id]);
  }
  for (const message of messages.filter(human)) {
    const roots = [
      message.reference?.messageId,
      ...[
        ...String(message.content || '').matchAll(
          /https?:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/channels\/\d+\/\d+\/(\d+)/g,
        ),
      ].map((match) => match[1]),
    ];
    for (const root of roots) {
      const visited = new Set();
      let parent = root;
      while (parent && !visited.has(parent)) {
        visited.add(parent);
        protect(parent, 'Has a human reply or message link');
        for (const alias of aliases.get(parent) || [])
          protect(alias, 'Has a human reply to the original announcement');
        parent = byId.get(parent)?.reference?.messageId;
      }
    }
  }

  // Discord exports cannot prove that adjacent ordinary chat is about a post.
  // Conservatively retain the nearest announcement followed by human activity
  // within a day; explicit replies are retained regardless of their age.
  let preceding = null;
  for (const message of messages) {
    if (candidates.has(message.id)) preceding = message;
    else if (human(message) && preceding) {
      const age = Date.parse(message.timestamp) - Date.parse(preceding.timestamp);
      if (age >= 0 && age <= DAY)
        protect(preceding.id, 'Followed by human discussion within 24 hours');
    }
  }

  const omitted = [],
    retained = [];
  for (const [index, message] of messages.entries()) {
    if (!candidates.has(message.id)) continue;
    const row = {
      id: message.id,
      row: index + 1,
      timestamp: message.timestamp,
      author: message.author.nickname || message.author.name,
      title: title(message),
      runLength: runs.get(message.id),
    };
    const protectedBy = [...(reasons.get(message.id) || [])];
    if (row.runLength >= 2 && !protectedBy.length)
      omitted.push({ ...row, reason: 'Unattended announcement in a consecutive feed run' });
    else
      retained.push({
        ...row,
        reasons: protectedBy.length
          ? protectedBy
          : ['Isolated announcement; no consecutive feed run'],
      });
  }
  const omittedIds = new Set(omitted.map((m) => m.id));
  return {
    version: 1,
    enabled: true,
    minimumRun: 2,
    discussionHours: 24,
    omitted,
    retained,
    messages: messages.filter((m) => !omittedIds.has(m.id)),
  };
}
