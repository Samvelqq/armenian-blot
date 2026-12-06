(function () {
'use strict';
const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const team = seat => seat % 2;
function rankValue(card, game) {
  const order = !game.boy && card.s === game.trump
    ? ['7', '8', 'Q', 'K', '10', 'A', '9', 'J']
    : ['7', '8', '9', 'J', 'Q', 'K', '10', 'A'];
  return order.indexOf(card.r);
}

function beats(a, b, game, leadSuit) {
  const category = play => !game.boy && play.c.s === game.trump ? 2 : (play.c.s === leadSuit ? 1 : 0);
  const ac = category(a), bc = category(b);
  if (ac !== bc) return ac > bc;
  return ac !== 0 && rankValue(a.c, game) > rankValue(b.c, game);
}

function legalCards(game, seat) {
  const hand = game.hands[seat];
  if (!game.trick.length) return hand.slice();
  const leadSuit = game.trick[0].c.s;
  const follow = hand.filter(card => card.s === leadSuit);
  let current = game.trick[0];
  for (const play of game.trick.slice(1)) if (beats(play, current, game, leadSuit)) current = play;
  const partnerWinning = team(current.p) === team(seat);
  if (!game.boy && leadSuit === game.trump && follow.length) {
    // When partner already wins the trick, following suit is enough.
    if (partnerWinning) return follow;
    const higher = follow.filter(card => rankValue(card, game) > rankValue(current.c, game));
    // If an overtrump is required, use the lowest card that still wins.
    return higher.length ? [higher.reduce((best, card) => rankValue(card, game) < rankValue(best, game) ? card : best)] : follow;
  }
  if (follow.length) return follow;
  if (game.boy) return hand.slice();
  const trumps = hand.filter(card => card.s === game.trump);
  if (!trumps.length || partnerWinning) return hand.slice();
  if (current.c.s === game.trump) {
    const higher = trumps.filter(card => rankValue(card, game) > rankValue(current.c, game));
    return higher.length ? [higher.reduce((best, card) => rankValue(card, game) < rankValue(best, game) ? card : best)] : trumps;
  }
  return trumps;
}

/**
 * Simple bot play heuristic: conserve cards when partner is already winning,
 * win an opponent's trick with the cheapest sufficient card, and shed points
 * when the trick cannot be won. This is strategy only, not a rules change.
 */
function chooseBotCard(game, seat) {
  const legal = legalCards(game, seat);
  if (!legal.length) return null;
  if (!game.trick.length) {
    return legal.slice().sort((a, b) =>
      rankValue(b, game) - rankValue(a, game) ||
      cardPoints(b, game) - cardPoints(a, game)
    )[0];
  }
  const leadSuit = game.trick[0].c.s;
  let winner = game.trick[0];
  for (const play of game.trick.slice(1)) {
    if (beats(play, winner, game, leadSuit)) winner = play;
  }
  const partnerWinning = team(winner.p) === team(seat);
  if (partnerWinning) {
    return legal.slice().sort((a, b) =>
      cardPoints(a, game) - cardPoints(b, game) ||
      rankValue(a, game) - rankValue(b, game)
    )[0];
  }
  const winners = legal.filter(card => beats({ p: seat, c: card }, winner, game, leadSuit));
  if (winners.length) {
    return winners.slice().sort((a, b) =>
      cardPoints(a, game) - cardPoints(b, game) ||
      rankValue(a, game) - rankValue(b, game)
    )[0];
  }
  return legal.slice().sort((a, b) =>
    cardPoints(b, game) - cardPoints(a, game) ||
    rankValue(b, game) - rankValue(a, game)
  )[0];
}

function cardPoints(card, game) {
  if (game.boy) return ({ A: 19, '10': 10, K: 4, Q: 3, J: 2 })[card.r] || 0;
  if (card.s === game.trump) return ({ J: 20, '9': 14, A: 11, '10': 10, K: 4, Q: 3 })[card.r] || 0;
  return ({ A: 11, '10': 10, K: 4, Q: 3, J: 2 })[card.r] || 0;
}

function fourKindSai(rank, game) {
  const value = game.boy
    ? ({ A: 190, '10': 100, K: 100, Q: 100, J: 100, '9': 0, '8': 0 })[rank]
    : ({ J: 200, '9': 140, A: 110, '10': 100, K: 100, Q: 100, '8': 0 })[rank];
  return Math.round((value || 0) / 10);
}

function findCombinations(hand, game) {
  const found = [];
  const sequence = ['7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
  for (const suit of SUITS) {
    const held = new Set(hand.filter(c => c.s === suit).map(c => c.r));
    let run = [];
    const save = () => {
      if (run.length >= 3) {
        const n = Math.min(run.length, 5);
        found.push({ kind: n === 3 ? 'terz' : n === 4 ? 'fifty' : 'hundred', label: n === 3 ? 'Терц' : n === 4 ? '50' : '100', suit, top: run[n - 1], value: n === 3 ? 2 : n === 4 ? 5 : 10 });
      }
      run = [];
    };
    for (const rank of sequence) { if (held.has(rank)) run.push(rank); else save(); }
    save();
    if (hand.some(c => c.s === suit && c.r === 'K') && hand.some(c => c.s === suit && c.r === 'Q') && !game.boy && suit === game.trump)
      found.push({ kind: 'blot', label: 'Блот-Реблот', suit, value: 2 });
  }
  for (const rank of ['J', '9', 'A', '10', 'K', 'Q', '8']) {
    if (SUITS.every(suit => hand.some(c => c.s === suit && c.r === rank)))
      found.push({ kind: 'four', label: '4 тухт', rank, value: fourKindSai(rank, game) });
  }
  return found;
}


function getCapotRaise(hand, game, currentBid = 0) {
  const combos = findCombinations(hand, { ...game, boy: false });
  const maximum = 25 + combos.reduce((sum, item) => sum + item.value, 0);
  return { combos, maximum, value: Math.max(25, maximum, currentBid + 1) };
}

function calculateSai(raw) {
  const result = raw.map(v => Math.floor(v / 10));
  let remainder = 16 - result[0] - result[1];
  const tails = raw.map(v => v % 10);
  while (remainder-- > 0) {
    const side = tails[0] === tails[1] ? (raw[0] >= raw[1] ? 0 : 1) : (tails[0] > tails[1] ? 0 : 1);
    result[side]++; tails[side] = -1;
  }
  return result;
}

function comboStrength(combo, game) {
  if (combo.kind === 'four') {
    const order = game.boy ? ['9', 'J', 'Q', 'K', '10', 'A'] : ['Q', 'K', '10', 'A', '9', 'J'];
    return order.indexOf(combo.rank);
  }
  const order = ['7', '8', '9', 'J', 'Q', 'K', '10', 'A'];
  return order.indexOf(combo.top || '7');
}

function compareCombo(a, b, game) {
  if (a.value !== b.value) return a.value - b.value;
  if (a.kind === 'four' && b.kind !== 'four') return 1;
  if (b.kind === 'four' && a.kind !== 'four') return -1;
  const strength = comboStrength(a, game) - comboStrength(b, game);
  if (strength) return strength;
  return Number(a.suit === game.trump) - Number(b.suit === game.trump);
}

/**
 * Legacy compatibility shim. The old automatic 8 -> 9 partner signal is not
 * part of the agreed bidding rules; partners must make an ordinary higher bid.
 */
function getPartnerRaise() {
  return null;
}

/**
 * A bid is a numeric level attached to either a trump suit or Boy (no trump).
 * Suit identity does not let a player overcall an equal numeric level.
 */
function bidTargetPoints(level) {
  return Number.isInteger(level) && level >= 10 ? level * 10 : null;
}

function isValidBid(bid) {
  return !!bid && Number.isInteger(bid.level) && bid.level >= 10 &&
    ((bid.boy === true && (bid.trump === null || bid.trump === undefined)) ||
     (bid.boy === false && SUITS.includes(bid.trump)));
}

function canOutbid(previousBid, nextBid) {
  return isValidBid(nextBid) &&
    (!previousBid || !isValidBid(previousBid) || nextBid.level > previousBid.level);
}

function createBazaarState(dealer = 0) {
  if (!Number.isInteger(dealer) || dealer < 0 || dealer > 3) throw new RangeError('dealer must be 0..3');
  return { phase: 'bazaar', dealer, turn: dealer, currentBid: null, consecutivePasses: 0, finished: false };
}

function applyBazaarAction(state, seat, action) {
  if (!state || state.phase !== 'bazaar' || state.finished) throw new Error('bazaar is closed');
  if (seat !== state.turn) throw new Error('not this player turn');
  if (!action || (action.type !== 'pass' && action.type !== 'bid')) throw new TypeError('invalid bazaar action');
  const next = { ...state };
  if (action.type === 'bid') {
    const bid = action.bid;
    if (!isValidBid(bid)) throw new TypeError('invalid numeric bid');
    if (!canOutbid(state.currentBid, bid)) throw new RangeError('bid must be higher than current bid');
    next.currentBid = { ...bid, bidder: seat };
    next.consecutivePasses = 0;
  } else {
    next.consecutivePasses += 1;
  }
  const passLimit = next.currentBid ? 3 : 4;
  if (next.consecutivePasses >= passLimit) {
    next.finished = true;
    next.phase = 'finished';
    next.winner = next.currentBid ? next.currentBid.bidder : null;
  } else {
    next.turn = (seat + 1) % 4;
  }
  return next;
}

function compareBids(a, b) {
  if (!isValidBid(a) || !isValidBid(b)) return null;
  return Math.sign(a.level - b.level);
}

/**
 * Heuristic estimate for bot contract decisions. This is strategy, not a
 * change to scoring or bidding rules: trumps and high cards matter most,
 * with side-suit strength and announced combinations adding support.
 */
function evaluateContractHand(hand, contract) {
  if (!Array.isArray(hand) || hand.length !== 8 || !contract) return 0;
  const combos = findCombinations(hand, contract);
  if (contract.boy) {
    const values = { A: 3.2, '10': 2.2, K: 1.1, Q: 0.7, J: 0.4 };
    let score = hand.reduce((sum, card) => sum + (values[card.r] || 0), 0);
    score += combos.reduce((sum, combo) => sum + (combo.kind === 'four' ? 1.5 : combo.value * 0.45), 0);
    return Number(score.toFixed(2));
  }
  if (!SUITS.includes(contract.trump)) return 0;
  const trumpValues = { J: 8, '9': 6, A: 4, '10': 3, K: 1.2, Q: 0.8 };
  const trumpCards = hand.filter(card => card.s === contract.trump);
  let score = trumpCards.reduce((sum, card) => sum + (trumpValues[card.r] || 0), 0);
  score += Math.max(0, trumpCards.length - 2) * 1.25;
  for (const card of hand) {
    if (card.s === contract.trump) continue;
    if (card.r === 'A') score += 2.4;
    else if (card.r === '10' && hand.some(other => other.s === card.s && other.r === 'A')) score += 1.2;
    else if (card.r === 'K' && hand.some(other => other.s === card.s && other.r === 'Q')) score += 0.55;
  }
  score += combos.reduce((sum, combo) => sum + combo.value * (combo.kind === 'blot' ? 0.8 : 0.55), 0);
  return Number(score.toFixed(2));
}

function chooseBotContract(hand) {
  if (!Array.isArray(hand) || hand.length !== 8) return null;
  const choices = SUITS.map(trump => ({ trump, boy: false }))
    .concat([{ trump: null, boy: true }])
    .map(contract => ({ ...contract, strength: evaluateContractHand(hand, contract) }));
  choices.sort((a, b) => b.strength - a.strength);
  return choices[0];
}

/**
 * Contra may be declared by either player on the opposing team,
 * but only while the bazaar is still open.
 */
function canDeclareContra(context) {
  if (!context || context.phase !== 'bazaar') return false;
  const { playerTeam, contractTeam } = context;
  return (playerTeam === 0 || playerTeam === 1) &&
    (contractTeam === 0 || contractTeam === 1) &&
    playerTeam !== contractTeam;
}

/**
 * Recontra is available only after a contra, during the bazaar,
 * to a player on the team that owns the contract.
 */
function canDeclareRecontra(context) {
  if (!context || context.phase !== 'bazaar' || context.contraDeclared !== true) return false;
  const { playerTeam, contractTeam } = context;
  return (playerTeam === 0 || playerTeam === 1) &&
    (contractTeam === 0 || contractTeam === 1) &&
    playerTeam === contractTeam;
}

const BlotRules = { SUITS, RANKS, team, rankValue, beats, legalCards, chooseBotCard, cardPoints, fourKindSai, findCombinations, getCapotRaise, calculateSai, comboStrength, compareCombo, getPartnerRaise, bidTargetPoints, isValidBid, canOutbid, createBazaarState, applyBazaarAction, compareBids, evaluateContractHand, chooseBotContract, canDeclareContra, canDeclareRecontra };
if (typeof module !== 'undefined' && module.exports) module.exports = BlotRules;
if (typeof window !== 'undefined') window.BlotRules = BlotRules;

})();
