'use strict';

const assert = require('node:assert/strict');
const { cacheNeverlessLeaderboardFromAchievements, getCachedNeverlessLeaderboard, accountScoreFromRated } = require('./leaderboard');
const { handleAdvancedMessage } = require('./advancedFeatures');
const { fetchAkashaPercentiles, clearAkashaCache } = require('./akashaClient');

async function main() {
  const guild = { id: '1510010000000000001' };
  const users = [
    { discordUserId: '1510010000000000002', displayName: 'First player' },
    { discordUserId: '1510010000000000003', displayName: 'Second player' },
  ];
  const accounts = [
    { discordUserId: users[0].discordUserId, uid: '712345678', accountScore: 0,
      rated: [{ name: 'Skirk', score: 95, rankingScore: 96,
        guide: { veryLargeGuide: 'x'.repeat(10000) }, snapshot: { artifacts: [] } },
        { name: 'Mavuika', score: 90, rankingScore: 91 }] },
    { discordUserId: users[1].discordUserId, uid: '712345679', accountScore: 0,
      rated: [{ name: 'Yae Miko', score: 72, rankingScore: 75 }] },
  ];
  for (const account of accounts) account.accountScore = accountScoreFromRated(account.rated).accountScore;
  const board = cacheNeverlessLeaderboardFromAchievements(guild, accounts, users);
  assert.equal(board.rows.length, 2);
  assert.equal(board.rows[0].discordUserId, users[0].discordUserId);
  assert.equal(board.rows[1].discordUserId, users[1].discordUserId);
  assert.equal(getCachedNeverlessLeaderboard(guild).rows.length, 2);
  assert.ok(board.updatedAt > 0);
  assert.equal(board.source, 'achievement-sync');
  assert.ok(JSON.stringify(board).length < 2400, 'Neverless ranking must not retain the full guides/snapshots');
  // Temporary Enka failure during hourly achievement refresh must not replace
  // previously successful rankings with a fake "no linked accounts" answer.
  const zero = cacheNeverlessLeaderboardFromAchievements(guild, [], users);
  assert.equal(zero.rows.length, 2);
  assert.equal(getCachedNeverlessLeaderboard(guild).rows.length, 2);
  const partial = cacheNeverlessLeaderboardFromAchievements(guild, [accounts[1]], users);
  assert.equal(partial.rows.length, 2, 'A partial refresh must not hide valid saved rankings');


  let outbound;
  const reply = {
    async edit(payload) { outbound = payload; return this; },
  };
  const message = {
    guild, content: 'ترتيب Neverless',
    channel: { async send(payload) { outbound = payload; return reply; } },
  };
  assert.equal(await handleAdvancedMessage(message), true);
  assert.match(outbound.content, /ترتيب Neverless/);
  assert.match(outbound.content, /Skirk/);
  assert.match(outbound.content, /<@1510010000000000002>/);
  assert.doesNotMatch(outbound.content, /x{100}/);

  // Akasha fallback is one profile request per account, not one for every
  // visible character. This prevents large showcases from stalling rankings.
  const originalFetch = global.fetch;
  let profileRequests = 0;
  let apiRequests = 0;
  try {
    global.fetch = async (url) => {
      if (String(url).includes('getCalculationsForUser')) {
        apiRequests++;
        return { ok: false, status: 503 };
      }
      if (String(url).includes('/profile/')) {
        profileRequests++;
        return { ok: true, async text() {
          return '<html><body>Skirk Top 7% ' + 'a'.repeat(1850)
            + ' Mavuika Top 12% ' + 'b'.repeat(1850)
            + ' Yae Miko Top 16%</body></html>';
        } };
      }
      throw new Error('Unexpected request: ' + url);
    };
    clearAkashaCache('712345681');
    const values = await fetchAkashaPercentiles('712345681', ['Skirk', 'Mavuika', 'Yae Miko']);
    assert.equal(values.size, 3);
    assert.equal(apiRequests, 1);
    assert.equal(profileRequests, 1);
    assert.equal(values.get('Skirk').topPercent, 7);
    assert.equal(values.get('Mavuika').topPercent, 12);
    assert.equal(values.get('Yae Miko').topPercent, 16);
  } finally {
    global.fetch = originalFetch;
    clearAkashaCache('712345681');
  }
  console.log('Neverless leaderboard command and Akasha reuse tests passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
