'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io } = require('socket.io-client');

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

function waitFor(emitter, name, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.off(name, handler);
      reject(new Error('Timed out waiting for ' + name));
    }, timeout);
    function handler(value) {
      clearTimeout(timer);
      resolve(value);
    }
    emitter.once(name, handler);
  });
}

async function waitForHealth(url, child, stderr) {
  const until = Date.now() + 20000;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error('Server exited: ' + child.exitCode + '\n' + stderr());
    try {
      const response = await fetch(url + '/api/health');
      if (response.ok) return;
    } catch (_error) {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error('Server did not become healthy. ' + stderr());
}

test('a four-player invite-code room automatically opens the same live deal for all clients', {
  timeout: 45000
}, async t => {
  const port = await freePort();
  const baseUrl = 'http://127.0.0.1:' + port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-invite-room-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'invite-room-integration-secret-long-enough-123456',
      ADMIN_PASSWORD: 'invite-room-admin-password',
      AB_DATA_DIR: dataDir,
      AB_MUSIC_DIR: path.join(dataDir, 'music')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const clients = [];
  let serverStderr = '';
  child.stderr.on('data', chunk => { serverStderr += chunk.toString(); });
  t.after(async () => {
    for (const client of clients) client.disconnect();
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(resolve => child.once('exit', resolve));
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  await waitForHealth(baseUrl, child, () => serverStderr);
  const players = [];

  for (let i = 0; i < 4; i++) {
    const username = 'invite' + process.pid + '_' + i;
    const response = await fetch(baseUrl + '/api/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'strong-pass-123' })
    });
    const account = await response.json();
    assert.equal(response.status, 200, account.error || serverStderr);

    const socket = io(baseUrl, {
      auth: { token: account.token },
      transports: ['websocket'],
      reconnection: false,
      timeout: 8000
    });
    clients.push(socket);
    const connected = waitFor(socket, 'connect');
    const ready = waitFor(socket, 'lobby:ready');
    await connected;
    await ready;
    players.push({ username, token: account.token, socket });
  }

  const createdRoom = waitFor(players[0].socket, 'room:created');
  players[0].socket.emit('room:create');
  const room = await createdRoom;
  assert.equal(room.matchmaking, false, 'This must exercise the invite-code room path.');

  // Arm all game-state listeners before the final player joins, so a fast
  // automatic start cannot be missed by any of the four clients.
  const gameStates = players.map(player => waitFor(player.socket, 'game:state', 15000));
  const joinedEvents = players.slice(1).map(player => waitFor(player.socket, 'room:joined'));
  for (const player of players.slice(1)) player.socket.emit('room:join', room.code);
  await Promise.all(joinedEvents);

  const states = await Promise.all(gameStates);
  assert.equal(states.length, 4);
  for (const state of states) {
    assert.equal(state.phase, 'bazaar', 'All four clients must leave the waiting room and enter the bazaar.');
    assert.equal(state.hand.length, 8, 'Each client must receive its own eight-card hand.');
    assert.equal(state.players.length, 4, 'The same four players must be seated in the started game.');
    assert.deepEqual(state.counts, [8, 8, 8, 8], 'The server must deal eight cards to each seat.');
  }

  for (const player of players) {
    const response = await fetch(baseUrl + '/api/me', {
      headers: { authorization: 'Bearer ' + player.token }
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).chips, 900,
      'The 100-chip entry must be charged exactly once when the fourth player joins.');
  }
});
