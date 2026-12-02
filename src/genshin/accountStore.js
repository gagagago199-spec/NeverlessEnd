'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ChannelType, PermissionFlagsBits } = require('discord.js');
const { DATA_DIR } = require('../store');

const FILE = path.join(DATA_DIR, 'genshin-users.json');
const DATA_CHANNEL_NAME = 'neverless-data';
const RECORD_PREFIX = 'NLUID1|';
const MAX_SCAN_MESSAGES = 20000; // Old UID records may be beyond 5,000 shared data messages.

let state = { users: {} };
let writeQueue = Promise.resolve();
let discordChannel = null;
let recordMessageIds = new Map();
let readyPromise = Promise.resolve();
let recoveryContext = null;
let lastInitAttempt = 0;
let lastInitFailed = false;

function ensureLoaded() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(FILE)) {
    fs.writeFileSync(FILE, JSON.stringify(state, null, 2));
    return;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.users) state = parsed;
  } catch (error) {
    console.error('[genshin-store] Failed to read user links:', error);
  }
}

ensureLoaded();

function writeLocal() {
  const snapshot = JSON.stringify(state, null, 2);
  writeQueue = writeQueue.then(() => fs.promises.writeFile(FILE, snapshot));
  return writeQueue;
}

function parseRecord(content) {
  const value = String(content || '').trim();
  if (!value.startsWith(RECORD_PREFIX)) return null;
  const [, discordUserId, uid, updatedAt, rawLocked] = value.split('|');
  if (!/^\d{15,22}$/.test(discordUserId || '') || !/^\d{9,10}$/.test(uid || '')) return null;
  return {
    discordUserId,
    uid,
    updatedAt: updatedAt || null,
    uidLocked: rawLocked === '1' || rawLocked === 'true' || rawLocked === 'locked',
  };
}

function recordContent(discordUserId, uid, updatedAt, uidLocked = false) {
  return `${RECORD_PREFIX}${discordUserId}|${uid}|${updatedAt || new Date().toISOString()}|${uidLocked ? '1' : '0'}`;
}

async function fetchDiscordUidRecords(channel, botUserId) {
  // The private channel holds activity, Hall, lobby and news records too.
  // Do not keep thousands of unrelated messages in memory or mistake a
  // Discord API failure for an empty source of truth.
  const remote = {};
  const ids = new Map();
  let scanned = 0;
  let before;
  while (scanned < MAX_SCAN_MESSAGES) {
    const batch = await channel.messages.fetch({
      limit: 100, ...(before ? { before } : {}),
    });
    if (!batch?.size) break;
    scanned += batch.size;
    for (const message of batch.values()) {
      if (message.author?.id !== botUserId) continue;
      const parsed = parseRecord(message.content);
      if (!parsed) continue;
      const previous = remote[parsed.discordUserId];
      const currentTime = Date.parse(parsed.updatedAt || '') || Number(message.createdTimestamp) || 0;
      const previousTime = Date.parse(previous?.updatedAt || '') || previous?.createdTimestamp || 0;
      if (!previous || currentTime >= previousTime) {
        remote[parsed.discordUserId] = {
          uid: parsed.uid,
          uidLocked: Boolean(parsed.uidLocked),
          updatedAt: parsed.updatedAt || new Date(message.createdTimestamp || Date.now()).toISOString(),
          createdTimestamp: Number(message.createdTimestamp) || 0,
        };
        ids.set(parsed.discordUserId, message.id);
      }
    }
    if (batch.size < 100) break;
    before = batch.last?.()?.id || [...batch.values()].at(-1)?.id;
    if (!before) break;
  }
  if (scanned >= MAX_SCAN_MESSAGES) {
    console.warn('[genshin-store] UID history reached the scan limit; records older than the window may still exist.');
  }
  console.log('[genshin-store] Read ' + scanned + ' private data messages; found ' +
    Object.keys(remote).length + ' persisted UID links.');
  return { remote, ids };
}

async function ensureDataChannel(client, genshinChannelId) {
  const genshinChannel = client.channels.cache.get(genshinChannelId)
    || await client.channels.fetch(genshinChannelId).catch(() => null);
  let guild = genshinChannel?.guild || null;
  if (!guild) {
    // Never lose access to existing persistent UID records merely because
    // the original Genshin discussion channel was renamed or deleted.
    const candidates = [...(client.guilds?.cache?.values() || [])];
    const withStorage = candidates.filter((row) =>
      row.channels.cache.some((channel) => channel.name === DATA_CHANNEL_NAME));
    if (withStorage.length === 1) guild = withStorage[0];
    else if (candidates.length === 1) guild = candidates[0];
  }
  if (!guild) throw new Error('GENSHIN_GUILD_NOT_FOUND');

  let channel = guild.channels.cache.find((item) => item.type === ChannelType.GuildText && item.name === DATA_CHANNEL_NAME) || null;
  if (!channel) {
    // Channel caching may be incomplete immediately after reconnect.
    await guild.channels.fetch().catch(() => null);
    channel = guild.channels.cache.find((item) =>
      item.type === ChannelType.GuildText && item.name === DATA_CHANNEL_NAME) || null;
  }
  if (!channel) {
    channel = await guild.channels.create({
      name: DATA_CHANNEL_NAME,
      type: ChannelType.GuildText,
      topic: 'Neverless internal persistent data. Do not delete.',
      permissionOverwrites: [
        {
          id: guild.roles.everyone.id,
          deny: [PermissionFlagsBits.ViewChannel],
        },
        {
          id: client.user.id,
          allow: [
            PermissionFlagsBits.ViewChannel,
            PermissionFlagsBits.SendMessages,
            PermissionFlagsBits.ReadMessageHistory,
            PermissionFlagsBits.ManageMessages,
          ],
        },
      ],
      reason: 'Neverless persistent Genshin UID storage',
    });
  }
  return channel;
}

