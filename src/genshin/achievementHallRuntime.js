'use strict';

const {
  recordTopNeverless,
  announceCurrentTopOnce,
  handleHallOfFameMessage,
  handleNeverlessFlex,
  isHallCommand,
} = require('./achievementHall');
const { buildNeverlessLeaderboard, getCachedNeverlessLeaderboard, buildAccountScore } = require('./leaderboard');
const { getAllLinkedUsers } = require('./accountStore');

const NEVERLESS_ROLE = 'Top Neverless';
const syncTimers = new Map();
const replayTimers = new Map();
const REPLAY_TAG = String(process.env.NEVERLESS_TOP_REANNOUNCE_TAG || '').trim();
const GENERAL_CHAT_ID = process.env.TOP_NEVERLESS_ANNOUNCEMENT_CHANNEL_ID || '1537605789521543251';
let installed = false;

function stripBotMention(text, client) {
  const id = client?.user?.id;
  let value = String(text || '').trim();
  if (id) value = value.replace(new RegExp(`<@!?${id}>`, 'g'), ' ');
  return value.replace(/\s+/g, ' ').trim();
}

function hasBotMention(message, client) {
  const id = client?.user?.id;
  if (!id) return false;
  if (message.mentions?.users?.has?.(id)) return true;
  return new RegExp(`<@!?${id}>`).test(String(message.content || ''));
}

function isNeverlessFlexCommand(text) {
  const value = String(text || '').trim().replace(/\s+/g, ' ');
  return /^[-–—]\s*(?:flex|فلكس|فليكس)\s+neverless$/iu.test(value);
}

function isHallMentionCommand(message, client) {
  if (!hasBotMention(message, client)) return false;
  return isHallCommand(stripBotMention(message.content, client));
}

function isAchievementHallCommand(message, client) {
  return isNeverlessFlexCommand(message?.content) || isHallMentionCommand(message, client);
}

function roleMembershipChanged(oldMember, newMember) {
  const oldHas = oldMember?.roles?.cache?.some?.((role) => role.name === NEVERLESS_ROLE) || false;
  const newHas = newMember?.roles?.cache?.some?.((role) => role.name === NEVERLESS_ROLE) || false;
  return oldHas !== newHas;
}

async function topRoleHolder(guild) {
  const role = guild.roles.cache.find((item) => item.name === NEVERLESS_ROLE) || null;
  if (!role) return null;
  const cached = role.members.first?.() || [...role.members.values()][0] || null;
  if (cached) return cached;
  // Fetch only members who linked a Genshin UID. Fetching the entire guild
  // loads thousands of Discord Member objects into RAM and can OOM the bot.
  const linked = getAllLinkedUsers();
  for (let i = 0; i < linked.length; i += 8) {
    const batch = await Promise.all(linked.slice(i, i + 8).map((link) =>
      guild.members.fetch(String(link.discordUserId)).catch(() => null)));
    const holder = batch.find((member) => member?.roles?.cache?.has?.(role.id));
    if (holder) return holder;
  }
  return null;
}

async function boardRowForHolder(guild, userId) {
  let board = getCachedNeverlessLeaderboard(guild);
  let row = board?.rows?.find((item) => String(item.discordUserId) === String(userId)) || null;
  if (row) return row;
  board = await buildNeverlessLeaderboard(guild).catch((error) => {
    console.warn(`[genshin-hall] Could not refresh Neverless leaderboard: ${error.message}`);
    return null;
  });
  row = board?.rows?.find((item) => String(item.discordUserId) === String(userId)) || null;
  if (row) return row;

  // Last-resort reconciliation: if the role already moved, rate that holder
  // directly so Hall of Fame cannot remain stuck on the previous member.
  const link = getAllLinkedUsers().find((item) => String(item.discordUserId) === String(userId));
  if (!link) return null;
  const member = guild.members.cache.get(String(userId))
    || await guild.members.fetch(String(userId)).catch(() => null);
  const direct = await buildAccountScore({
    ...link,
    member,
    displayName: member?.displayName || member?.user?.globalName || member?.user?.username || String(userId),
  }, { forceRefresh: true }).catch((error) => {
    console.warn(`[genshin-hall] Could not rate current Top Neverless holder directly: ${error.message}`);
    return null;
  });
  return direct;
}

async function syncFromTopRole(guild, options = {}) {
  if (!guild?.id) return false;
  const holder = await topRoleHolder(guild);
  if (!holder) {
    await recordTopNeverless(guild, null, { announce: false });
    return true;
  }

  const row = await boardRowForHolder(guild, holder.id);
  if (!row) return false;
  await recordTopNeverless(guild, row, { announce: options.announce !== false });
  return true;
}

