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


test('partner holding trump nine may raise an eight trump bid to nine', () => {
  const hand = [card('♠','9'), card('♥','A')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: '♠', boy: false }, {
    currentBid: 8, openingTrumpRank: '8', lastBidderTeam: 1, playerTeam: 1
  }), 9);
});

test('trump nine does not use the ace-based Boy nine raise rule', () => {
  const hand = [card('♦','9'), card('♠','A')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: '♦', boy: false }, {
    currentBid: 9, openingTrumpRank: '8', lastBidderTeam: 0, playerTeam: 0
  }), null);
});

test('special partner raise is not automatic and is unavailable without trump nine', () => {
  const hand = [card('♠','A'), card('♥','9')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: '♠', boy: false }, {
    currentBid: 8, openingTrumpRank: '8', lastBidderTeam: 0, playerTeam: 1
  }), null);
});

test('eight-to-nine raise is not available to the opposing team', () => {
  const hand = [card('♠','9')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: '♠', boy: false }, {
    currentBid: 8, openingTrumpRank: '8', lastBidderTeam: 0, playerTeam: 1
  }), null);
});


test('special partner raise is unavailable in Boy', () => {
  const hand = [card('♠','9')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: '♠', boy: true }, {
    currentBid: 9, openingTrumpRank: '8', lastBidderTeam: 1, playerTeam: 0
  }), null);
});

test('special partner raise is unavailable without a trump suit', () => {
  const hand = [card('♠','9')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: null, boy: false }, {
    currentBid: 9, openingTrumpRank: '8', lastBidderTeam: 1, playerTeam: 0
  }), null);
});

test('eight-to-nine raise requires the opening trump rank to be eight', () => {
  const hand = [card('♠','9')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: '♠', boy: false }, {
    currentBid: 8, openingTrumpRank: '9', lastBidderTeam: 1, playerTeam: 1
  }), null);
});

test('special partner raise rejects invalid team identifiers', () => {
  const hand = [card('♠','9')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: '♠', boy: false }, {
    currentBid: 9, openingTrumpRank: '8', lastBidderTeam: 2, playerTeam: 0
  }), null);
});

test('special partner raise does not invent levels outside the two agreed cases', () => {
  const hand = [card('♠','9')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: '♠', boy: false }, {
    currentBid: 10, openingTrumpRank: '8', lastBidderTeam: 1, playerTeam: 0
  }), null);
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
  assert.ok(html.includes('startPlay(c.trump,c.boy,c.team,true,true,c.declarer??0)'));
  assert.ok(html.includes("function answerRecontra(){const c=window.pendingContract;if(!c||!window.pendingContra||!BlotRules.canDeclareRecontra({phase:'bazaar',contraDeclared:true,playerTeam:0,contractTeam:c.team}))return;log('Ты объявил реконтр.');startPlay(c.trump,c.boy,c.team,true,true,c.declarer??0);}"));
  assert.ok(html.includes('startPlay(c.trump,c.boy,c.team,true,false,c.declarer??0,c.boyLevel??8)'));
  assert.ok(html.includes('startPlay(c.trump,c.boy,c.team,contraWasDeclared,false,c.declarer??0,c.boyLevel??8)'));
});


test('partner signals Boy nine from Boy eight when holding exactly two aces', () => {
  const hand = [card('♠','A'), card('♥','A'), card('♦','K'), card('♣','Q')];
  assert.equal(Rules.getPartnerRaise(hand, { trump: null, boy: true }, {
    currentBid: 8, openingTrumpRank: null, lastBidderTeam: 0, playerTeam: 0
  }), 9);
});

test('Boy nine signal requires exactly two aces and the same team', () => {
  for (const hand of [
    [card('♠','K'), card('♥','Q')],
    [card('♠','A'), card('♥','K')],
    [card('♠','A'), card('♥','A'), card('♦','A')]
  ]) {
    assert.equal(Rules.getPartnerRaise(hand, { trump: null, boy: true }, {
      currentBid: 8, openingTrumpRank: null, lastBidderTeam: 0, playerTeam: 0
    }), null);
  }
  const twoAces = [card('♠','A'), card('♥','A')];
  assert.equal(Rules.getPartnerRaise(twoAces, { trump: null, boy: true }, {
    currentBid: 8, openingTrumpRank: null, lastBidderTeam: 1, playerTeam: 0
  }), null);
});


test('local bazaar applies the two-ace Boy nine partner signal for human and bot contracts', () => {
  const html = fs.readFileSync(require.resolve('../public/game-local.html'), 'utf8');
  assert.ok(html.includes('BlotRules.getPartnerRaise(bazaarHands[partnerSeat]'));
  assert.ok(html.includes('BlotRules.getPartnerRaise(bazaarHands[2]'));
  assert.ok(html.includes("contract.boyLevel===9"));
  assert.ok(html.includes("boyLevel??8"));
  assert.ok(html.includes("'Бой '+(boyLevel===9?'9 (напарник показал два туза)':'8')"));
  const start = html.indexOf('<script>');
  const end = html.indexOf('</script>', start + 8);
  assert.doesNotThrow(() => new vm.Script(html.slice(start + 8, end)));
});
