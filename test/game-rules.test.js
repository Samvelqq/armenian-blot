'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Rules = require('../public/game-rules.js');

const card = (s, r) => ({ s, r });

test('deck constants describe a 32-card blot deck', () => {
  assert.equal(Rules.SUITS.length * Rules.RANKS.length, 32);
});

test('must follow the led suit when possible', () => {
  const game = { boy: true, trump: null, hands: [[], [card('♥','7'), card('♠','A')], [], []], trick: [{ p: 0, c: card('♥','8') }] };
  assert.deepEqual(Rules.legalCards(game, 1), [card('♥','7')]);
});

test('must overtrump a trump lead when a higher trump is held', () => {
  const game = { boy: false, trump: '♠', hands: [[], [card('♠','7'), card('♠','9'), card('♠','A'), card('♥','A')], [], []], trick: [{ p: 0, c: card('♠','8') }] };
  assert.deepEqual(Rules.legalCards(game, 1), [card('♠','A')]);
});


test('does not force partner to overtrump when partner is already winning', () => {
  const game = { boy: false, trump: '♠', hands: [[], [card('♠','7'), card('♠','A')], [], []], trick: [{ p: 0, c: card('♠','8') }, { p: 3, c: card('♠','9') }] };
  assert.deepEqual(Rules.legalCards(game, 1), [card('♠','7'), card('♠','A')]);
});

test('uses the lowest available trump when required to cut an opponent', () => {
  const game = { boy: false, trump: '♠', hands: [[], [card('♠','Q'), card('♠','A'), card('♠','9'), card('♦','7')], [], []], trick: [{ p: 0, c: card('♥','A') }, { p: 2, c: card('♠','8') }] };
  assert.deepEqual(Rules.legalCards(game, 1), [card('♠','Q')]);
});

test('trump jack beats trump nine and trump beats the led non-trump suit', () => {
  const game = { boy: false, trump: '♠' };
  assert.equal(Rules.beats({ p: 1, c: card('♠','J') }, { p: 0, c: card('♠','9') }, game, '♠'), true);
  assert.equal(Rules.beats({ p: 1, c: card('♠','7') }, { p: 0, c: card('♥','A') }, game, '♥'), true);
});

test('boy has no trump and uses ordinary card points', () => {
  const game = { boy: true, trump: null };
  assert.equal(Rules.cardPoints(card('♠','A'), game), 19);
  assert.equal(Rules.cardPoints(card('♥','J'), game), 2);
});

test('finds terz, fifty, hundred and trump king-queen blot', () => {
  const game = { boy: false, trump: '♠' };
  const hand = [card('♥','7'), card('♥','8'), card('♥','9'), card('♦','7'), card('♦','8'), card('♦','9'), card('♦','10'), card('♦','J'), card('♠','K'), card('♠','Q')];
  const found = Rules.findCombinations(hand, game);
  assert.ok(found.some(x => x.kind === 'terz' && x.suit === '♥'));
  assert.ok(found.some(x => x.kind === 'hundred' && x.suit === '♦'));
  assert.ok(found.some(x => x.kind === 'blot' && x.suit === '♠'));
});

test('sai allocation totals sixteen points', () => {
  for (const raw of [[90,72], [89,73], [80,82], [100,62]]) {
    const sai = Rules.calculateSai(raw);
    assert.equal(sai[0] + sai[1], 16);
  }
});


test('legacy automatic partner raise is disabled', () => {
  const hand = [card('♠','9'), card('♠','A')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: '♠', boy: false }, {
    currentBid: 8, openingTrumpRank: '8', lastBidderTeam: 1, playerTeam: 1
  }), null);
});

test('a higher numeric bid can overcall a lower bid regardless of contract type', () => {
  assert.equal(Rules.canOutbid(
    { level: 10, trump: '♠', boy: false },
    { level: 11, trump: '♥', boy: false }
  ), true);
  assert.equal(Rules.canOutbid(
    { level: 10, trump: null, boy: true },
    { level: 11, trump: '♣', boy: false }
  ), true);
});

test('equal or lower numeric bids cannot overcall, even with another suit', () => {
  assert.equal(Rules.canOutbid(
    { level: 10, trump: '♠', boy: false },
    { level: 10, trump: '♥', boy: false }
  ), false);
  assert.equal(Rules.canOutbid(
    { level: 10, trump: '♠', boy: false },
    { level: 9, trump: null, boy: true }
  ), false);
});

test('bid levels convert to the exact minimum card-point target', () => {
  assert.equal(Rules.bidTargetPoints(10), 100);
  assert.equal(Rules.bidTargetPoints(11), 110);
  assert.equal(Rules.bidTargetPoints(12), 120);
  assert.equal(Rules.bidTargetPoints(15), 150);
  assert.equal(Rules.bidTargetPoints(1.5), null);
});

