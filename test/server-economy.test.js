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
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}
function waitFor(emitter, event, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timeout waiting for ' + event)); }, timeout);
    const handler = value => { cleanup(); resolve(value); };
    const cleanup = () => { clearTimeout(timer); emitter.off(event, handler); };
    emitter.on(event, handler);
  });
}
function waitForRoomCount(socket, count, expectedHost, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timeout waiting for room with ' + count + ' players')); }, timeout);
    const handler = room => {
      if (room.players.length !== count || (expectedHost && room.host !== expectedHost)) return;
      cleanup();
      resolve(room);
    };
    const cleanup = () => { clearTimeout(timer); socket.off('room:update', handler); };
    socket.on('room:update', handler);
  });
}
async function waitHealth(url, child) {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error('Server exited: ' + child.exitCode);
    try { const r = await fetch(url + '/api/health'); if (r.ok) return; } catch (_) {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Server did not become healthy');
}

test('quick match charges each player once, reconnect is free, and winners receive 150 chips each exactly once', async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-'));
  fs.writeFileSync(path.join(dir, 'admin-config.json'), JSON.stringify({ targetScore: 51 }));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(port), JWT_SECRET: 'test-secret-that-is-long-enough-for-integration-tests', AB_DATA_DIR: dir, AB_MUSIC_DIR: path.join(dir, 'music') },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const sockets = [];
  let stderr = '';
  child.stderr.on('data', b => { stderr += b.toString(); });
  t.after(async () => {
    for (const s of sockets) s.disconnect();
    child.kill('SIGTERM');
    await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitHealth(base, child);

  const players = [];
  for (let i = 0; i < 4; i++) {
    const username = 'quick' + i + '_' + Date.now();
    const response = await fetch(base + '/api/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'strong-pass-123' })
    });
    assert.equal(response.status, 200, stderr);
    const account = await response.json();
    assert.equal((await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + account.token } })).json()).chips, 1000);
    const socket = io(base, { auth: { token: account.token }, transports: ['websocket'] });
    sockets.push(socket);
    const connected = waitFor(socket, 'connect');
    const ready = waitFor(socket, 'lobby:ready');
    await connected;
    await ready;
    players.push({ username, token: account.token, socket });
  }

  // First three players wait at the table: no entry fee is charged yet.
  const waitingJoins = players.slice(0, 3).map(p => waitFor(p.socket, 'room:joined'));
  for (let i = 0; i < 3; i++) players[i].socket.emit('matchmaking:join');
  await Promise.all(waitingJoins);
  for (const p of players.slice(0, 3)) {
    const me = await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } });
    assert.equal((await me.json()).chips, 1000);
  }

  const gameStates = players.map(p => waitFor(p.socket, 'game:state', 10000));
  players[3].socket.emit('matchmaking:join');
  const joined = await waitFor(players[3].socket, 'room:joined');
  const states = await Promise.all(gameStates);
  assert.equal(states.length, 4);
  assert.ok(states.every(g => g.phase === 'bazaar' && g.hand.length === 8));
  const code = joined.code;

  for (const p of players) {
    const me = await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } });
    assert.equal((await me.json()).chips, 900);
  }

  // Rejoin the same seat after a transient disconnect; the same match must not be charged twice.
  const original = players[0];
  original.socket.disconnect();
  const reconnected = io(base, { auth: { token: original.token }, transports: ['websocket'] });
  sockets.push(reconnected);
  const connectedAgain = waitFor(reconnected, 'connect');
  const readyAgain = waitFor(reconnected, 'lobby:ready');
  await connectedAgain;
  await readyAgain;
  const restored = waitFor(reconnected, 'game:state');
  const joinedAgain = waitFor(reconnected, 'room:joined');
  reconnected.emit('room:join', code);
  await joinedAgain;
  const restoredState = await restored;
  assert.equal(restoredState.phase, 'bazaar');
  original.socket = reconnected;
  const afterReconnect = await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + original.token } });
  assert.equal((await afterReconnect.json()).chips, 900);

  const seatPlayers = Array(4);
  for (const p of joined.players) seatPlayers[p.seat] = players.find(x => x.username === p.username);
  assert.ok(seatPlayers.every(Boolean), 'All four seats must map to authenticated clients');
  let current = states;
  const payoutPromises = seatPlayers.map(p => waitFor(p.socket, 'match:payout', 120000));
  const payoutResult = Promise.all(payoutPromises);
  payoutResult.catch(() => {}); // Keep the rejection handled while the simulated match runs.

  async function sendAction(seat, action) {
    const next = seatPlayers.map(p => waitFor(p.socket, 'game:state', 15000));
    seatPlayers[seat].socket.emit('game:action', action);
    current = await Promise.all(next);
    return current[0];
  }
  async function nextDeal() {
    const next = seatPlayers.map(p => waitFor(p.socket, 'game:state', 15000));
    seatPlayers[0].socket.emit('game:next');
    current = await Promise.all(next);
  }

  let actions = 0;
  while (current[0].phase !== 'finished' && actions < 600) {
    const g = current[0];
    if (g.phase === 'bazaar') {
      const action = g.bid === 0
        ? { type: 'bid', level: 8, trump: '♠' }
        : { type: 'pass' };
      await sendAction(g.turn, action);
      actions++;
    } else if (g.phase === 'play') {
      const seat = g.turn;
      const playerIndex = seatPlayers.findIndex(p => p.username === joined.players.find(x => x.seat === seat).username);
      const hand = current[playerIndex].hand;
      const hands = [[], [], [], []];
      hands[seat] = hand;
      const legal = Engine.legalCards({ hands, trick: g.trick, boy: g.boy, trump: g.trump }, seat);
      assert.ok(legal.length > 0, 'There must be at least one legal card for the active player');
      await sendAction(seat, { type: 'play', card: legal[0] });
      actions++;
    } else if (g.phase === 'roundEnd' || g.phase === 'redeal') {
      await nextDeal();
      actions++;
    } else {
      throw new Error('Unexpected game phase: ' + g.phase);
    }
  }
  assert.equal(current[0].phase, 'finished', 'The match must reach its configured target score');
  const payoutNotices = await payoutResult;
  const finalScores = current[0].scores;
  const winningTeam = finalScores[0] > finalScores[1] ? 0 : finalScores[1] > finalScores[0] ? 1 : -1;
  if (winningTeam === -1) {
    assert.ok(payoutNotices.every(x => x.winningTeam === -1 && x.refunded === true),
      'A tied match must refund all four entry fees');
  } else {
    assert.ok(payoutNotices.every(x => x.winningTeam === winningTeam && x.amountPerWinner === 150),
      'Both winners must receive exactly 150 chips');
  }

  for (const p of seatPlayers) {
    const me = await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } });
    const data = await me.json();
    const expected = winningTeam === -1 ? 1000 : (seatPlayers.indexOf(p) % 2 === winningTeam ? 1050 : 900);
    assert.equal(data.chips, expected,
      winningTeam === -1
        ? 'A tied match refunds the 100-chip entry to every player'
        : 'Only the two winners receive 150 chips; every player paid the 100-chip entry once');
  }

  // Rejoining the completed room must not trigger a second prize payment.
  const walletBefore = await Promise.all(seatPlayers.map(async p => (await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } })).json()).chips));
  const reconnectPlayer = seatPlayers[0];
  reconnectPlayer.socket.disconnect();
  const finalReconnect = io(base, { auth: { token: reconnectPlayer.token }, transports: ['websocket'] });
  sockets.push(finalReconnect);
  const connectFinal = waitFor(finalReconnect, 'connect');
  const readyFinal = waitFor(finalReconnect, 'lobby:ready');
  await connectFinal;
  await readyFinal;
  const gameFinal = waitFor(finalReconnect, 'game:state');
  const joinedFinal = waitFor(finalReconnect, 'room:joined');
  finalReconnect.emit('room:join', code);
  await joinedFinal;
  assert.equal((await gameFinal).phase, 'finished');
  reconnectPlayer.socket = finalReconnect;
  const walletAfter = await Promise.all(seatPlayers.map(async p => (await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } })).json()).chips));
  assert.deepEqual(walletAfter, walletBefore, 'A second reconnect must not repeat the winner payout');

  // A manually created room must use the same 100-chip fee and charge only once.
  const createdRoom = waitFor(seatPlayers[0].socket, 'room:created');
  seatPlayers[0].socket.emit('room:create');
  const manualRoom = await createdRoom;
  const manualJoins = seatPlayers.slice(1).map(p => waitFor(p.socket, 'room:joined'));
  for (const p of seatPlayers.slice(1)) p.socket.emit('room:join', manualRoom.code);
  await Promise.all(manualJoins);
  const manualStates = seatPlayers.map(p => waitFor(p.socket, 'game:state', 15000));
  seatPlayers[0].socket.emit('game:start');
  const startedManual = await Promise.all(manualStates);
  assert.ok(startedManual.every(g => g.phase === 'bazaar' && g.hand.length === 8));

  const duplicateStartError = waitFor(seatPlayers[0].socket, 'app:error');
  seatPlayers[0].socket.emit('game:start');
  assert.match(await duplicateStartError, /Раздача уже идёт/);
  const walletAfterManual = await Promise.all(seatPlayers.map(async p => (await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } })).json()).chips));
  assert.deepEqual(walletAfterManual, walletBefore.map(chips => chips - 100),
    'A manual room also charges 100 once; an extra start request must not charge again');

  // A low-balance creator is removed from quick match; the host transfers to a funded player.
  const usersFile = path.join(dir, 'users.json');
  const storedUsers = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
  storedUsers[seatPlayers[0].username.toLocaleLowerCase()].chips = 50;
  fs.writeFileSync(usersFile, JSON.stringify(storedUsers, null, 2));
  const poorError = waitFor(seatPlayers[0].socket, 'app:error');
  const waitingRoomPromise = waitForRoomCount(seatPlayers[1].socket, 3, seatPlayers[1].username);
  for (const p of seatPlayers) {
    const joinedQueue = waitFor(p.socket, 'room:joined');
    p.socket.emit('matchmaking:join');
    await joinedQueue;
  }
  assert.match(await poorError, /Недостаточно фишек/);
  const waitingRoom = await waitingRoomPromise;
  assert.equal(waitingRoom.host, seatPlayers[1].username,
    'The first funded player must become host after the underfunded creator is removed');

  // A replacement player fills the free seat; only the four funded players pay.
  const replacementUsername = 'replacement_' + Date.now();
  const replacementResponse = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: replacementUsername, password: 'strong-pass-123' })
  });
  assert.equal(replacementResponse.status, 200);
  const replacementAccount = await replacementResponse.json();
  const replacement = io(base, { auth: { token: replacementAccount.token }, transports: ['websocket'] });
  sockets.push(replacement);
  const replacementConnected = waitFor(replacement, 'connect');
  const replacementReady = waitFor(replacement, 'lobby:ready');
  await replacementConnected;
  await replacementReady;
  const replacementJoined = waitFor(replacement, 'room:joined');
  const replacementStates = [seatPlayers[1], seatPlayers[2], seatPlayers[3], { socket: replacement }]
    .map(p => waitFor(p.socket, 'game:state', 15000));
  replacement.emit('matchmaking:join');
  const newRoom = await replacementJoined;
  const replacementStarted = await Promise.all(replacementStates);
  assert.equal(newRoom.code, waitingRoom.code);
  assert.ok(replacementStarted.every(g => g.phase === 'bazaar' && g.hand.length === 8));

  const poorWallet = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + seatPlayers[0].token } })).json();
  assert.equal(poorWallet.chips, 50, 'An underfunded player is not charged');
  for (const p of seatPlayers.slice(1)) {
    const me = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } })).json();
    assert.equal(me.chips, walletAfterManual[seatPlayers.indexOf(p)] - 100);
  }
  const replacementWallet = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + replacementAccount.token } })).json();
  assert.equal(replacementWallet.chips, 900);
});

