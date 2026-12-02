'use strict';

const { storeWithLimit } = require('./boundedCache');

const { getAllLinkedUsers, whenAccountStoreReady } = require('./accountStore');
const { fetchAccount } = require('./enkaClient');
const { rateCurrentCharacter, rateVisibleAccount } = require('./liveAccountRating');
const { formatStat } = require('./statProfile');

const CACHE_TTL = 10 * 60 * 1000;
const cache = new Map();
const accountBuilds = new Map(); // A single leaderboard request per guild at a time.

function key(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function strength(row) {
  const precise = Number(row?.rankingScore ?? row?.evaluation?.rankingScore);
  return Number.isFinite(precise) ? precise : Number(row?.score) || 0;
}

async function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try { results[index] = await mapper(items[index], index); } catch { results[index] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function linkedGuildUsers(guild) {
  // Waiting for the private-channel UID recovery is essential on cold starts.
  // A leaderboard built before this resolves can poison the cache with zero rows.
  await whenAccountStoreReady();
  const links = getAllLinkedUsers();
  const rows = await mapLimit(links, 5, async (link) => {
    let member = guild.members.cache.get(link.discordUserId) || null;
    if (!member) {
      try { member = await guild.members.fetch(link.discordUserId); }
      catch (error) {
        const code = Number(error?.code ?? error?.rawError?.code);
        // Discord confirms 10007 only for a user no longer in the guild.
        // Transient Discord API errors must not hide an otherwise valid UID.
        if (code === 10007) return null;
        console.warn('[genshin-leaderboard] Could not look up a linked member:', error.message);
      }
    }
    return {
      ...link,
      member,
      displayName: member?.displayName || member?.user?.globalName ||
        member?.user?.username || link.discordUserId,
    };
  });
  return { users: rows.filter(Boolean), linkedCount: links.length };
}

function topPercent(value) {
  const number = Number(value?.topPercent ?? value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function formatPercent(value) {
  if (!Number.isFinite(value)) return null;
  if (value > 0 && value < 0.01) return '<0.01';
  if (value >= 10) return String(Math.round(value));
  const rounded = Number(value.toFixed(2));
  if (rounded === 0 && value > 0) return '<0.01';
  return rounded.toString();
}

function akashaText(value) {
  const percent = topPercent(value);
  if (!Number.isFinite(percent)) return '—';
  return `Top ${formatPercent(percent)}%`;
}

function buildStrengths(evaluation, max = 3) {
  if (!evaluation) return [];
  const stats = (evaluation.relevantStats || [])
    .filter((row) => row.status === 'ok' && Number.isFinite(row.value))
    .sort((a, b) => (b.ratio || 0) - (a.ratio || 0) || (b.weight || 0) - (a.weight || 0))
    .slice(0, max)
    .map((row) => `${row.label} ${formatStat(row.key, row.value)}`);
  if (stats.length < max && evaluation.mainStatScore === 100) stats.push('Main Stats 100%');
  if (stats.length < max && evaluation.artifactSetScore === 100) stats.push('Set 100%');
  return stats.slice(0, max);
}

async function buildCharacterLeaderboard(guild, characterName) {
  const cacheKey = `${guild.id}:char:${key(characterName)}`;

  // An explicit leaderboard request is a refresh action: read every linked UID's
  // current Showcase and current Akasha placement. Manual character rating is not required.
  const { users } = await linkedGuildUsers(guild);
  const rows = await mapLimit(users.slice(0, 60), 3, async (link) => {
    const account = await fetchAccount(link.uid, { forceRefresh: true });
    const rated = await rateCurrentCharacter(link.uid, account, characterName, { forceAkashaRefresh: true });
    if (!rated || rated.score <= 0) return null;
    return {
      discordUserId: link.discordUserId,
      displayName: link.displayName,
      uid: link.uid,
      score: rated.score,
      rankingScore: rated.rankingScore ?? rated.evaluation?.rankingScore ?? rated.score,
      akasha: rated.akasha,
      snapshot: rated.snapshot,
      evaluation: rated.evaluation,
      artifactQuality: rated.artifactQuality,
      strengths: buildStrengths(rated.evaluation),
    };
  });

  const clean = rows.filter(Boolean).sort((a, b) =>
    strength(b) - strength(a)
    || b.score - a.score
    || (topPercent(a.akasha) ?? 999) - (topPercent(b.akasha) ?? 999)
    || b.artifactQuality - a.artifactQuality,
  );
  const value = { characterName, rows: clean };
  storeWithLimit(cache, cacheKey, { value, expiresAt: Date.now() + CACHE_TTL }, 30);
  return value;
}

function accountScoreFromRated(rated) {
  const valid = (rated || []).filter((row) => Number.isFinite(strength(row)) && strength(row) > 0);
  const top = [...valid].sort((a, b) =>
    strength(b) - strength(a)
    || Number(b.score || 0) - Number(a.score || 0)
    || (topPercent(a.akasha) ?? 999) - (topPercent(b.akasha) ?? 999)
    || b.artifactQuality - a.artifactQuality,
  ).slice(0, 3);
  if (!top.length) return { accountScore: 0, topBuilds: [], topAverage: 0 };

  const weights = [0.45, 0.33, 0.22];
  let weighted = 0;
  let usedWeight = 0;
  top.forEach((row, index) => {
    const weight = weights[index] || 0;
    weighted += strength(row) * weight;
    usedWeight += weight;
  });
  const normalized = usedWeight ? weighted / usedWeight : 0;
  const coverage = Math.min(1, valid.length / 3);
  const accountScore = Math.round(normalized * (0.9 + 0.1 * coverage) * 10) / 10;
  const topAverage = Math.round((top.reduce((sum, row) => sum + strength(row), 0) / top.length) * 10) / 10;
  return { accountScore, topBuilds: top, topAverage };
}

async function buildAccountScore(link, options = {}) {
  const account = await fetchAccount(link.uid, { forceRefresh: Boolean(options.forceRefresh) });
  const current = await rateVisibleAccount(link.uid, account, {
    bypassCache: Boolean(options.forceRefresh),
    forceAkashaRefresh: Boolean(options.forceRefresh),
  });
  const rated = current.rated;

  if (!rated.length) return null;
  const scored = accountScoreFromRated(rated);
  return {
    discordUserId: link.discordUserId,
    displayName: link.displayName,
    uid: link.uid,
    accountScore: scored.accountScore,
    averageBuild: scored.topAverage,
    ratedCount: rated.length,
    visibleCount: current.visibleCount,
    // The board, roles and Hall only use these fields. Keeping full character,
    // guide and artifact objects for every guild member causes heap pressure.
    topBuilds: scored.topBuilds.map((row) => ({
      name: row.name, score: row.score,
      rankingScore: row.rankingScore ?? row.evaluation?.rankingScore ?? row.score,
      akasha: row.akasha, artifactQuality: row.artifactQuality,
    })),
  };
}

function cacheNeverlessLeaderboard(guild, board) {
  if (!guild?.id || !Array.isArray(board?.rows)) return;
  const value = { ...board, updatedAt: Date.now() };
  storeWithLimit(cache, guild.id + ':account', { value, expiresAt: Date.now() + CACHE_TTL }, 30);
  return value;
}

function cacheNeverlessLeaderboardFromAchievements(guild, accounts, users) {
  // Automatic achievement synchronization already rates all linked users.
  // Reuse those *same* ratings for the public leaderboard instead of forcing
  // a second expensive Enka/Akasha refresh when the ranking command is sent.
  if (!guild?.id || !Array.isArray(accounts) || !Array.isArray(users)) return null;
  const names = new Map(users.map((link) => [String(link.discordUserId), link.displayName]));
  const valid = accounts.filter((row) => row && row.accountScore > 0);
  // An offline Enka request or not-yet-restored UID store is not proof that
  // members unlinked. Never overwrite a valid leaderboard with an empty one.
  if (!valid.length) return getCachedNeverlessLeaderboard(guild, { allowStale: true });
  const rows = valid.map((row) => {
    const scored = accountScoreFromRated(row.rated || []);
    return {
      discordUserId: row.discordUserId,
      displayName: names.get(String(row.discordUserId)) || String(row.discordUserId),
      uid: row.uid,
      accountScore: scored.accountScore,
      averageBuild: scored.topAverage,
      ratedCount: (row.rated || []).length,
      topBuilds: scored.topBuilds.map((item) => ({
        name: item.name, score: item.score,
        rankingScore: item.rankingScore ?? item.evaluation?.rankingScore ?? item.score,
        akasha: item.akasha, artifactQuality: item.artifactQuality,
      })),
    };
  }).sort((a, b) => b.accountScore - a.accountScore || b.averageBuild - a.averageBuild);
  const previous = getCachedNeverlessLeaderboard(guild, { allowStale: true });
  if (previous?.rows?.length > rows.length) return previous;
  return cacheNeverlessLeaderboard(guild, {
    rows, source: 'achievement-sync',
    attempted: users.length, linkedCount: users.length, succeeded: valid.length,
  });
}

function getCachedNeverlessLeaderboard(guild, options = {}) {
  if (!guild?.id) return null;
  const saved = cache.get(String(guild.id) + ':account');
  if (!saved || (!options.allowStale && saved.expiresAt <= Date.now())) return null;
  return saved.value;
}

function buildNeverlessLeaderboard(guild, options = {}) {
  if (!guild?.id) return Promise.reject(new Error('A Discord guild is required'));
  const id = String(guild.id);
  const cached = getCachedNeverlessLeaderboard(guild);
  if (!options.forceRefresh && cached) return Promise.resolve(cached);
  if (accountBuilds.has(id)) return accountBuilds.get(id);

  const task = (async () => {
    const { users, linkedCount } = await linkedGuildUsers(guild);
    if (!linkedCount) return {
      rows: [], source: 'uid-store', linkedCount: 0, attempted: 0, succeeded: 0,
    };
    // The same rated build formula is used for rankings and achievement roles.
    // Do not bypass all Enka/Akasha caches on every leaderboard request.
    const rows = await mapLimit(users, 3, (link) =>
      buildAccountScore(link, { forceRefresh: Boolean(options.forceRefresh) }));
    const clean = rows.filter(Boolean).sort((a, b) =>
      b.accountScore - a.accountScore || b.averageBuild - a.averageBuild);
    // Keep valid rankings on transient API failures; never cache an empty
    // result for ten minutes simply because Showcases are temporarily down.
    const previous = getCachedNeverlessLeaderboard(guild, { allowStale: true });
    if (!clean.length || (previous?.rows?.length > clean.length)) {
      return previous?.rows?.length ? previous : {
        rows: [], source: 'live-showcase', linkedCount,
        attempted: users.length, succeeded: 0,
      };
    }
    return cacheNeverlessLeaderboard(guild, {
      rows: clean, source: 'live-showcase',
      linkedCount, attempted: users.length, succeeded: clean.length,
    });
  })();

  const pending = task.finally(() => {
    if (accountBuilds.get(id) === pending) accountBuilds.delete(id);
  });
  accountBuilds.set(id, pending);
  return pending;
}

function formatCharacterLeaderboard(board, lang = 'ar') {
  const ar = lang === 'ar';
  if (!board.rows.length) return ar
    ? `ما فيه أعضاء رابطين حساباتهم وعندهم **${board.characterName}** ظاهرة في Showcase حاليًا.`
    : `No linked members currently have **${board.characterName}** visible in Showcase.`;
  const lines = [`**${ar ? 'ترتيب' : 'Leaderboard'} ${board.characterName} — Neverless**`];
  board.rows.slice(0, 10).forEach((row, index) => {
    lines.push(`${index + 1}. <@${row.discordUserId}> — **${row.score}% Neverless** • Akasha ${akashaText(row.akasha)}`);
  });
  return lines.join('\n');
}

function formatNeverlessLeaderboard(board, lang = 'ar') {
  const ar = lang === 'ar';
  if (!board.rows.length) {
    const count = Number(board.linkedCount ?? board.attempted ?? 0);
    if (count > 0) return ar
      ? `فيه **${count} حساب UID مربوط**، لكن ما قدرت أحسب تقييمات Showcase حالياً. الروابط ما انحذفت؛ جرّب الترتيب بعد ما تتوفر بيانات Enka.`
      : `Found **${count} linked UIDs**, but could not rate their Showcases right now. The links were not removed.`;
    return ar
      ? 'ما ظهرت روابط UID في التخزين المحمّل حالياً. هذا ما يعني أنها انحذفت؛ لازم نراجع مزامنة قناة neverless-data.'
      : 'No linked UIDs found in the loaded store. This does not prove the records were deleted; check neverless-data sync.';
  }
  const lines = [`**${ar ? 'ترتيب Neverless' : 'Neverless Account Leaderboard'}**`];
  board.rows.slice(0, 10).forEach((row, index) => {
    lines.push(`${index + 1}. <@${row.discordUserId}> — **${row.accountScore}% Neverless**`);
    const builds = row.topBuilds.slice(0, 3).map((item) => `${item.name} ${item.score}%`).join(' • ');
    if (builds) lines.push(`   ${builds}`);
  });
  return lines.join('\n');
}

function clearLeaderboardCache() {
  cache.clear();
}

module.exports = {
  buildCharacterLeaderboard,
  buildNeverlessLeaderboard,
  getCachedNeverlessLeaderboard,
  cacheNeverlessLeaderboardFromAchievements,
  formatCharacterLeaderboard,
  formatNeverlessLeaderboard,
  clearLeaderboardCache,
  accountScoreFromRated,
  buildStrengths,
  buildAccountScore,
  strength,
};
