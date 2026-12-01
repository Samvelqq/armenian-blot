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
async function waitHealth(url, child) {
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw new Error('Server exited: ' + child.exitCode);
    try { const r = await fetch(url + '/api/health'); if (r.ok) return; } catch (_) {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Server did not become healthy');
}

test('four quick-match players are charged once only when the table starts; reconnect does not charge again', async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-'));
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
  const afterReconnect = await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + original.token } });
  assert.equal((await afterReconnect.json()).chips, 900);
});