test('server restart refunds entry fees from unfinished matches exactly once', async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-restart-'));
  const env = {
    ...process.env,
    PORT: String(port),
    JWT_SECRET: 'restart-test-secret-that-is-long-enough-for-integration',
    AB_DATA_DIR: dir,
    AB_MUSIC_DIR: path.join(dir, 'music')
  };
  let child;
  const sockets = [];
  async function startServer() {
    child = spawn(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    await waitHealth(base, child);
  }
  async function stopServer() {
    if (!child || child.exitCode !== null) return;
    child.kill('SIGTERM');
    await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
  t.after(async () => {
    sockets.forEach(s => s.disconnect());
    await stopServer();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  await startServer();
  const accounts = [];
  for (let i = 0; i < 4; i++) {
    const username = 'restart' + i + '_' + Date.now();
    const response = await fetch(base + '/api/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'strong-pass-123' })
    });
    assert.equal(response.status, 200);
    const account = await response.json();
    accounts.push({ username, token: account.token });
    const socket = io(base, { auth: { token: account.token }, transports: ['websocket'] });
    sockets.push(socket);
    const connected = waitFor(socket, 'connect');
    await connected;
  }

  const joined = sockets.map(s => waitFor(s, 'room:joined'));
  const states = sockets.map(s => waitFor(s, 'game:state'));
  sockets.forEach(s => s.emit('matchmaking:join'));
  await Promise.all(joined);
  const started = await Promise.all(states);
  assert.ok(started.every(g => g.phase === 'bazaar'));
  for (const account of accounts) {
    const me = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + account.token } })).json();
    assert.equal(me.chips, 900);
  }

  sockets.forEach(s => s.disconnect());
  await stopServer();
  await startServer();

  // Existing auth tokens remain valid; wallet entries are refunded by the startup recovery.
  for (const account of accounts) {
    const me = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + account.token } })).json();
    assert.equal(me.chips, 1000, 'An unfinished match must refund the 100-chip entry fee after restart');
  }

  await stopServer();
  await startServer();
  for (const account of accounts) {
    const me = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + account.token } })).json();
    assert.equal(me.chips, 1000, 'Restart recovery must not refund the same match a second time');
  }
});

