'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { io } = require('socket.io-client');
const Engine = require('../online-engine');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(err => err ? reject(err) : resolve(port));
    });
  });
}

function event(socket, name, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(name, onEvent);
      reject(new Error('Timed out waiting for Socket.IO event: ' + name));
    }, timeoutMs);
    function onEvent(value) {
      clearTimeout(timer);
      resolve(value);
    }
    socket.once(name, onEvent);
  });
}

async function waitForHealth(url, child) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error('Server exited before becoming healthy.');
    try {
      const response = await fetch(url + '/api/health');
      if (response.ok) return response.json();
    } catch (_error) {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('Server did not become healthy in 20 seconds.');
}

test('quick matchmaking automatically starts a deal for four separate online clients', { timeout: 45000 }, async () => {
  const port = await freePort();
  const baseUrl = 'http://127.0.0.1:' + port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-data-'));
  const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-music-'));
  fs.writeFileSync(path.join(dataDir, 'admin-config.json'), JSON.stringify({ targetScore: 151, contraEnabled: true }));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'online-integration-test-secret-which-is-long-enough-123456',
      ADMIN_PASSWORD: 'integration-test-admin-password',
      AB_DATA_DIR: dataDir,
      AB_MUSIC_DIR: musicDir
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const clients = [];
  const clientIndexByUsername = new Map();
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  try {
    const health = await waitForHealth(baseUrl, child);
    assert.equal(health.ok, true);

    for (let i = 0; i < 4; i++) {
      const username = 'smoke' + process.pid + '_' + i;
      clientIndexByUsername.set(username, i);
      const response = await fetch(baseUrl + '/api/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'test-password-123' })
      });
      const account = await response.json();
      assert.equal(response.ok, true, account.error || 'Registration failed');

      const socket = io(baseUrl, { auth: { token: account.token }, reconnection: false, timeout: 8000 });
      clients.push(socket);
      await event(socket, 'connect');
    }

    // Quick matchmaking must put all four users into one waiting table and auto-start on player four.
    const joinedPromises = clients.map(client => event(client, 'room:joined'));
    const stateEvents = clients.map(client => event(client, 'game:state'));
    for (const client of clients) client.emit('matchmaking:join');
    const joinedRooms = await Promise.all(joinedPromises);
    const room = joinedRooms.reduce((latest, joined) => joined.players.length > latest.players.length ? joined : latest);
    assert.ok(joinedRooms.every(joined => joined.code === room.code), 'All four quick-match clients must join the same room.');
    assert.equal(room.matchmaking, true);

    const gameStatesByClient = await Promise.all(stateEvents);
    const clientBySeat = Array(4);
    const gameStates = Array(4);
    for (const player of room.players) {
      const clientIndex = clientIndexByUsername.get(player.username);
      assert.notEqual(clientIndex, undefined, 'Every occupied seat must map to a connected client');
      clientBySeat[player.seat] = clients[clientIndex];
      gameStates[player.seat] = gameStatesByClient[clientIndex];
    }

    assert.equal(gameStates.length, 4);
    for (const state of gameStates) {
      assert.equal(state.phase, 'bazaar');
      assert.equal(state.hand.length, 8);
      assert.deepEqual(state.counts, [8, 8, 8, 8]);
      assert.equal(state.players.length, 4);
    }

    // A fifth player must not be inserted into a deal that is already running.
    const fifthResponse = await fetch(baseUrl + '/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'smoke' + process.pid + '_4', password: 'test-password-123' })
    });
    const fifthAccount = await fifthResponse.json();
    assert.equal(fifthResponse.ok, true, fifthAccount.error || 'Fifth registration failed');
    const fifth = io(baseUrl, { auth: { token: fifthAccount.token }, reconnection: false, timeout: 8000 });
    clients.push(fifth);
    await event(fifth, 'connect');

    const rejectedJoin = event(fifth, 'app:error');
    fifth.emit('room:join', room.code);
    assert.match(await rejectedJoin, /раздача уже началась/i);

    const separateRoom = event(fifth, 'room:joined');
    fifth.emit('matchmaking:join');
    const matched = await separateRoom;
    assert.notEqual(matched.code, room.code, 'Quick matchmaking must not place a player in an active deal.');

    // The original four players can still send actions after a fifth player is rejected.
    const before = gameStates[0].revision;
    const wrongSeat = (gameStates[0].turn + 1) % 4;
    const actionError = event(clientBySeat[wrongSeat], 'app:error');
    clientBySeat[wrongSeat].emit('game:action', { type: 'play', card: { s: '♠', r: '7' } });
    const errorText = await actionError;
    assert.match(errorText, /Сейчас ход другого игрока|Нельзя ходить|Этой карты нет/i);
    assert.ok(before >= 1, 'Started game must have a valid revision.');

    // Play a complete round through Socket.IO, not by calling the engine directly.
    async function sendAction(seat, action) {
      const pending = clientBySeat.map(client => event(client, 'game:state'));
      clientBySeat[seat].emit('game:action', action);
      return Promise.all(pending);
    }

    let states = gameStates;
    const bidder = states[0].turn;
    states = await sendAction(bidder, { type: 'bid', level: 8, trump: '♠' });
    for (let pass = 0; pass < 3; pass++) {
      states = await sendAction(states[0].turn, { type: 'pass' });
    }
    assert.equal(states[0].phase, 'play');
    assert.equal(states[0].turn, bidder, 'The winning bidder must lead the first trick.');

    let actions = 0;
    while (states[0].phase === 'play') {
      assert.ok(actions < 32, 'A round must finish within 32 card plays.');
      const seat = states[0].turn;
      const view = states[seat];
      const partialGame = {
        hands: [[], [], [], []],
        trick: view.trick,
        boy: view.boy,
        trump: view.trump
      };
      partialGame.hands[seat] = view.hand;
      const legal = Engine.legalCards(partialGame, seat);
      assert.ok(legal.length > 0, 'The player whose turn it is must have a legal card.');
      states = await sendAction(seat, { type: 'play', card: legal[0] });
      actions++;
    }

    assert.equal(states[0].phase, 'roundEnd');
    assert.equal(states[0].trickNo, 8);
    assert.deepEqual(states[0].counts, [0, 0, 0, 0]);
    assert.ok(states[0].scores.some(score => score > 0), 'The completed round must update the score.');

    // Admin changes during an active match must only affect the next match, not its later deals.
    const previousScores = states[0].scores.slice();
    fs.writeFileSync(path.join(dataDir, 'admin-config.json'), JSON.stringify({ targetScore: 51, contraEnabled: false }));
    const nextDealPending = clientBySeat.map(client => event(client, 'game:state'));
    const hostClientIndex = clientIndexByUsername.get(room.host);
    assert.notEqual(hostClientIndex, undefined, 'Room host must map to an authenticated client');
    clients[hostClientIndex].emit('game:next');
    states = await Promise.all(nextDealPending);
    assert.equal(states[0].phase, 'bazaar');
    assert.deepEqual(states[0].scores, previousScores);
    assert.deepEqual(states[0].counts, [8, 8, 8, 8]);
    for (const state of states) {
      assert.equal(state.target, 151, 'A target-score edit must not change an active match between deals');
      assert.equal(state.rules.contraEnabled, true, 'An admin rule edit must only apply to the next match');
    }
  } catch (error) {
    if (stderr) error.message += '\nServer stderr:\n' + stderr;
    throw error;
  } finally {
    for (const client of clients) client.disconnect();
    child.kill('SIGTERM');
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(musicDir, { recursive: true, force: true });
  }
});
