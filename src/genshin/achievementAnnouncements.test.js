'use strict';

const assert = require('node:assert/strict');
const {
  recordTopNeverless, announceCurrentTopOnce, transferPayload,
} = require('./achievementHall');

function fakeGuild(guildId) {
  const posts = [];
  const saved = new Map();
  // Discord's Collection supports last(); a bare Map does not.
  saved.last = () => [...saved.values()].at(-1) || null;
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
        if (typeof id === 'object') return saved; // Fake Discord Collection exposes last()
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
  assert.equal(posts.length, 0, 'First startup Hall seed must not announce to the whole server');

  const transfer = await recordTopNeverless(guild, bob, { announce: true });
  assert.equal(transfer.changed, true);
  assert.equal(posts.length, 1);
  assert.match(posts[0].embeds[0].description, /1537111111111111111/);
  assert.match(posts[0].embeds[0].description, /1537222222222222222/);
  assert.doesNotMatch(posts[0].content, /@everyone/);
  assert.deepEqual(posts[0].allowedMentions, { parse: [], users: [bob.discordUserId] });
  const same = await recordTopNeverless(guild, bob, { announce: true });
  assert.equal(same.changed, false);
  assert.equal(posts.length, 1, 'Ordinary updates should not create repeat announcements');

  // Recreate Hall module state as if the bot restarted; the saved owner must
  // be restored without sending an announcement.
  delete require.cache[require.resolve('./achievementHall')];
  const restartedHall = require('./achievementHall');
  const rebootSync = await restartedHall.recordTopNeverless(guild, bob, { announce: true });
  assert.equal(rebootSync.changed, false);
  assert.equal(posts.length, 1, 'Restarted bot must not announce the same Top role again');

  await assert.rejects(() => announceCurrentTopOnce(guild, alice.discordUserId, 'once-20261129'));
  const replay = await announceCurrentTopOnce(guild, bob.discordUserId, 'once-20261129');
  assert.equal(replay.sent, true);
  assert.equal(posts.length, 2);
  assert.match(posts[1].embeds[0].footer.text, /Replay once-20261129/);
  assert.doesNotMatch(posts[1].content, /@everyone/);
  assert.ok([...saved.values()].some((message) => message.content.includes('NLHOFREPLAY1|')));
  const duplicate = await announceCurrentTopOnce(guild, bob.discordUserId, 'once-20261129');
  assert.equal(duplicate.alreadySent, true);
  assert.equal(posts.length, 2, 'Explicit manual replay must be idempotent');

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
  assert.equal(posts.length, 3);
  assert.equal(posts[2].embeds[0].fields.find((item) => item.name === 'Neverless').value,
    'تقييم الحساب قيد التحديث');
  assert.deepEqual(posts[2].allowedMentions, { parse: [], users: [alice.discordUserId] });


  // Exactly one winner mention, and never a ping for everyone or a role.
  const payload = transferPayload(guild, null, { userId: bob.discordUserId, score: 96 });
  assert.deepEqual(payload.allowedMentions, { parse: [], users: [bob.discordUserId] });
  assert.doesNotMatch(payload.content, /@everyone|@here/);
  assert.ok(posts.every((post) => !post.content.includes('@everyone') &&
    post.allowedMentions.parse.length === 0));

  // A bot restart must schedule only silent reconciliation, never an
  // automatic replay even when NEVERLESS_TOP_REANNOUNCE_TAG is configured.
  const { EventEmitter } = require('node:events');
  const { installAchievementHall } = require('./achievementHallRuntime');
  const bot = new EventEmitter();
  bot.guilds = { cache: new Map([[guild.id, guild]]) };
  const oldSetTimeout = global.setTimeout;
  const scheduled = [];
  try {
    global.setTimeout = (callback, delay) => {
      scheduled.push(delay);
      return { unref() {} };
    };
    installAchievementHall(bot);
    bot.emit('ready');
    assert.deepEqual(scheduled, [10000], 'Startup must only schedule silent Hall sync, not replay');
  } finally {
    global.setTimeout = oldSetTimeout;
  }
  console.log('Top Neverless transfer/no-everyone/restart silence tests passed');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
