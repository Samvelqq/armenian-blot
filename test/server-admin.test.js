'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { io } = require('socket.io-client');
const isAllowedAudioFile = require('../lib/audio-upload');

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
function event(socket, name, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('Timeout waiting for ' + name)); }, timeout);
    const handler = value => { cleanup(); resolve(value); };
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

test('admin can monitor players, adjust wallet, manage rooms and ban accounts', async t => {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-admin-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: 'admin-test-secret-that-is-long-enough-for-integration',
      ADMIN_PASSWORD: 'secure-admin-test-password',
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

  const invalid = await fetch(base + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'wrong-password' })
  });
  assert.equal(invalid.status, 401);
  const adminLogin = await fetch(base + '/api/admin/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'secure-admin-test-password' })
  });
  assert.equal(adminLogin.status, 200);
  const admin = await adminLogin.json();
  const headers = { authorization: 'Bearer ' + admin.token, 'content-type': 'application/json' };

  const validUpload = new FormData();
  validUpload.append('track', new Blob(['audio fixture'], { type: 'audio/mpeg' }), 'approved-upload.mp3');
  const uploaded = await fetch(base + '/api/admin/music', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + admin.token },
    body: validUpload
  });
  assert.equal(uploaded.status, 201);
  const uploadedTrack = (await uploaded.json()).track;
  assert.match(uploadedTrack.name, /\.mp3$/);
  assert.equal(uploadedTrack.size, 13);

  const disguisedUpload = new FormData();
  disguisedUpload.append('track', new Blob(['not audio'], { type: 'audio/mpeg' }), 'payload.html');
  const rejectedUpload = await fetch(base + '/api/admin/music', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + admin.token },
    body: disguisedUpload
  });
  assert.equal(rejectedUpload.status, 400);
  assert.match((await rejectedUpload.json()).error, /аудиофайлы/i);

  const trackList = await fetch(base + '/api/admin/music', { headers: { authorization: 'Bearer ' + admin.token } });
  assert.equal(trackList.status, 200);
  const listedTracks = (await trackList.json()).tracks;
  assert.ok(listedTracks.some(track => track.name === uploadedTrack.name));
  assert.ok(!listedTracks.some(track => /payload\.html$/i.test(track.name)));

  fs.mkdirSync(path.join(dir, 'music'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'music', 'approved.mp3'), 'test audio fixture');
  const configUpdate = await fetch(base + '/api/admin/config', {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      tableColor: '#123456',
      accentColor: '#abcdef',
      targetScore: 151,
      botSpeed: 250,
      musicEnabled: false,
      soundEnabled: false,
      musicTrack: 'approved.mp3',
      terz: false, fifty: false, hundred: true, fourKind: false, blot: false,
      capotEnabled: false, contraEnabled: false, recontraEnabled: false, specialRaiseEnabled: false,
      tableTheme: 'burgundy', cardStyle: 'round', buttonStyle: 'square', buttonColor: 'blue', animationsEnabled: false,
      botLevel: 'easy', botNames: ['Артур', 'Гор', 'Тигран'], announcement: 'Сегодня турнир в 20:00'
    })
  });
  assert.equal(configUpdate.status, 200);
  const savedConfig = (await configUpdate.json()).config;
  assert.equal(savedConfig.tableColor, '#123456');
  assert.equal(savedConfig.accentColor, '#abcdef');
  assert.equal(savedConfig.targetScore, 151);
  assert.equal(savedConfig.botSpeed, 250);
  assert.equal(savedConfig.musicEnabled, false);
  assert.equal(savedConfig.soundEnabled, false);
  assert.equal(savedConfig.musicTrack, 'approved.mp3');
  assert.equal(savedConfig.terz, false);
  assert.equal(savedConfig.fifty, false);
  assert.equal(savedConfig.hundred, true);
  assert.equal(savedConfig.fourKind, false);
  assert.equal(savedConfig.blot, false);
  assert.equal(savedConfig.capotEnabled, false);
  assert.equal(savedConfig.contraEnabled, false);
  assert.equal(savedConfig.recontraEnabled, false);
  assert.equal(savedConfig.specialRaiseEnabled, false);
  assert.equal(savedConfig.tableTheme, 'burgundy');
  assert.equal(savedConfig.cardStyle, 'round');
  assert.equal(savedConfig.buttonStyle, 'square');
  assert.equal(savedConfig.buttonColor, 'blue');
  assert.equal(savedConfig.animationsEnabled, false);
  assert.equal(savedConfig.botLevel, 'easy');
  assert.deepEqual(savedConfig.botNames, ['Артур', 'Гор', 'Тигран']);
  assert.equal(savedConfig.announcement, 'Сегодня турнир в 20:00');
  const publicConfig = await fetch(base + '/api/game-config', { headers: { 'cache-control': 'no-cache' } });
  assert.equal(publicConfig.status, 200);
  assert.deepEqual((await publicConfig.json()).config, savedConfig);
  const unauthorizedConfig = await fetch(base + '/api/admin/config', { method: 'GET' });
  assert.equal(unauthorizedConfig.status, 401);

  const accountResponse = await fetch(base + '/api/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'adminManaged', password: 'strong-pass-123' })
  });
  assert.equal(accountResponse.status, 200);
  const account = await accountResponse.json();

  const denied = await fetch(base + '/api/admin/overview');
  assert.equal(denied.status, 401);
  const overviewResponse = await fetch(base + '/api/admin/overview', { headers });
  assert.equal(overviewResponse.status, 200);
  const overview = await overviewResponse.json();
  assert.equal(overview.playerCount, 1);
  assert.equal(overview.players[0].username, 'adminManaged');
  assert.equal(JSON.stringify(overview).includes('passwordHash'), false);

  const invalidAdjustment = await fetch(base + '/api/admin/users/adminManaged/chips', {
    method: 'PUT', headers, body: JSON.stringify({ chips: 500, reason: 'x' })
  });
  assert.equal(invalidAdjustment.status, 400);
  const adjustment = await fetch(base + '/api/admin/users/adminManaged/chips', {
    method: 'PUT', headers, body: JSON.stringify({ chips: 2500, reason: 'Compensation approved' })
  });
  assert.equal(adjustment.status, 200);
  assert.equal((await (await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + account.token } })).json()).chips, 2500);

  const socket = io(base, { auth: { token: account.token }, transports: ['websocket'] });
  sockets.push(socket);
  await event(socket, 'connect');
  const replacedError = event(socket, 'app:error');
  const replacedDisconnect = event(socket, 'disconnect');
  const activeSocket = io(base, { auth: { token: account.token }, transports: ['websocket'] });
  sockets.push(activeSocket);
  const activeReady = event(activeSocket, 'lobby:ready');
  await event(activeSocket, 'connect');
  assert.match(await replacedError, /вход с другого устройства/i);
  await replacedDisconnect;
  const ready = await activeReady;
  assert.equal(ready.chips, 2500);

  const announcementUpdate = event(activeSocket, 'game-config:update');
  const changedAnnouncement = { ...savedConfig, announcement: 'Новое объявление игрокам' };
  const publish = await fetch(base + '/api/admin/config', {
    method: 'PUT', headers, body: JSON.stringify(changedAnnouncement)
  });
  assert.equal(publish.status, 200);
  assert.equal((await announcementUpdate).announcement, 'Новое объявление игрокам');

  const roomCreated = event(activeSocket, 'room:created');
  activeSocket.emit('room:create');
  const room = await roomCreated;
  const closeError = event(activeSocket, 'app:error');
  const closed = await fetch(base + '/api/admin/rooms/' + room.code, { method: 'DELETE', headers });
  assert.equal(closed.status, 200);
  assert.match(await closeError, /закрыта главным администратором/i);
  const afterClose = await (await fetch(base + '/api/admin/overview', { headers })).json();
  assert.equal(afterClose.roomCount, 0);

  const disconnected = event(activeSocket, 'disconnect');
  const banned = await fetch(base + '/api/admin/users/adminManaged/ban', {
    method: 'PUT', headers, body: JSON.stringify({ banned: true })
  });
  assert.equal(banned.status, 200);
  await disconnected;
  const blockedLogin = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'adminManaged', password: 'strong-pass-123' })
  });
  assert.equal(blockedLogin.status, 403);
  const blockedWallet = await fetch(base + '/api/me', { headers: { authorization: 'Bearer ' + account.token } });
  assert.equal(blockedWallet.status, 403, 'Banned users must not keep access to their wallet endpoint with an old token');

  const unbanned = await fetch(base + '/api/admin/users/adminManaged/ban', {
    method: 'PUT', headers, body: JSON.stringify({ banned: false })
  });
  assert.equal(unbanned.status, 200);
  const allowedLogin = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'adminManaged', password: 'strong-pass-123' })
  });
  assert.equal(allowedLogin.status, 200);
  const finalOverview = await (await fetch(base + '/api/admin/overview', { headers })).json();
  assert.equal(finalOverview.recentActions.length, 3);
  assert.deepEqual(finalOverview.recentActions.map(x => x.type), ['player_unbanned', 'player_banned', 'wallet_adjustment']);
});


