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

test('four separate online clients can start a deal and receive eight cards', { timeout: 45000 }, async () => {
  const port = await freePort();
  const baseUrl = 'http://127.0.0.1:' + port;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-data-'));
  const musicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-music-'));
  const childEnv = {
    ...process.env,
    PORT: String(port),
    JWT_SECRET: 'online-integration-test-secret-which-is-long-enough-123456',
    ADMIN_PASSWORD: 'integration-test-admin-password',
    AB_DATA_DIR: dataDir,
    AB_MUSIC_DIR: musicDir
  };
  // Keep this four-client socket test isolated from the PostgreSQL integration database.
  delete childEnv.DATABASE_URL;
  delete childEnv.DATABASE_SSL;
  delete childEnv.S3_BUCKET;
  delete childEnv.S3_REGION;
  delete childEnv.S3_ENDPOINT;
  delete childEnv.S3_ACCESS_KEY_ID;
  delete childEnv.S3_SECRET_ACCESS_KEY;
  delete childEnv.S3_FORCE_PATH_STYLE;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    cwd: path.join(__dirname, '..'),
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const clients = [];
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  try {
    const health = await waitForHealth(baseUrl, child);
    assert.equal(health.ok, true);
    assert.equal(health.musicStorage, 'local');
    assert.equal(health.musicStorageDurable, false);
    assert.equal(health.publicLaunchReady, false, 'A local test server must never report public-launch readiness.');

    // Exercise the complete authenticated admin music API, not only the storage module.
    const rejectedAdminLogin = await fetch(baseUrl + '/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-admin-password' })
    });
    assert.equal(rejectedAdminLogin.status, 401, 'Wrong admin password must be rejected.');

    const adminLoginResponse = await fetch(baseUrl + '/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'integration-test-admin-password' })
    });
    const adminLogin = await adminLoginResponse.json();
    assert.equal(adminLoginResponse.ok, true, adminLogin.error || 'Admin login failed');
    const adminHeaders = { Authorization: 'Bearer ' + adminLogin.token };

    const musicBytes = Buffer.from('ID3 Armenian Blot admin music upload smoke test');
    const musicForm = new FormData();
    musicForm.append('track', new Blob([musicBytes], { type: 'audio/mpeg' }), 'admin-theme.mp3');
    const uploadResponse = await fetch(baseUrl + '/api/admin/music', {
      method: 'POST',
      headers: adminHeaders,
      body: musicForm
    });
    const uploadResult = await uploadResponse.json();
    assert.equal(uploadResponse.status, 201, uploadResult.error || 'Admin music upload failed');
    const uploadedTrack = uploadResult.track;
    assert.ok(uploadedTrack && uploadedTrack.name);

    const listedMusicResponse = await fetch(baseUrl + '/api/admin/music', { headers: adminHeaders });
    const listedMusic = await listedMusicResponse.json();
    assert.equal(listedMusicResponse.ok, true);
    assert.ok(listedMusic.tracks.some(track => track.name === uploadedTrack.name));

    const playbackResponse = await fetch(baseUrl + uploadedTrack.url);
    assert.equal(playbackResponse.status, 200);
    assert.equal(playbackResponse.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await playbackResponse.arrayBuffer()), musicBytes);

    const rangeResponse = await fetch(baseUrl + uploadedTrack.url, { headers: { Range: 'bytes=0-2' } });
    assert.equal(rangeResponse.status, 206);
    assert.equal(rangeResponse.headers.get('content-range'), 'bytes 0-2/' + musicBytes.length);
    assert.deepEqual(Buffer.from(await rangeResponse.arrayBuffer()), musicBytes.subarray(0, 3));

    const selectedConfigResponse = await fetch(baseUrl + '/api/admin/config', {
      method: 'PUT',
      headers: { ...adminHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ musicTrack: uploadedTrack.name, targetScore: 151 })
    });
    const selectedConfig = await selectedConfigResponse.json();
    assert.equal(selectedConfigResponse.ok, true, selectedConfig.error || 'Saving admin music selection failed');
    assert.equal(selectedConfig.config.musicTrack, uploadedTrack.name);

    const deleteMusicResponse = await fetch(baseUrl + '/api/admin/music/' + encodeURIComponent(uploadedTrack.name), {
      method: 'DELETE',
      headers: adminHeaders
    });
    assert.equal(deleteMusicResponse.ok, true);
    const clearedConfigResponse = await fetch(baseUrl + '/api/admin/config', { headers: adminHeaders });
    const clearedConfig = await clearedConfigResponse.json();
    assert.equal(clearedConfig.config.musicTrack, '');

    for (let i = 0; i < 4; i++) {
      const username = 'smoke' + process.pid + '_' + i;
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

    const createdPromise = event(clients[0], 'room:created');
    clients[0].emit('room:create');
    const room = await createdPromise;
    assert.equal(room.players.length, 1);

    const fullRoomPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Room did not reach four connected players.')), 10000);
      const onUpdate = update => {
        if (update.code === room.code && update.players.length === 4 && update.players.every(p => p.connected)) {
          clearTimeout(timer);
          clients[0].off('room:update', onUpdate);
          resolve(update);
        }
      };
      clients[0].on('room:update', onUpdate);
    });

    for (let i = 1; i < 4; i++) {
      const joinedPromise = event(clients[i], 'room:joined');
      clients[i].emit('room:join', room.code);
      await joinedPromise;
    }

    const fullRoom = await fullRoomPromise;
    assert.equal(fullRoom.players.length, 4);

    const stateEvents = clients.map(client => event(client, 'game:state'));
    clients[0].emit('game:start');
    const gameStates = await Promise.all(stateEvents);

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
    const actionError = event(clients[1], 'app:error');
    clients[1].emit('game:action', { type: 'play', card: { s: '♠', r: '7' } });
    const errorText = await actionError;
    assert.match(errorText, /Сейчас ход другого игрока|Нельзя ходить|Этой карты нет/i);
    assert.ok(before >= 1, 'Started game must have a valid revision.');

    // Play a complete round through Socket.IO, not by calling the engine directly.
    async function sendAction(seat, action) {
      const pending = clients.slice(0, 4).map(client => event(client, 'game:state'));
      clients[seat].emit('game:action', action);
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

    // The host can start the next deal and the accumulated score is preserved.
    const previousScores = states[0].scores.slice();
    const nextDealPending = clients.slice(0, 4).map(client => event(client, 'game:state'));
    clients[0].emit('game:next');
    states = await Promise.all(nextDealPending);
    assert.equal(states[0].phase, 'bazaar');
    assert.deepEqual(states[0].scores, previousScores);
    assert.deepEqual(states[0].counts, [8, 8, 8, 8]);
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
