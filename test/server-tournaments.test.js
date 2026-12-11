'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io } = require('socket.io-client');
const Engine = require('../online-engine');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}
function event(socket, name, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timeout waiting for ' + name)); }, timeout);
    const handler = value => { cleanup(); resolve(value); };
    const cleanup = () => { clearTimeout(timer); socket.off(name, handler); };
    socket.on(name, handler);
  });
}
function eventWhere(socket, name, predicate, timeout = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timeout waiting for matching ' + name)); }, timeout);
    const handler = value => {
      if (!predicate(value)) return;
      cleanup();
      resolve(value);
    };
    const cleanup = () => { clearTimeout(timer); socket.off(name, handler); };
    socket.on(name, handler);
  });
}
async function waitHealth(url, child) {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error('Server exited: ' + child.exitCode);
    try { const response = await fetch(url + '/api/health'); if (response.ok) return; } catch (_) {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Server did not become healthy');
}
function collectFinalStates(players, knownSemiFinalists) {
  return new Promise((resolve, reject) => {
    const states = new Map();
    const handlers = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for all four final game states'));
    }, 20000);
    function cleanup() {
      clearTimeout(timer);
      for (const [socket, handler] of handlers) socket.off('game:state', handler);
    }
    for (const player of players) {
      const handler = state => {
        if (state.phase !== 'bazaar' || !Array.isArray(state.players) ||
            !state.players.some(item => knownSemiFinalists.includes(item.username))) return;
        states.set(player.username, state);
        if (states.size === 4) {
          cleanup();
          resolve(states);
        }
      };
      handlers.push([player.socket, handler]);
      player.socket.on('game:state', handler);
    }
  });
}
function collectFinalRooms(players, previousRoomCodes) {
  return new Promise((resolve, reject) => {
    const rooms = new Map();
    const handlers = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for the four final-room participants'));
    }, 30000);
    function cleanup() {
      clearTimeout(timer);
      for (const [socket, handler] of handlers) socket.off('room:joined', handler);
    }
    for (const player of players) {
      const handler = room => {
        if (!room || room.tournament !== true || previousRoomCodes.includes(room.code)) return;
        rooms.set(player.username, room);
        if (rooms.size === 4) {
          cleanup();
          resolve([...rooms.values()]);
        }
      };
      handlers.push([player.socket, handler]);
      player.socket.on('room:joined', handler);
    }
  });
}

async function playMatch(matchPlayers, initialStates) {
  let states = initialStates.slice();
  async function sendAction(seat, action) {
    const pending = matchPlayers.map(player => event(player.socket, 'game:state', 15000));
    matchPlayers[seat].socket.emit('game:action', action);
    states = await Promise.all(pending);
  }
  async function nextDeal() {
    const pending = matchPlayers.map(player => event(player.socket, 'game:state', 15000));
    matchPlayers[0].socket.emit('game:next');
    states = await Promise.all(pending);
  }

  let actions = 0;
  while (states[0].phase !== 'finished' && actions < 600) {
    const game = states[0];
    if (game.phase === 'bazaar') {
      await sendAction(game.turn, game.bid === 0
        ? { type: 'bid', level: 8, trump: '♠' }
        : { type: 'pass' });
    } else if (game.phase === 'play') {
      const seat = game.turn;
      const partial = { hands: [[], [], [], []], trick: game.trick, boy: game.boy, trump: game.trump };
      partial.hands[seat] = states[seat].hand;
      const legal = Engine.legalCards(partial, seat);
      assert.ok(legal.length > 0, 'The active tournament player must have a legal card');
      await sendAction(seat, { type: 'play', card: legal[0] });
    } else if (game.phase === 'roundEnd' || game.phase === 'redeal') {
      await nextDeal();
    } else {
      throw new Error('Unexpected tournament game phase: ' + game.phase);
    }
    actions++;
  }
  assert.equal(states[0].phase, 'finished', 'Tournament match must finish at the configured score');
  return states;
}