async function persistUserRecord(discordUserId) {
  const id = String(discordUserId);
  const value = state.users[id];
  if (!discordChannel || !value?.uid) return false;

  const content = recordContent(id, value.uid, value.updatedAt, Boolean(value.uidLocked));
  const existingId = recordMessageIds.get(id);
  let message = existingId ? await discordChannel.messages.fetch(existingId).catch(() => null) : null;
  if (message) await message.edit(content);
  else {
    message = await discordChannel.send(content);
    recordMessageIds.set(id, message.id);
  }
  return true;
}

async function initDiscordPersistence(client, genshinChannelId) {
  recoveryContext = { client, genshinChannelId };
  lastInitAttempt = Date.now();
  readyPromise = (async () => {
    try {
      const channel = await ensureDataChannel(client, genshinChannelId);
      const { remote, ids } = await fetchDiscordUidRecords(channel, client.user.id);
      // Switch to the verified source only after all history requests succeed.
      discordChannel = channel;
      recordMessageIds = ids;

      // Discord is the persistent source of truth after a deploy. Existing local data is
      // kept only for users that have not been migrated to the Discord-backed store yet.
      state.users = {
        ...state.users,
        ...Object.fromEntries(Object.entries(remote).map(([id, value]) => [id, {
          uid: value.uid,
          uidLocked: Boolean(value.uidLocked),
          updatedAt: value.updatedAt,
        }])),
      };

      // Migrate any local-only UID links into the private Discord data channel once.
      for (const [discordUserId, value] of Object.entries(state.users)) {
        if (!value?.uid || recordMessageIds.has(discordUserId)) continue;
        const message = await discordChannel.send(recordContent(
          discordUserId,
          value.uid,
          value.updatedAt,
          Boolean(value.uidLocked),
        ));
        recordMessageIds.set(discordUserId, message.id);
      }

      await writeLocal();
      lastInitFailed = false;
      console.log(`[genshin-store] Persistent UID store ready with ${Object.keys(state.users).length} linked users.`);
    } catch (error) {
      lastInitFailed = true;
      discordChannel = null;
      // Never wipe local links or treat a failed Discord scan as zero users.
      console.warn(`[genshin-store] Discord persistence unavailable; preserving local links and retrying: ${error.message}`);
    }
  })();
  return readyPromise;
}

async function whenAccountStoreReady() {
  await readyPromise;
  // Transient Discord failures can occur at cold boot; reattempt safely on
  // subsequent ranking/UID requests instead of staying empty until restart.
  if (lastInitFailed && recoveryContext && Date.now() - lastInitAttempt >= 30_000) {
    await initDiscordPersistence(recoveryContext.client, recoveryContext.genshinChannelId);
  }
}

function getLinkedUid(discordUserId) {
  return state.users[String(discordUserId)]?.uid || null;
}

function isUidLocked(discordUserId) {
  return Boolean(state.users[String(discordUserId)]?.uidLocked);
}

function getAllLinkedUsers() {
  return Object.entries(state.users)
    .filter(([, value]) => /^\d{9,10}$/.test(String(value?.uid || '')))
    .map(([discordUserId, value]) => ({
      discordUserId,
      uid: String(value.uid),
      uidLocked: Boolean(value.uidLocked),
      updatedAt: value.updatedAt || null,
    }));
}

async function linkUid(discordUserId, uid) {
  const id = String(discordUserId);
  const cleanUid = String(uid);
  const updatedAt = new Date().toISOString();
  const uidLocked = Boolean(state.users[id]?.uidLocked);
  state.users[id] = { uid: cleanUid, uidLocked, updatedAt };
  await writeLocal();
  await persistUserRecord(id);
  return state.users[id];
}

async function setUidLocked(discordUserId, locked) {
  const id = String(discordUserId);
  const current = state.users[id];
  if (!current?.uid) return null;

  const updatedAt = new Date().toISOString();
  state.users[id] = {
    ...current,
    uidLocked: Boolean(locked),
    updatedAt,
  };
  await writeLocal();
  await persistUserRecord(id);
  return state.users[id];
}

async function unlinkUid(discordUserId) {
  const id = String(discordUserId);
  delete state.users[id];
  await writeLocal();

  const existingId = recordMessageIds.get(id);
  if (discordChannel && existingId) {
    const message = await discordChannel.messages.fetch(existingId).catch(() => null);
    if (message) await message.delete().catch(() => {});
    recordMessageIds.delete(id);
  }
}

module.exports = {
  getLinkedUid,
  isUidLocked,
  getAllLinkedUsers,
  linkUid,
  setUidLocked,
  unlinkUid,
  initDiscordPersistence,
  whenAccountStoreReady,
  fetchDiscordUidRecords,
};
