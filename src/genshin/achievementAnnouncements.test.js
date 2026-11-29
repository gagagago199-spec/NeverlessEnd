'use strict';

const assert = require('node:assert/strict');
const {
  recordTopNeverless, announceCurrentTopOnce, transferPayload,
} = require('./achievementHall');

function fakeGuild(guildId) {
  const posts = [];
  const saved = new Map();
  const generalId = '1537605789521543251';
  const main = {
    id: generalId, guild: null,
    isSendable() { return true; },
    messages: { async fetch() { return new Map(posts.map((value) => [value.id, value])); } },
    async send(payload) {
      const message = {
        id: String(1538000000000000000n + BigInt(posts.length + 1)),
        author: { id: '1538222222222222222' },
        content: payload.content,
        embeds: payload.embeds.map((entry) => entry.toJSON ? entry.toJSON() : entry),
        allowedMentions: payload.allowedMentions,
      };
      posts.push(message);
      return message;
    },
  };
  const storage = {
    name: 'neverless-data',
    isTextBased() { return true; },
    messages: {
      async fetch(id) {
        if (typeof id === 'object') return new Map(saved);
        return saved.get(id) || null;
      },
    },
    async send(content) {
      const id = String(1538333333333333333n + BigInt(saved.size + 1));
      const message = { id, content, author: { id: '1538222222222222222' }, async edit(value) {
        this.content = value;
        return this;
      } };
      saved.set(id, message);
      return message;
    },
  };
  const channelCache = new Map([[generalId, main], ['storage', storage]]);
  channelCache.find = (predicate) => [...channelCache.values()].find(predicate) || null;
  const roleCache = new Map();
  roleCache.find = (predicate) => [...roleCache.values()].find(predicate) || null;
  const guild = {
    id: guildId, client: { user: { id: '1538222222222222222' } },
    channels: { cache: channelCache, async fetch(id) { return channelCache.get(id) || null; } },
    roles: { cache: roleCache },
    members: {
      me: { id: '1538222222222222222', permissionsIn() { return { has() { return true; } }; } },
    },
  };
  main.guild = guild;
  return { guild, posts, saved };
}

async function main() {
  const { guild, posts, saved } = fakeGuild('1537000000000000001');
  const alice = {
    discordUserId: '1537111111111111111', accountScore: 91, averageBuild: 90,
    topBuilds: [{ name: 'Skirk', score: 95 }],
  };
  const bob = {
    discordUserId: '1537222222222222222', accountScore: 96, averageBuild: 94,
    topBuilds: [{ name: 'Mavuika', score: 98 }],
  };
  const first = await recordTopNeverless(guild, alice, { announce: true });
  assert.equal(first.seeded, true);
  assert.equal(posts.length, 1, 'First winner must be announced even without a previous winner');
  assert.equal(posts[0].allowedMentions.parse[0], 'everyone');
  assert.match(posts[0].content, /@everyone/);
  assert.match(posts[0].embeds[0].description, /1537111111111111111/);
  assert.doesNotMatch(JSON.stringify(posts[0].embeds[0]), /صاحب الرتبة السابق/);

  const transfer = await recordTopNeverless(guild, bob, { announce: true });
  assert.equal(transfer.changed, true);
  assert.equal(posts.length, 2);
  assert.match(posts[1].embeds[0].description, /1537111111111111111/);
  assert.match(posts[1].embeds[0].description, /1537222222222222222/);
  const same = await recordTopNeverless(guild, bob, { announce: true });
  assert.equal(same.changed, false);
  assert.equal(posts.length, 2, 'Ordinary updates should not create repeat announcements');

  await assert.rejects(() => announceCurrentTopOnce(guild, alice.discordUserId, 'once-20261129'));
  const replay = await announceCurrentTopOnce(guild, bob.discordUserId, 'once-20261129');
  assert.equal(replay.sent, true);
  assert.equal(posts.length, 3);
  assert.match(posts[2].embeds[0].footer.text, /Replay once-20261129/);
  assert.ok([...saved.values()].some((message) => message.content.includes('NLHOFREPLAY1|')));
  const duplicate = await announceCurrentTopOnce(guild, bob.discordUserId, 'once-20261129');
  assert.equal(duplicate.alreadySent, true);
  assert.equal(posts.length, 3, 'Restart/retry must not ping @everyone twice');

  // Sometimes a member receives the Top role while Enka/Akasha scores have not
  // finished syncing. The owner-requested replay can use a verified role owner
  // without inventing a percentage; it must still reject unverified users.
  await assert.rejects(() => announceCurrentTopOnce(guild, alice.discordUserId,
    'once-20261129-role-repair', { allowVerifiedRoleFallback: true }));
  guild.roles.cache.set('top', {
    name: 'Top Neverless',
    members: new Map([[alice.discordUserId, { id: alice.discordUserId }]]),
  });
  const verifiedRole = await announceCurrentTopOnce(guild, alice.discordUserId,
    'once-20261129-role-repair', { allowVerifiedRoleFallback: true });
  assert.equal(verifiedRole.sent, true);
  assert.equal(posts.length, 4);
  assert.equal(posts[3].embeds[0].fields.find((item) => item.name === 'Neverless').value,
    'تقييم الحساب قيد التحديث');
  assert.equal(posts[3].allowedMentions.parse[0], 'everyone');


  // Ensure every new public notice includes the exact Discord ping permissions.
  const payload = transferPayload(guild, null, { userId: bob.discordUserId, score: 96 });
  assert.deepEqual(payload.allowedMentions, { parse: ['everyone'], users: [bob.discordUserId] });
  console.log('Top Neverless first-winner, transfer and one-time @everyone replay tests passed');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