test('eight-player tournament runs two semifinals and a final, announces champions, and never charges chips', { timeout: 120000 }, async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-tournament-'));
  fs.writeFileSync(path.join(dir, 'admin-config.json'), JSON.stringify({ targetScore: 51 }));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'tournament-test-secret-long-enough-for-integration',
      ADMIN_PASSWORD: 'secure-tournament-admin-password',
      AB_DATA_DIR: dir,
      AB_MUSIC_DIR: path.join(dir, 'music')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const sockets = [];
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  t.after(async () => {
    sockets.forEach(socket => socket.disconnect());
    child.kill('SIGTERM');
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitHealth(base, child);

  const players = [];
  for (let i = 0; i < 8; i++) {
    const username = 'cup' + i + '_' + Date.now();
    const response = await fetch(base + '/api/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'strong-pass-123' })
    });
    assert.equal(response.status, 200, stderr);
    const account = await response.json();
    const socket = io(base, { auth: { token: account.token }, transports: ['websocket'] });
    sockets.push(socket);
    const ready = event(socket, 'lobby:ready');
    await event(socket, 'connect');
    await ready;
    players.push({ username: account.username, token: account.token, socket });
  }

  for (let i = 0; i < 7; i++) {
    const state = event(players[i].socket, 'tournament:state');
    players[i].socket.emit('tournament:join');
    const tournamentState = await state;
    assert.equal(tournamentState.status, 'registration');
    assert.equal(tournamentState.participants.length, i + 1);
    assert.equal(tournamentState.format.includes('8 игроков'), true);
  }

  const roomJoinPromises = players.map(player => event(player.socket, 'room:joined', 20000));
  const initialGameStates = players.map(player => event(player.socket, 'game:state', 20000));
  const inProgressUpdate = eventWhere(players[7].socket, 'tournaments:update',
    list => list.some(item => item.status === 'in_progress' && item.participants.length === 8));
  const lastRegistration = event(players[7].socket, 'tournament:state');
  players[7].socket.emit('tournament:join');
  const registration = await lastRegistration;
  assert.equal(registration.participants.length, 8);
  const startedList = await inProgressUpdate;
  const startedTournament = startedList.find(item => item.participants.length === 8 && item.status === 'in_progress');
  assert.equal(startedTournament.rounds[0].matches.length, 2);
  assert.equal(startedTournament.rounds[1].matches.length, 0);
  const blockedSearch = event(players[0].socket, 'app:error');
  players[0].socket.emit('matchmaking:join');
  assert.match(await blockedSearch, /участвуешь в турнире/i,
    'Players must not leave the bracket for a normal quick match between rounds');

  const initialRooms = await Promise.all(roomJoinPromises);
  const allInitialStates = await Promise.all(initialGameStates);
  const firstRoomCode = initialRooms[0].code;
  const secondRoomCode = initialRooms.find(room => room.code !== firstRoomCode).code;

  // A tournament player must be able to reconnect to their own active semifinal room.
  const recoveringPlayer = players[0];
  recoveringPlayer.socket.disconnect();
  const replacementSocket = io(base, {
    auth: { token: recoveringPlayer.token },
    transports: ['websocket']
  });
  sockets.push(replacementSocket);
  const reconnected = event(replacementSocket, 'connect');
  const readyAgain = event(replacementSocket, 'lobby:ready');
  await Promise.all([reconnected, readyAgain]);
  const restoredRoomPromise = event(replacementSocket, 'room:joined');
  const restoredGamePromise = event(replacementSocket, 'game:state');
  replacementSocket.emit('room:join', firstRoomCode);
  const [restoredRoom, restoredGame] = await Promise.all([restoredRoomPromise, restoredGamePromise]);
  assert.equal(restoredRoom.code, firstRoomCode);
  assert.equal(restoredGame.phase, 'bazaar');
  assert.equal(restoredGame.hand.length, 8);
  recoveringPlayer.socket = replacementSocket;
  assert.ok(initialRooms.slice(0, 4).every(room => room.code === firstRoomCode));
  assert.ok(initialRooms.slice(4, 8).every(room => room.code === secondRoomCode));
  assert.notEqual(firstRoomCode, secondRoomCode);
  assert.ok(initialRooms.every(room => room.tournament === true));
  assert.ok(allInitialStates.every(game => game.phase === 'bazaar' && game.hand.length === 8));

  for (const player of players) {
    const wallet = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + player.token } })).json();
    assert.equal(wallet.chips, 1000, 'Free tournaments must not charge the standard match entry fee');
  }

  const firstMatchPlayers = players.slice(0, 4);
  const firstMatchStates = allInitialStates.slice(0, 4);
  const firstFinalStates = await playMatch(firstMatchPlayers, firstMatchStates);
  const semifinalOneScores = firstFinalStates[0].scores;
  const semifinalOneWinner = semifinalOneScores[0] === semifinalOneScores[1]
    ? (firstFinalStates[0].tricks[0] === firstFinalStates[0].tricks[1] ? -1 : (firstFinalStates[0].tricks[0] > firstFinalStates[0].tricks[1] ? 0 : 1))
    : (semifinalOneScores[0] > semifinalOneScores[1] ? 0 : 1);
  assert.notEqual(semifinalOneWinner, -1, 'Semifinal one must have a decisive result');
  const semifinalOneWinners = firstMatchPlayers.filter((player, seat) => seat % 2 === semifinalOneWinner).map(player => player.username);

  // The final-room listeners are registered after semifinal one has ended,
  // so only the future final can contain a semifinal-one winner.
  const finalStatesPromise = collectFinalStates(players, semifinalOneWinners);
  const finalRoomsPromise = collectFinalRooms(players, [firstRoomCode, secondRoomCode]);
  const finalResults = players.map(player => event(player.socket, 'tournament:result', 120000));

  const secondMatchPlayers = players.slice(4, 8);
  const secondMatchStates = allInitialStates.slice(4, 8);
  const secondFinalStates = await playMatch(secondMatchPlayers, secondMatchStates);
  const semifinalTwoScores = secondFinalStates[0].scores;
  const semifinalTwoWinner = semifinalTwoScores[0] === semifinalTwoScores[1]
    ? (secondFinalStates[0].tricks[0] === secondFinalStates[0].tricks[1] ? -1 : (secondFinalStates[0].tricks[0] > secondFinalStates[0].tricks[1] ? 0 : 1))
    : (semifinalTwoScores[0] > semifinalTwoScores[1] ? 0 : 1);
  assert.notEqual(semifinalTwoWinner, -1, 'Semifinal two must have a decisive result');

  const finalRoomEvents = await finalRoomsPromise;
  const finalStatesByUser = await finalStatesPromise;
  const finalRoom = finalRoomEvents[0];
  assert.ok(finalRoom && finalRoom.players.length === 4);
  const byUsername = new Map(players.map(player => [player.username, player]));
  const finalPlayers = Array(4);
  const finalInitialStates = Array(4);
  for (const member of finalRoom.players) {
    finalPlayers[member.seat] = byUsername.get(member.username);
    finalInitialStates[member.seat] = finalStatesByUser.get(member.username);
  }
  assert.ok(finalPlayers.every(Boolean));
  assert.ok(finalInitialStates.every(Boolean));
  assert.equal(finalInitialStates.every(game => game.phase === 'bazaar'), true);

  const finalCompletedStates = await playMatch(finalPlayers, finalInitialStates);
  const finalScores = finalCompletedStates[0].scores;
  const finalWinnerTeam = finalScores[0] === finalScores[1]
    ? (finalCompletedStates[0].tricks[0] === finalCompletedStates[0].tricks[1] ? -1 : (finalCompletedStates[0].tricks[0] > finalCompletedStates[0].tricks[1] ? 0 : 1))
    : (finalScores[0] > finalScores[1] ? 0 : 1);
  assert.notEqual(finalWinnerTeam, -1, 'Final must have a decisive result');
  const expectedChampions = finalPlayers.filter((player, seat) => seat % 2 === finalWinnerTeam).map(player => player.username).sort();

  const results = await Promise.all(finalResults);
  assert.ok(results.every(result => result.status === 'completed'));
  assert.ok(results.every(result => result.rounds[0].matches.every(match => match.status === 'completed')));
  assert.equal(results[0].rounds[1].matches[0].status, 'completed');
  assert.deepEqual(results[0].champions.sort(), expectedChampions);

  for (const player of players) {
    const wallet = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + player.token } })).json();
    assert.equal(wallet.chips, 1000, 'Tournament rounds and final must not change wallet balances');
  }

  const normalQueueJoin = event(players[0].socket, 'room:joined');
  players[0].socket.emit('matchmaking:join');
  const normalRoom = await normalQueueJoin;
  assert.equal(normalRoom.matchmaking, true,
    'After tournament completion, players must be released back to normal matchmaking');

  const adminLogin = await fetch(base + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'secure-tournament-admin-password' })
  });
  assert.equal(adminLogin.status, 200);
  const admin = await adminLogin.json();
  const overview = await (await fetch(base + '/api/admin/overview', {
    headers: { authorization: 'Bearer ' + admin.token }
  })).json();
  assert.equal(overview.rooms.length, 1,
    'Completed semifinal and final rooms must be removed; only the new normal queue room should remain');
});

