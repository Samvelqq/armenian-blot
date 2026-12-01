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

test('free four-player tournament auto-starts, completes, announces champions and does not charge chips', async t => {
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
  for (let i = 0; i < 4; i++) {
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
    players.push({ username, token: account.token, socket });
  }

  for (let i = 0; i < 3; i++) {
    const state = event(players[i].socket, 'tournament:state');
    players[i].socket.emit('tournament:join');
    const tState = await state;
    assert.equal(tState.status, 'registration');
    assert.equal(tState.participants.length, i + 1);
  }

  const roomJoined = players.map(p => event(p.socket, 'room:joined', 15000));
  const gameStates = players.map(p => event(p.socket, 'game:state', 15000));
  const fourthState = event(players[3].socket, 'tournament:state');
  const tournamentStarted = eventWhere(players[3].socket, 'tournaments:update',
    list => list.some(item => item.status === 'in_progress' && item.participants.includes(players[3].username)));
  players[3].socket.emit('tournament:join');
  const registration = await fourthState;
  assert.equal(registration.participants.length, 4);
  const startedList = await tournamentStarted;
  const tournament = startedList.find(item => item.participants.includes(players[3].username) && item.status === 'in_progress');
  assert.ok(tournament, 'The fourth participant must trigger an in-progress tournament');
  const rooms = await Promise.all(roomJoined);
  const statesByPlayer = await Promise.all(gameStates);
  assert.ok(rooms.every(r => r.tournament === true && r.code === rooms[0].code));
  assert.ok(statesByPlayer.every(g => g.phase === 'bazaar' && g.hand.length === 8));

  for (const p of players) {
    const me = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } })).json();
    assert.equal(me.chips, 1000, 'Free tournaments must not charge the standard match entry fee');
  }

  // Play a full real Socket.IO match to completion.
  let states = statesByPlayer;
  const results = players.map(p => event(p.socket, 'tournament:result', 120000));
  async function sendAction(seat, action) {
    const pending = players.map(p => event(p.socket, 'game:state', 15000));
    players[seat].socket.emit('game:action', action);
    states = await Promise.all(pending);
  }
  async function nextDeal() {
    const pending = players.map(p => event(p.socket, 'game:state', 15000));
    players[0].socket.emit('game:next');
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
      assert.ok(legal.length > 0);
      await sendAction(seat, { type: 'play', card: legal[0] });
    } else if (game.phase === 'roundEnd' || game.phase === 'redeal') {
      await nextDeal();
    } else {
      throw new Error('Unexpected tournament game phase: ' + game.phase);
    }
    actions++;
  }
  assert.equal(states[0].phase, 'finished');
  const finalScores = states[0].scores;
  const winnerTeam = finalScores[0] === finalScores[1] ? -1 : (finalScores[0] > finalScores[1] ? 0 : 1);
  const notices = await Promise.all(results);
  assert.ok(notices.every(r => r.status === 'completed'));
  if (winnerTeam >= 0) {
    const expected = players.filter((p, seat) => seat % 2 === winnerTeam).map(p => p.username);
    assert.deepEqual(notices[0].champions.sort(), expected.sort());
  } else {
    assert.deepEqual(notices[0].champions, []);
  }
  for (const p of players) {
    const me = await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + p.token } })).json();
    assert.equal(me.chips, 1000, 'Tournament completion must not alter wallet balances');
  }
});