function scheduleRoleSync(guild, options = {}) {
  if (!guild?.id) return;
  const previous = syncTimers.get(guild.id);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    syncTimers.delete(guild.id);
    syncFromTopRole(guild, options).catch((error) => {
      console.warn(`[genshin-hall] Role sync failed in ${guild.name}: ${error.message}`);
    });
  }, Number.isFinite(options.delay) ? Math.max(0, options.delay) : 2500);
  timer.unref?.();
  syncTimers.set(guild.id, timer);
}

async function runOneTimeAnnouncementReplay(guild, tag = REPLAY_TAG) {
  if (!tag || !guild?.id) return false;
  const target = guild.channels.cache.get(GENERAL_CHAT_ID)
    || await guild.channels.fetch(GENERAL_CHAT_ID).catch(() => null);
  if (!target || target.guild?.id !== guild.id) return false;
  const holder = await topRoleHolder(guild);
  if (!holder?.id) throw new Error('Top Neverless role has no verified current holder');
  // Synchronize the Hall record without a second public message.
  const synced = await syncFromTopRole(guild, { announce: false });
  if (!synced) console.warn('[genshin-hall] Live role-to-Hall score sync not ready; checking the verified Discord Top role directly.');
  const result = await announceCurrentTopOnce(guild, holder.id, tag, { allowVerifiedRoleFallback: true });
  console.log('[genshin-hall] One-time requested announcement replay result: guild=' + guild.id
    + ' holder=' + holder.id + ' sent=' + Boolean(result.sent));
  return Boolean(result.sent);
}

function scheduleOneTimeReplay(guild, attempt = 0) {
  if (!REPLAY_TAG || !guild?.id || replayTimers.has(guild.id)) return;
  const delay = attempt ? 45_000 : 35_000;
  const timer = setTimeout(() => {
    replayTimers.delete(guild.id);
    runOneTimeAnnouncementReplay(guild).catch((error) => {
      console.error('[genshin-hall] Requested Top Neverless replay failed (attempt '
        + (attempt + 1) + '):', error.message);
      if (attempt < 2) scheduleOneTimeReplay(guild, attempt + 1);
    });
  }, delay);
  timer.unref?.();
  replayTimers.set(guild.id, timer);
}

function hallMessageProxy(message, client) {
  const clean = stripBotMention(message.content, client);
  const channel = new Proxy(message.channel, {
    get(target, prop) {
      if (prop === 'send') return (payload) => message.reply({
        ...(typeof payload === 'string' ? { content: payload } : payload),
        allowedMentions: {
          ...((typeof payload === 'object' && payload?.allowedMentions) || {}),
          repliedUser: false,
        },
      });
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return new Proxy(message, {
    get(target, prop) {
      if (prop === 'content') return clean;
      if (prop === 'channel') return channel;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function language(text) {
  return /[\u0600-\u06ff]/u.test(String(text || '')) ? 'ar' : 'en';
}

function installAchievementHall(client) {
  if (installed) return;
  installed = true;

  client.once('ready', () => {
    for (const guild of client.guilds.cache.values()) {
      // Reconcile after restart. recordTopNeverless only announces when the persisted
      // holder actually differs, so a normal restart stays silent while a missed
      // transfer is repaired and announced automatically.
      scheduleRoleSync(guild, { delay: 10_000, announce: true });
      scheduleOneTimeReplay(guild);
    }
  });

  client.on('guildCreate', (guild) => {
    scheduleRoleSync(guild, { delay: 15_000, announce: false });
    scheduleOneTimeReplay(guild);
  });

  client.on('guildMemberUpdate', (oldMember, newMember) => {
    if (!roleMembershipChanged(oldMember, newMember)) return;
    // Achievement transfer removes the old owner and then adds the new owner. Debounce both events.
    scheduleRoleSync(newMember.guild, { delay: 2500, announce: true });
  });

  client.on('messageCreate', (message) => {
    if (!message?.guildId || message.author?.bot) return;

    if (isNeverlessFlexCommand(message.content)) {
      handleNeverlessFlex(message, language(message.content)).catch((error) => {
        console.error('[genshin-hall] Neverless flex failed:', error);
        message.reply({ content: 'صار خطأ أثناء تجهيز Top Neverless.', allowedMentions: { repliedUser: false } }).catch(() => {});
      });
      return;
    }

    if (isHallMentionCommand(message, client)) {
      handleHallOfFameMessage(hallMessageProxy(message, client)).catch((error) => {
        console.error('[genshin-hall] Hall of Fame failed:', error);
        message.reply({ content: 'صار خطأ أثناء قراءة قاعة الأبطال.', allowedMentions: { repliedUser: false } }).catch(() => {});
      });
    }
  });
}

module.exports = {
  installAchievementHall,
  isNeverlessFlexCommand,
  isHallMentionCommand,
  isAchievementHallCommand,
  roleMembershipChanged,
  stripBotMention,
  runOneTimeAnnouncementReplay,
};