test('admin cancellation of an eight-player tournament closes both semifinals and refunds no chips', async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-tournament-cancel-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'tournament-cancel-test-secret-long-enough',
      ADMIN_PASSWORD: 'secure-tournament-cancel-password',
      AB_DATA_DIR: dir,
      AB_MUSIC_DIR: path.join(dir, 'music')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const sockets = [];
  t.after(async () => {
    sockets.forEach(socket => socket.disconnect());
    child.kill('SIGTERM');
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitHealth(base, child);

  const players = [];
  for (let i = 0; i < 8; i++) {
    const response = await fetch(base + '/api/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'cancelCup' + i + '_' + Date.now(), password: 'strong-pass-123' })
    });
    assert.equal(response.status, 200);
    const account = await response.json();
    const socket = io(base, { auth: { token: account.token }, transports: ['websocket'] });
    sockets.push(socket);
    const ready = event(socket, 'lobby:ready');
    await event(socket, 'connect');
    await ready;
    players.push({ username: account.username, token: account.token, socket });
  }

  for (let i = 0; i < 7; i++) {
    const registered = event(players[i].socket, 'tournament:state');
    players[i].socket.emit('tournament:join');
    assert.equal((await registered).participants.length, i + 1);
  }
  const joins = players.map(player => event(player.socket, 'room:joined', 20000));
  const started = eventWhere(players[7].socket, 'tournaments:update',
    list => list.some(item => item.status === 'in_progress' && item.participants.length === 8));
  const last = event(players[7].socket, 'tournament:state');
  players[7].socket.emit('tournament:join');
  await last;
  await started;
  const joinedRooms = await Promise.all(joins);
  const roomCodes = [...new Set(joinedRooms.map(room => room.code))];
  assert.equal(roomCodes.length, 2, 'The bracket must create exactly two semifinal rooms');

  const login = await fetch(base + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'secure-tournament-cancel-password' })
  });
  assert.equal(login.status, 200);
  const admin = await login.json();
  const headers = { authorization: 'Bearer ' + admin.token };
  const cancelNotices = players.map(player => event(player.socket, 'tournament:cancelled'));
  const closed = await fetch(base + '/api/admin/rooms/' + roomCodes[0], { method: 'DELETE', headers });
  assert.equal(closed.status, 200);
  const cancellations = await Promise.all(cancelNotices);
  assert.ok(cancellations.every(result => result.status === 'cancelled'));
  const overview = await (await fetch(base + '/api/admin/overview', { headers })).json();
  assert.equal(overview.roomCount, 0, 'Both semifinal rooms must be removed after bracket cancellation');

  for (const player of players) {
    const wallet = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + player.token } })).json();
    assert.equal(wallet.chips, 1000, 'A free tournament cancellation must not touch the match wallet');
  }
});