test('audio upload allowlist requires both a supported extension and matching audio MIME type', () => {
  const valid = [
    ['song.mp3', 'audio/mpeg'],
    ['song.WAV', 'audio/x-wav'],
    ['song.ogg', 'audio/ogg'],
    ['song.webm', 'audio/webm'],
    ['song.m4a', 'audio/mp4'],
    ['song.aac', 'audio/aac'],
    ['song.flac', 'audio/flac']
  ];
  for (const [originalname, mimetype] of valid) {
    assert.equal(isAllowedAudioFile({ originalname, mimetype }), true, originalname + ' should be accepted');
  }

  const invalid = [
    ['payload.html', 'audio/mpeg'],
    ['payload.svg', 'audio/ogg'],
    ['song.mp3', 'text/html'],
    ['song.wav', 'application/octet-stream'],
    ['song.exe', 'audio/mpeg'],
    ['song', 'audio/mpeg'],
    ['', 'audio/mpeg'],
    ['song.mp3', '']
  ];
  for (const [originalname, mimetype] of invalid) {
    assert.equal(isAllowedAudioFile({ originalname, mimetype }), false,
      originalname + ' with ' + mimetype + ' must be rejected');
  }

  assert.equal(isAllowedAudioFile(null), false);
  assert.equal(isAllowedAudioFile({ originalname: 'song.mp3', mimetype: 'audio/mpeg; charset=binary' }), true);
});


