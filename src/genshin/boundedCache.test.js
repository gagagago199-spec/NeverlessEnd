'use strict';

const assert = require('node:assert/strict');
const { storeWithLimit } = require('./boundedCache');

const cache = new Map();
for (let i = 0; i < 15; i++) {
  storeWithLimit(cache, String(i), { expiresAt: Date.now() + 60_000, content: i }, 4);
  assert.ok(cache.size <= 4);
}
assert.deepEqual([...cache.keys()], ['11', '12', '13', '14']);

storeWithLimit(cache, '14', { expiresAt: Date.now() + 60_000, content: 14 }, 4);
assert.equal([...cache.keys()].at(-1), '14');

const expired = new Map([['old', { expiresAt: Date.now() - 1000, html: 'cached' }]]);
storeWithLimit(expired, 'new', { expiresAt: Date.now() + 60_000, html: 'new' }, 4);
assert.deepEqual([...expired.keys()], ['new']);

const huge = new Map();
storeWithLimit(huge, 'large', { html: 'x'.repeat(1_600_000), expiresAt: Date.now() + 60_000 }, 4);
assert.equal(huge.size, 0, 'Huge HTML should be processed but never retained in memory');

const account = { account: { uid: '700123456' }, expiresAt: Date.now() + 60_000 };
storeWithLimit(huge, 'uid', account, 2);
assert.equal(huge.get('uid').account.uid, '700123456');

console.log('Genshin bounded cache memory tests passed');