test('players cannot join a tournament while their paid match is active', { timeout: 60000 }, async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-active-tournament-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'active-tournament-test-secret-long-enough-for-integration',
      AB_DATA_DIR: dir,
      AB_MUSIC_DIR: path.join(dir, 'music')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const sockets = [];
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  t.after(async () => {
    for (const socket of sockets) socket.disconnect();
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitHealth(base, child);

  const players = [];
  for (let i = 0; i < 4; i++) {
    const username = 'activeMatch' + i + '_' + Date.now();
    const response = await fetch(base + '/api/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'strong-pass-123' })
    });
    assert.equal(response.status, 200, stderr);
    const account = await response.json();
    const socket = io(base, { auth: { token: account.token }, transports: ['websocket'] });
    sockets.push(socket);
    const connected = event(socket, 'connect');
    const ready = event(socket, 'lobby:ready');
    await Promise.all([connected, ready]);
    players.push({ username, token: account.token, socket });
  }

  const created = event(players[0].socket, 'room:created');
  players[0].socket.emit('room:create');
  const room = await created;
  for (const player of players.slice(1, 3)) {
    const joined = event(player.socket, 'room:joined');
    player.socket.emit('room:join', room.code);
    await joined;
  }

  // The fourth player triggers the automatic start. Subscribe before that
  // join so the test cannot miss the initial game:state broadcast.
  const startStates = players.map(player => event(player.socket, 'game:state'));
  const fourthJoined = event(players[3].socket, 'room:joined');
  players[3].socket.emit('room:join', room.code);
  await fourthJoined;
  const states = await Promise.all(startStates);
  assert.ok(states.every(state => state.phase === 'bazaar' && state.hand.length === 8),
    'All four clients must remain in the same active paid match');

  for (const player of players) {
    const wallet = await (await fetch(base + '/api/me', {
      headers: { authorization: 'Bearer ' + player.token }
    })).json();
    assert.equal(wallet.chips, 900, 'The ordinary match entry must be charged exactly once');
  }

  const rejection = event(players[0].socket, 'app:error');
  players[0].socket.emit('tournament:join');
  const message = await rejection;
  assert.match(message, /заверши текущую партию/i);

  const tournamentList = event(players[0].socket, 'tournaments:list');
  players[0].socket.emit('tournaments:list');
  const tournaments = await tournamentList;
  assert.deepEqual(tournaments, [], 'The active match player must not be added to a tournament');

  for (const player of players) {
    const wallet = await (await fetch(base + '/api/me', {
      headers: { authorization: 'Bearer ' + player.token }
    })).json();
    assert.equal(wallet.chips, 900, 'Rejecting tournament registration must not change any wallet');
  }
});