test('all card values total 152 before the last-trick bonus', () => {
  const deck = Rules.SUITS.flatMap(s => Rules.RANKS.map(r => card(s, r)));
  const trumpPoints = deck.reduce((sum, c) => sum + Rules.cardPoints(c, { trump: '♠', boy: false }), 0);
  const boyPoints = deck.reduce((sum, c) => sum + Rules.cardPoints(c, { trump: null, boy: true }), 0);
  assert.equal(trumpPoints, 152);
  assert.equal(boyPoints, 152);
});

test('trump and Boy card point values match the published table', () => {
  const trump = { trump: '♠', boy: false };
  const boy = { trump: null, boy: true };
  assert.deepEqual(
    ['J','9','A','10','K','Q','8','7'].map(r => Rules.cardPoints(card('♠',r), trump)),
    [20,14,11,10,4,3,0,0]
  );
  assert.deepEqual(
    ['J','9','A','10','K','Q','8','7'].map(r => Rules.cardPoints(card('♥',r), trump)),
    [2,0,11,10,4,3,0,0]
  );
  assert.deepEqual(
    ['J','9','A','10','K','Q','8','7'].map(r => Rules.cardPoints(card('♠',r), boy)),
    [2,0,19,10,4,3,0,0]
  );
});

test('numeric bids start at 10 and cannot represent fewer than 100 points', () => {
  assert.equal(Rules.bidTargetPoints(9), null);
  assert.equal(Rules.bidTargetPoints(10), 100);
  assert.equal(Rules.isValidBid({ level: 9, trump: '♠', boy: false }), false);
  assert.equal(Rules.isValidBid({ level: 10, trump: '♠', boy: false }), true);
});

test('bid validation rejects missing, fractional and malformed bids', () => {
  assert.equal(Rules.isValidBid({ level: 10, trump: '♠', boy: false }), true);
  assert.equal(Rules.isValidBid({ level: 10, trump: null, boy: true }), true);
  assert.equal(Rules.isValidBid({ level: 10, trump: '♠', boy: true }), false);
  assert.equal(Rules.isValidBid({ level: 10.5, trump: '♠', boy: false }), false);
  assert.equal(Rules.isValidBid({ level: 0, trump: '♠', boy: false }), false);
});


test('bazaar starts with the dealer and enforces sequential turns', () => {
  let state = Rules.createBazaarState(2);
  assert.equal(state.turn, 2);
  assert.throws(() => Rules.applyBazaarAction(state, 0, { type: 'pass' }), /not this player turn/);
  state = Rules.applyBazaarAction(state, 2, { type: 'bid', bid: { level: 10, trump: '♠', boy: false } });
  assert.equal(state.turn, 3);
  assert.equal(state.currentBid.bidder, 2);
});

test('bazaar accepts only strictly higher numeric overcalls and closes after three passes', () => {
  let state = Rules.createBazaarState(0);
  state = Rules.applyBazaarAction(state, 0, { type: 'bid', bid: { level: 10, trump: '♠', boy: false } });
  assert.throws(() => Rules.applyBazaarAction(state, 1, { type: 'bid', bid: { level: 10, trump: '♥', boy: false } }), /higher/);
  state = Rules.applyBazaarAction(state, 1, { type: 'pass' });
  state = Rules.applyBazaarAction(state, 2, { type: 'pass' });
  state = Rules.applyBazaarAction(state, 3, { type: 'pass' });
  assert.equal(state.finished, true);
  assert.equal(state.winner, 0);
});

test('bazaar with four passes and no bid ends without a contract', () => {
  let state = Rules.createBazaarState(3);
  for (const seat of [3, 0, 1, 2]) state = Rules.applyBazaarAction(state, seat, { type: 'pass' });
  assert.equal(state.finished, true);
  assert.equal(state.winner, null);
});

test('bid comparison uses numeric level only', () => {
  assert.equal(Rules.compareBids(
    { level: 15, trump: '♠', boy: false },
    { level: 12, trump: null, boy: true }
  ), 1);
  assert.equal(Rules.compareBids(
    { level: 10, trump: '♠', boy: false },
    { level: 10, trump: '♥', boy: false }
  ), 0);
});

test('contra is allowed only during bazaar and by either opposing player', () => {
  assert.equal(Rules.canDeclareContra({ phase: 'bazaar', playerTeam: 0, contractTeam: 1 }), true);
  assert.equal(Rules.canDeclareContra({ phase: 'bazaar', playerTeam: 1, contractTeam: 0 }), true);
  assert.equal(Rules.canDeclareContra({ phase: 'bazaar', playerTeam: 0, contractTeam: 0 }), false);
  assert.equal(Rules.canDeclareContra({ phase: 'playing', playerTeam: 0, contractTeam: 1 }), false);
  assert.equal(Rules.canDeclareContra({ phase: 'finished', playerTeam: 0, contractTeam: 1 }), false);
});

