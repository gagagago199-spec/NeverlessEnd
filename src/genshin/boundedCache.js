'use strict';

// Cache budget shared by Genshin's HTTP and account data clients.
// Calling Map.set without capacity limits used to retain raw HTML and Enka
// objects even after their TTL had expired. The eviction policy is bounded,
// TTL-aware and keeps a cache hit's previous behavior unchanged.
function storeWithLimit(cache, key, value, maxEntries = 12, options = {}) {
  const now = Date.now();
  for (const [id, entry] of cache) {
    if (Number.isFinite(entry?.expiresAt) && entry.expiresAt <= now) cache.delete(id);
  }

  const maxStringBytes = options.maxStringBytes ?? 1_500_000;
  // Very large external HTML documents should be parsed once, not pinned in RAM.
  if (typeof value?.html === 'string' && Buffer.byteLength(value.html, 'utf8') > maxStringBytes) {
    cache.delete(key);
    return value;
  }
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
  return value;
}

module.exports = { storeWithLimit };
