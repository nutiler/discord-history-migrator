import test from 'node:test';
import assert from 'node:assert/strict';
import { filterAnnouncements, isAnnouncement } from '../announcement-filter.mjs';

function post(id, { feed = false, day = 0, ...overrides } = {}) {
  return {
    id: String(id),
    timestamp: new Date(Date.UTC(2023, 0, 1 + day)).toISOString(),
    content: `Post ${id}`,
    author: {
      id: feed ? '9' : '8',
      isBot: feed,
      name: feed ? 'Warcraft #announcements' : 'Member',
    },
    reactions: [],
    ...overrides,
  };
}
function source(messages) {
  return { channel: { id: '2' }, messages };
}

test('omits only unengaged consecutive announcement runs and retains human, isolated, and unknown bot posts', () => {
  const messages = [
    post(1),
    post(2, { feed: true }),
    post(3, { feed: true }),
    post(4, { day: 7 }),
    post(5, { feed: true, day: 8 }),
    post(6, { day: 10 }),
    post(7, { author: { id: '5', isBot: true, name: 'Dandebot' } }),
  ];
  const result = filterAnnouncements(source(messages));
  assert.deepEqual(
    result.omitted.map((m) => m.id),
    ['2', '3'],
  );
  assert.deepEqual(
    result.messages.map((m) => m.id),
    ['1', '4', '5', '6', '7'],
  );
  assert.equal(messages.length, 7);
  assert.equal(result.retained[0].runLength, 1);
  assert.equal(
    isAnnouncement(post(8, { author: { isBot: false, name: 'Member #announcements' } }), '2'),
    false,
  );
  assert.equal(isAnnouncement(post(8, { feed: true, interaction: { id: 'command' } }), '2'), false);
  assert.equal(
    isAnnouncement(
      post(8, {
        author: { isBot: true, name: 'World of Warcraft' },
        reference: { messageId: '50', channelId: '3' },
      }),
      '2',
    ),
    true,
  );
});

test('reactions, pins, known thread activity, and human replies protect individual announcements within a run', () => {
  const messages = [
    post(1, { feed: true }),
    post(2, { feed: true, reactions: [{ count: 1 }] }),
    post(3, { feed: true, isPinned: true }),
    post(4, { feed: true, thread: { messageCount: 2 } }),
    post(5, { feed: true }),
    post(6, { feed: true, reactions: [{ count: 0 }] }),
    post(7, { day: 30, reference: { messageId: '5' } }),
  ];
  const result = filterAnnouncements(source(messages));
  assert.deepEqual(
    result.omitted.map((m) => m.id),
    ['1', '6'],
  );
  assert.deepEqual(
    result.retained.map((m) => m.id),
    ['2', '3', '4', '5'],
  );
});

test('nearby ordinary discussion protects the latest post, while unrelated chat weeks later does not', () => {
  const messages = [
    post(1, { feed: true }),
    post(2, { feed: true }),
    post(3),
    post(4, { feed: true, day: 1 }),
    post(5, { feed: true, day: 1 }),
    post(6, { day: 7 }),
  ];
  const result = filterAnnouncements(source(messages));
  assert.deepEqual(
    result.retained.map((m) => m.id),
    ['2'],
  );
  assert.deepEqual(
    result.omitted.map((m) => m.id),
    ['1', '4', '5'],
  );
});

test('reply chains, original crosspost references, and Discord message links protect older announcements', () => {
  const messages = [
    post(1, { feed: true, reference: { messageId: '100', channelId: '3' } }),
    post(2, { feed: true }),
    post(3, { day: 30, author: { isBot: true, name: 'Other bot' }, reference: { messageId: '1' } }),
    post(4, { day: 30, reference: { messageId: '3' } }),
    post(5, { feed: true, day: 31 }),
    post(6, { feed: true, day: 31 }),
    post(7, { day: 60, content: 'Look at https://discord.com/channels/1/2/5' }),
    post(8, { day: 60, reference: { messageId: '100' } }),
  ];
  const result = filterAnnouncements(source(messages));
  assert.deepEqual(
    result.retained.map((m) => m.id),
    ['1', '5'],
  );
  assert.deepEqual(
    result.omitted.map((m) => m.id),
    ['2', '6'],
  );
});
