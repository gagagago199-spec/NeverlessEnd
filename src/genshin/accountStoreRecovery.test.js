'use strict';

const assert = require('node:assert/strict');
const { fetchDiscordUidRecords, getAllLinkedUsers } = require('./accountStore');

async function main() {
  const userId = '1511234567890123456';
  const botId = '1511234567890123457';
  assert.ok(Array.isArray(getAllLinkedUsers()));

  // UID records can predate 5,000 unrelated messages in neverless-data.
  const history = Array.from({ length: 5210 }, (_, index) => {
    const n = 5210 - index;
    return {
      id: String(n),
      author: { id: botId },
      content: n === 1
        ? 'NLUID1|' + userId + '|700123456|2026-11-25T00:00:00Z|1'
        : 'NLHOF1|other|data',
      createdTimestamp: n * 1000,
    };
  });
  let calls = 0;
  const channel = {
    messages: { async fetch({ limit, before }) {
      calls++;
      const offset = before ? history.findIndex((message) => message.id === before) + 1 : 0;
      const page = new Map(history.slice(offset, offset + limit).map((message) => [message.id, message]));
      page.last = () => [...page.values()].at(-1) || null;
      return page;
    } },
  };
  const { remote, ids } = await fetchDiscordUidRecords(channel, botId);
  assert.ok(calls > 50, 'UID recovery must scan past the old 5,000 message limit');
  assert.equal(remote[userId].uid, '700123456');
  assert.equal(remote[userId].uidLocked, true);
  assert.equal(ids.get(userId), '1');

  // Never interpret an interrupted Discord page load as a clean empty store.
  let count = 0;
  const failingChannel = { messages: { async fetch() {
    count++;
    if (count === 2) throw new Error('Discord temporarily unavailable');
    const page = new Map([['1', { id: '1', author: { id: botId }, content: 'not a uid record' }]]);
    page.last = () => ({ id: '1' });
    for (let i = 2; i <= 100; i++) page.set(String(i), { id: String(i), author: { id: botId }, content: 'other' });
    return page;
  } } };
  await assert.rejects(() => fetchDiscordUidRecords(failingChannel, botId),
    /Discord temporarily unavailable/);
  console.log('Genshin UID persistence recovery tests passed');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
