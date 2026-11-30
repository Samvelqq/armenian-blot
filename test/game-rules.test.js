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


test('local bazaar handlers enforce contra and recontra rule helpers', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  const contraStart = html.indexOf('function answerContra()');
  const recontraStart = html.indexOf('function answerRecontra()');
  const passStart = html.indexOf('function passBazaar()');
  assert.ok(contraStart >= 0 && recontraStart > contraStart && passStart > recontraStart);
  assert.ok(html.slice(contraStart, recontraStart).includes('BlotRules.canDeclareContra'));
  assert.ok(html.slice(recontraStart, passStart).includes('BlotRules.canDeclareRecontra'));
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


test('passing in bazaar closes the immediate contra window without a delayed bot counter', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  const start = html.indexOf('function passBazaar()');
  const end = html.indexOf('function announce()', start);
  assert.ok(start >= 0 && end > start);
  const handler = html.slice(start, end);
  assert.ok(handler.includes("const contraWasDeclared=window.pendingContra===true"));
  assert.ok(handler.includes("Окно для контра закрыто"));
  assert.ok(handler.includes('startPlay(c.trump,c.boy,c.team,contraWasDeclared,false,c.declarer??0,c.boyLevel??8)'));
  assert.equal(handler.includes('evaluateContractHand'), false);
  assert.equal(handler.includes('counterSeat'), false);
});


test('starting the card play clears all pending bazaar response state', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  const start = html.indexOf('function startPlay(');
  const end = html.indexOf('function showBazaar(', start);
  assert.ok(start >= 0 && end > start);
  const handler = html.slice(start, end);
  assert.ok(handler.startsWith('function startPlay('));
  assert.ok(handler.includes('window.pendingContract=null;window.pendingContra=false;'));
});


test('opposing bot can immediately counter a bot-declared contract and bots can recontra', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  const start = html.indexOf('function startBazaar()');
  const end = html.indexOf('function begin(', start);
  assert.ok(start >= 0 && end > start);
  const handler = html.slice(start, end);
  assert.ok(handler.includes('const opposingBots=[1,2,3]'));
  assert.ok(handler.includes('counter&&counter.strength>=10.5'));
  assert.ok(handler.includes('window.pendingContra=true'));
  assert.ok(handler.includes('recontraStrength>=12'));
  assert.ok(handler.includes('startPlay(trump,boy,contract.team,true,recontra,starter.seat,contract.boyLevel)'));
});


test('all three bots are considered for a local contract and response depends on contract team', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  const start = html.indexOf('function startBazaar()');
  const end = html.indexOf('function begin(', start);
  assert.ok(start >= 0 && end > start);
  const handler = html.slice(start, end);
  assert.ok(handler.includes('const candidates=[1,2,3]'));
  assert.ok(handler.includes('seat%2!==contract.team'));
  assert.ok(handler.includes('if(contract.team===0)'));
  assert.ok(handler.includes('recontra:true'));
  assert.ok(handler.includes('startPlay(trump,boy,contract.team,false,false,starter.seat,contract.boyLevel)'));
});


test('the bazaar winner leads the first trick after a counter or pass', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  assert.ok(html.includes('team:starter.seat%2,declarer:starter.seat'));
  assert.ok(html.includes('team:0,declarer:0'));
  assert.ok(html.includes('startPlay(c.trump,c.boy,c.team,true,true,c.declarer??0,c.boyLevel??8)'));
  
  assert.ok(html.includes('startPlay(c.trump,c.boy,c.team,true,false,c.declarer??0,c.boyLevel??8)'));
  assert.ok(html.includes('startPlay(c.trump,c.boy,c.team,contraWasDeclared,false,c.declarer??0,c.boyLevel??8)'));
});