test('recontra is allowed only during bazaar after contra, by the challenged contract team', () => {
  assert.equal(Rules.canDeclareRecontra({ phase: 'bazaar', contraDeclared: true, playerTeam: 1, contractTeam: 1 }), true);
  assert.equal(Rules.canDeclareRecontra({ phase: 'bazaar', contraDeclared: true, playerTeam: 0, contractTeam: 1 }), false);
  assert.equal(Rules.canDeclareRecontra({ phase: 'bazaar', contraDeclared: false, playerTeam: 1, contractTeam: 1 }), false);
  assert.equal(Rules.canDeclareRecontra({ phase: 'playing', contraDeclared: true, playerTeam: 1, contractTeam: 1 }), false);
});


test('local game browser script parses without syntax errors', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  const start = html.indexOf('<script>');
  const end = html.indexOf('</script>', start + 8);
  assert.ok(start >= 0 && end > start, 'inline game script should exist');
  assert.doesNotThrow(() => new vm.Script(html.slice(start + 8, end)));
});


test('bot contract evaluator rewards strong trump honors and combinations', () => {
  const strong = [card('♠','J'), card('♠','9'), card('♠','A'), card('♠','10'), card('♥','A'), card('♦','A'), card('♣','K'), card('♣','Q')];
  const weak = [card('♠','7'), card('♠','8'), card('♥','7'), card('♥','8'), card('♦','7'), card('♦','8'), card('♣','7'), card('♣','8')];
  assert.ok(Rules.evaluateContractHand(strong, { trump: '♠', boy: false }) >
    Rules.evaluateContractHand(weak, { trump: '♠', boy: false }));
});

test('bot contract chooser returns the strongest available contract without changing scores', () => {
  const hand = [card('♠','J'), card('♠','9'), card('♠','A'), card('♠','10'), card('♥','A'), card('♦','A'), card('♣','K'), card('♣','Q')];
  const choice = Rules.chooseBotContract(hand);
  assert.equal(choice.trump, '♠');
  assert.equal(choice.boy, false);
  assert.ok(choice.strength > 0);
  assert.equal(Rules.evaluateContractHand([], { trump: '♠', boy: false }), 0);
});


test('bot spends the cheapest winning card against an opponent', () => {
  const game = { boy: false, trump: '♠', hands: [
    [], [card('♥','7'), card('♥','10'), card('♥','A')], [], []
  ], trick: [{ p: 0, c: card('♥','K') }] };
  assert.deepEqual(Rules.chooseBotCard(game, 1), card('♥','10'));
});

test('bot saves cards when its partner is already winning', () => {
  const game = { boy: false, trump: '♠', hands: [
    [card('♥','7'), card('♥','10')], [], [card('♥','A')], []
  ], trick: [{ p: 2, c: card('♥','A') }] };
  assert.deepEqual(Rules.chooseBotCard(game, 0), card('♥','7'));
});

test('bot sheds the highest point card when it cannot win', () => {
  const game = { boy: false, trump: '♠', hands: [
    [], [card('♥','7'), card('♥','10')], [], []
  ], trick: [{ p: 0, c: card('♥','A') }] };
  assert.deepEqual(Rules.chooseBotCard(game, 1), card('♥','10'));
});


est('local game keeps contra and recontra before the first trick', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  assert.ok(html.includes('function answerContra()'));
  assert.ok(html.includes('function answerRecontra()'));
  assert.ok(html.includes('function passBazaar()'));
  assert.ok(html.includes('startPlay(c.trump,c.boy,c.team,true,true,c.declarer??0,c.boyLevel??8)'));
  assert.ok(html.includes('startPlay(c.trump,c.boy,c.team,contraWasDeclared,false,c.declarer??0,c.boyLevel??8)'));
});

test('restored Armenian Blot 0.18 retains eight-card deal and 8-point opening bazaar',()=>{
 const html=fs.readFileSync(require.resolve('../public/game-local.html'),'utf8');
 assert.ok(html.includes('function newDeal()'));
 assert.ok(html.includes('for(let i=0;i<8;i++)for(let p=0;p<4;p++)hands[p].push(d.pop())'));
 assert.ok(html.includes('selectedBid=8'));
 assert.ok(html.includes('function humanBid(boy=false)'));
 assert.ok(html.includes('function playCard(p,c)'));
 assert.ok(html.includes('function finishTrick()'));
});