test('administrator closing an active paid match refunds all entries exactly once', async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-admin-refund-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'admin-refund-secret-that-is-long-enough-for-integration',
      ADMIN_PASSWORD: 'secure-admin-refund-password',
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
  for (let i = 0; i < 4; i++) {
    const username = 'close' + i + '_' + Date.now();
    const response = await fetch(base + '/api/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'strong-pass-123' })
    });
    assert.equal(response.status, 200);
    const account = await response.json();
    const socket = io(base, { auth: { token: account.token }, transports: ['websocket'] });
    sockets.push(socket);
    const ready = waitFor(socket, 'lobby:ready');
    await waitFor(socket, 'connect');
    await ready;
    players.push({ username, token: account.token, socket });
  }

  const created = waitFor(players[0].socket, 'room:created');
  players[0].socket.emit('room:create');
  const room = await created;
  const joins = players.slice(1).map(p => waitFor(p.socket, 'room:joined'));
  // Register state listeners before the fourth player joins: a full room now
  // starts automatically as soon as that final join is accepted.
  const started = players.map(p => waitFor(p.socket, 'game:state'));
  for (const p of players.slice(1)) p.socket.emit('room:join', room.code);
  await Promise.all(joins);
  const states = await Promise.all(started);
  assert.ok(states.every(g => g.phase === 'bazaar'));
  for (const p of players) {
    const wallet = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } })).json();
    assert.equal(wallet.chips, 900);
  }

  const login = await fetch(base + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'secure-admin-refund-password' })
  });
  assert.equal(login.status, 200);
  const admin = await login.json();
  const headers = { authorization: 'Bearer ' + admin.token };
  const closed = await fetch(base + '/api/admin/rooms/' + room.code, { method: 'DELETE', headers });
  assert.equal(closed.status, 200);

  for (const p of players) {
    const wallet = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } })).json();
    assert.equal(wallet.chips, 1000, 'Admin closure must refund the entry fee for an unfinished match');
  }
  const repeatedClose = await fetch(base + '/api/admin/rooms/' + room.code, { method: 'DELETE', headers });
  assert.equal(repeatedClose.status, 404);
  for (const p of players) {
    const wallet = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } })).json();
    assert.equal(wallet.chips, 1000, 'Closing a missing room must not refund the same match again');
  }
});