test('admin music upload control lists the supported formats and file size limit', () => {
  const html = fs.readFileSync(require.resolve('../admin/index.html'), 'utf8');
  assert.match(html, /accept="[^"]*\.mp3[^"]*\.wav[^"]*\.ogg[^"]*\.webm[^"]*\.m4a[^"]*\.aac[^"]*\.flac/);
  assert.match(html, /Максимальный размер — 25 МБ/);
  assert.match(html, /id="uploadProgress"/);
  assert.match(html, /xhr\.upload\.onprogress/);
  assert.match(html, /xhr\.timeout=120000/);
  assert.match(html, /xhr\.onerror=/);
  assert.match(html, /xhr\.ontimeout=/);
  assert.match(html, /Файл принят сервером/);
});


test('admin config accepts 201 and 301 match targets', async t => {
 const port=await freePort();const base='http://127.0.0.1:'+port;const dir=fs.mkdtempSync(path.join(os.tmpdir(),'armenian-blot-targets-'));
 const child=spawn(process.execPath,['server.js'],{cwd:path.join(__dirname,'..'),env:{...process.env,PORT:String(port),JWT_SECRET:'target-test-secret-that-is-long-enough-for-integration',ADMIN_PASSWORD:'secure-admin-test-password',AB_DATA_DIR:dir,AB_MUSIC_DIR:path.join(dir,'music')},stdio:['ignore','pipe','pipe']});
 t.after(async()=>{child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null)return resolve();const timer=setTimeout(()=>{child.kill('SIGKILL');resolve();},3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});fs.rmSync(dir,{recursive:true,force:true});});
 await waitHealth(base,child);
 const login=await fetch(base+'/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'secure-admin-test-password'})});assert.equal(login.status,200);const token=(await login.json()).token;
 for(const targetScore of [201,301]){const response=await fetch(base+'/api/admin/config',{method:'PUT',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({targetScore})});assert.equal(response.status,200);assert.equal((await response.json()).config.targetScore,targetScore);}
});


test('admin uploads a 2.9 MB music file and the online music URL serves it', async t => {
 const port=await freePort();const base='http://127.0.0.1:'+port;const dir=fs.mkdtempSync(path.join(os.tmpdir(),'armenian-blot-music-upload-'));
 const child=spawn(process.execPath,['server.js'],{cwd:path.join(__dirname,'..'),env:{...process.env,PORT:String(port),JWT_SECRET:'music-test-secret-that-is-long-enough-for-integration',ADMIN_PASSWORD:'secure-admin-test-password',AB_DATA_DIR:dir,AB_MUSIC_DIR:path.join(dir,'music')},stdio:['ignore','pipe','pipe']});
 t.after(async()=>{child.kill('SIGTERM');await new Promise(resolve=>{if(child.exitCode!==null)return resolve();const timer=setTimeout(()=>{child.kill('SIGKILL');resolve();},3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});fs.rmSync(dir,{recursive:true,force:true});});
 await waitHealth(base,child);
 const login=await fetch(base+'/api/admin/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:'secure-admin-test-password'})});assert.equal(login.status,200);const token=(await login.json()).token;
 const bytes=Buffer.alloc(2_900_000,7);const form=new FormData();form.append('track',new Blob([bytes],{type:'audio/mpeg'}),'armenian-test.mp3');
 const upload=await fetch(base+'/api/admin/music',{method:'POST',headers:{authorization:'Bearer '+token},body:form});assert.equal(upload.status,201);const payload=await upload.json();assert.equal(payload.track.size,bytes.length);
 const list=await fetch(base+'/api/admin/music',{headers:{authorization:'Bearer '+token}});assert.equal(list.status,200);assert.ok((await list.json()).tracks.some(track=>track.name===payload.track.name));
 const served=await fetch(base+payload.track.url);assert.equal(served.status,200);assert.equal(Number(served.headers.get('content-length')),bytes.length);
});
