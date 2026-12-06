'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('local bot game starts the bazaar immediately without a blocking intro overlay', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  const start = html.indexOf('function newDeal()');
  const end = html.indexOf('function stopClock()', start);
  assert.ok(start >= 0 && end > start, 'newDeal must exist');
  const newDeal = html.slice(start, end);
  assert.match(newDeal, /render\(\);setStatus\('Карты розданы: 8 каждому\. Базар начинается с 8\.'\);auctionStep\(\)/);
  assert.doesNotMatch(newDeal, /showDialog\(/, 'The first deal must not be blocked by an intro dialog');
  assert.match(html, /<div class="overlay hidden" id="overlay">/, 'The full-screen overlay must be hidden on initial page load');
});

test('local bot game accepts every supported match target from server admin settings', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  assert.match(html, /\[51,101,151,201,301\]\.includes\(Number\(config\.targetScore\)\)/);
});