test('reconnected player keeps the same seat after the expired disconnect timer fires', async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-reconnect-grace-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'reconnect-grace-secret-long-enough-for-integration',
      ADMIN_PASSWORD: 'secure-reconnect-admin-password',
      AB_DATA_DIR: dir,
      AB_MUSIC_DIR: path.join(dir, 'music'),
      AB_RECONNECT_GRACE_MS: '100'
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

  async function createPlayer(username) {
    const response = await fetch(base + '/api/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'strong-pass-123' })
    });
    assert.equal(response.status, 200);
    const account = await response.json();
    const socket = io(base, { auth: { token: account.token }, transports: ['websocket'] });
    sockets.push(socket);
    const ready = waitFor(socket, 'lobby:ready');
    await waitFor(socket, 'connect');
    await ready;
    return { username: account.username, token: account.token, socket };
  }

  const host = await createPlayer('graceHost_' + Date.now());
  const returning = await createPlayer('graceReturn_' + Date.now());
  const newcomer = await createPlayer('graceNew_' + Date.now());

  const created = waitFor(host.socket, 'room:created');
  host.socket.emit('room:create');
  const room = await created;
  const returningJoined = waitFor(returning.socket, 'room:joined');
  returning.socket.emit('room:join', room.code);
  await returningJoined;
  const originalSeat = room.players.find(p => p.username === returning.username)?.seat ?? 1;

  returning.socket.disconnect();
  const reconnected = io(base, { auth: { token: returning.token }, transports: ['websocket'] });
  sockets.push(reconnected);
  const ready = waitFor(reconnected, 'lobby:ready');
  await waitFor(reconnected, 'connect');
  await ready;
  const rejoined = waitFor(reconnected, 'room:joined');
  reconnected.emit('room:join', room.code);
  await rejoined;

  // Wait beyond the old disconnect timer. It must not delete the reconnected seat.
  await new Promise(resolve => setTimeout(resolve, 350));
  const newcomerJoined = waitFor(newcomer.socket, 'room:joined');
  newcomer.socket.emit('room:join', room.code);
  const updatedRoom = await newcomerJoined;
  const returningSeat = updatedRoom.players.find(p => p.username === returning.username);
  const newcomerSeat = updatedRoom.players.find(p => p.username === newcomer.username);
  assert.ok(returningSeat, 'The returning player must still occupy their original seat. Room snapshot: ' + JSON.stringify(updatedRoom));
  assert.equal(returningSeat.seat, originalSeat);
  assert.ok(newcomerSeat);
  assert.notEqual(newcomerSeat.seat, originalSeat);
  assert.equal(returningSeat.connected, true);
});
