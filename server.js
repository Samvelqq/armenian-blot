'use strict';
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cors = require('cors');
const multer = require('multer');
const crypto = require('crypto');
const BlotOnline = require('./online-engine');
const Storage = require('./storage');
const MusicStorage = require('./music-storage');
const { pipeline } = require('node:stream');

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('Set JWT_SECRET to a random secret of at least 32 characters.');
  process.exit(1);
}
const DATA_DIR = process.env.AB_DATA_DIR || path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const MUSIC_DIR = process.env.AB_MUSIC_DIR || path.join(__dirname, 'uploads', 'music');
const ADMIN_CONFIG_FILE = path.join(DATA_DIR, 'admin-config.json');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const RESULTS_FILE = path.join(DATA_DIR, 'match-results.json');
fs.mkdirSync(MUSIC_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, '{}');
const DEFAULT_ADMIN_CONFIG = { tableColor: '#145b3e', accentColor: '#e5c27a', targetScore: 101, botSpeed: 550, musicEnabled: true, soundEnabled: true, musicTrack: '' };
if (!fs.existsSync(ADMIN_CONFIG_FILE)) fs.writeFileSync(ADMIN_CONFIG_FILE, JSON.stringify(DEFAULT_ADMIN_CONFIG, null, 2));
let adminConfig = { ...DEFAULT_ADMIN_CONFIG };
function makeRoomGame(room) {
  return BlotOnline.makeGame({ ...room, targetScore: adminConfig.targetScore });
}
const app = express();
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
const allowedOrigin = process.env.CORS_ORIGIN;
if (allowedOrigin) app.use(cors({ origin: allowedOrigin.split(',').map(x => x.trim()), credentials: true }));
app.use(express.json({ limit: '16kb' }));
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });
app.use(express.static(path.join(__dirname, 'public')));
app.use('/admin', express.static(path.join(__dirname, 'admin')));
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: allowedOrigin ? allowedOrigin.split(',').map(x => x.trim()) : false, credentials: true } });
const rooms = new Map();
// Serialize quick-match joins so concurrent database writes cannot overwrite the fourth-player start.
let matchmakingQueue = Promise.resolve();
const socketsByUser = new Map();

function cleanName(value) {
  return typeof value === 'string' ? value.trim().replace(/[^\p{L}\p{N}_ -]/gu, '').slice(0, 20) : '';
}
function issueToken(username) {
  return jwt.sign({ sub: username }, JWT_SECRET, { expiresIn: '7d' });
}
function publicRoom(room) {
  return { code: room.code, host: room.host, matchmaking: !!room.matchmaking, status: room.game ? room.game.phase : (room.players.length === 4 ? 'full' : 'waiting'), players: room.players.map(p => ({ username: p.username, seat: p.seat, connected: p.connected })), capacity: 4 };
}
function broadcastGame(room) {
  if (!room.game) return;
  for (const p of room.players) {
    const sid = socketsByUser.get(p.username);
    if (sid && p.connected) io.to(sid).emit('game:state', BlotOnline.publicState(room.game, p.seat, publicRoom(room).players));
  }
  io.to(room.code).emit('room:update', publicRoom(room));
}
async function broadcastWallets(room) {
  await Promise.all(room.players.map(async player => {
    const sid = socketsByUser.get(player.username);
    if (!sid) return;
    try {
      const [balance, results] = await Promise.all([
        Storage.getBalance(player.username),
        Storage.listRecentResults(player.username, 10)
      ]);
      io.to(sid).emit('wallet:update', { balance });
      io.to(sid).emit('history:update', { results });
    } catch (error) {
      console.error('Account state refresh failed:', error.message);
    }
  }));
}
function getRoomForSocket(socket) {
  const code = socket.data.roomCode;
  return code ? rooms.get(code) : null;
}
async function leaveRoom(socket) {
  const room = getRoomForSocket(socket);
  if (!room) return;
  const p = room.players.find(x => x.username === socket.user.username);
  if (p) p.connected = false;
  socket.leave(room.code);
  socket.data.roomCode = null;
  await Storage.saveRoom(room);
  io.to(room.code).emit('room:update', publicRoom(room));
  // Keep the seat for 90 seconds to allow a reconnect. The timeout is cancelled on rejoin.
  if (p) {
    p.reconnectUntil = Date.now() + 90000;
    setTimeout(async () => {
      try {
        const current = rooms.get(room.code);
        if (!current) return;
        const stale = current.players.find(x => x.username === p.username);
        if (stale && !stale.connected && stale.reconnectUntil <= Date.now()) {
          current.players = current.players.filter(x => x.username !== p.username);
          if (!current.players.length) {
            rooms.delete(room.code);
            await Storage.deleteRoom(room.code);
          } else {
            await Storage.saveRoom(current);
            io.to(room.code).emit('room:update', publicRoom(current));
          }
        }
      } catch (error) {
        console.error('Disconnected-seat cleanup failed:', error);
      }
    }, 90100).unref();
  }
}

app.post('/api/register', authLimiter, async (req, res) => {
  const username = cleanName(req.body.username);
  const password = req.body.password;
  if (username.length < 3 || username.length > 20) return res.status(400).json({ error: 'Имя должно содержать 3–20 символов.' });
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) return res.status(400).json({ error: 'Пароль должен содержать 8–72 символа.' });
  try {
    const user = await Storage.createUser(username, await bcrypt.hash(password, 12));
    res.json({ token: issueToken(username), username, balance: user.balance });
  } catch (error) {
    if (error.code === 'USER_EXISTS') return res.status(409).json({ error: 'Это имя уже занято.' });
    console.error('Account registration failed:', error);
    res.status(500).json({ error: 'Не удалось создать аккаунт. Попробуй ещё раз.' });
  }
});
app.post('/api/login', authLimiter, async (req, res) => {
  const username = cleanName(req.body.username);
  const password = req.body.password;
  try {
    const user = await Storage.findUser(username);
    if (!user || typeof password !== 'string' || !await bcrypt.compare(password, user.passwordHash)) return res.status(401).json({ error: 'Неверное имя или пароль.' });
    res.json({ token: issueToken(user.username), username: user.username, balance: user.balance });
  } catch (error) {
    console.error('Account login failed:', error);
    res.status(503).json({ error: 'Вход временно недоступен. Повтори попытку позже.' });
  }
});
app.get('/api/health', (_req, res) => {
  const musicStorageDurable = MusicStorage.isDurable();
  const productionChecksApproved = process.env.PUBLIC_LAUNCH_APPROVED === 'true';
  const launchBlockers = [];
  if (!Storage.isDurable()) launchBlockers.push('PostgreSQL database is not configured.');
  if (!musicStorageDurable) launchBlockers.push('Music uploads are not confirmed on persistent storage.');
  if (!productionChecksApproved) launchBlockers.push('Production security, recovery and multi-device checks are not approved.');
  res.set('Cache-Control', 'no-store').json({
    ok: true,
    service: 'Armenian Blot Online',
    version: '0.21',
    storage: Storage.backend(),
    durableStorage: Storage.isDurable(),
    musicStorage: MusicStorage.backend(),
    musicStorageDurable,
    publicLaunchReady: Storage.isDurable() && musicStorageDurable && productionChecksApproved,
    launchBlockers
  });
});

const musicUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = new Set(['audio/mpeg','audio/mp3','audio/wav','audio/x-wav','audio/ogg','audio/webm','audio/mp4','audio/aac','audio/flac']);
    if (!allowed.has(file.mimetype)) return cb(new Error('Разрешены аудиофайлы MP3, WAV, OGG, M4A, AAC и FLAC.'));
    cb(null, true);
  }
});
function requireAdmin(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const payload = jwt.verify(token, JWT_SECRET);
    if (payload.role !== 'admin') return res.status(403).json({ error: 'Нет прав администратора.' });
    next();
  } catch (_e) { return res.status(401).json({ error: 'Войдите как главный администратор.' }); }
}
app.post('/api/admin/login', authLimiter, (req, res) => {
  const configured = process.env.ADMIN_PASSWORD;
  if (!configured) return res.status(503).json({ error: 'На сервере не задан ADMIN_PASSWORD. Настройте его в переменных окружения хостинга.' });
  if (typeof req.body.password !== 'string' || req.body.password.length > 200)
    return res.status(401).json({ error: 'Неверный пароль администратора.' });
  const suppliedPassword = Buffer.from(req.body.password, 'utf8');
  const expectedPassword = Buffer.from(configured, 'utf8');
  const passwordMatches = suppliedPassword.length === expectedPassword.length &&
    crypto.timingSafeEqual(suppliedPassword, expectedPassword);
  if (!passwordMatches) return res.status(401).json({ error: 'Неверный пароль администратора.' });
  const token = jwt.sign({ sub: 'main-admin', role: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
  res.json({ token });
});
app.get('/api/admin/music', requireAdmin, async (_req, res) => {
  try { res.json({ tracks: await MusicStorage.list() }); }
  catch (error) { console.error('Music listing failed:', error); res.status(502).json({ error: 'Не удалось получить список музыки из хранилища.' }); }
});
app.post('/api/admin/music', requireAdmin, (req, res) => {
  musicUpload.single('track')(req, res, async error => {
    if (error) return res.status(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: error.message || 'Не удалось загрузить файл.' });
    if (!req.file) return res.status(400).json({ error: 'Выберите музыкальный файл.' });
    try {
      const track = await MusicStorage.upload(req.file);
      res.status(201).json({ track });
    } catch (uploadError) {
      console.error('Music upload failed:', uploadError);
      res.status(502).json({ error: uploadError.message || 'Не удалось сохранить музыкальный файл.' });
    }
  });
});
app.get('/uploads/music/:name', async (req, res) => {
  try {
    const file = await MusicStorage.open(req.params.name, req.headers.range || '');
    if (!file) return res.status(404).send('Файл не найден.');
    if (file.invalidRange) {
      res.setHeader('Content-Range', 'bytes */' + file.totalSize);
      return res.status(416).end();
    }
    res.status(file.statusCode || 200);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (file.contentRange) res.setHeader('Content-Range', file.contentRange);
    if (file.size > 0) res.setHeader('Content-Length', String(file.size));
    pipeline(file.body, res, streamError => {
      if (streamError) console.error('Music stream failed:', streamError.message);
    });
  } catch (error) {
    console.error('Music playback request failed:', error);
    if (!res.headersSent) res.status(502).send('Не удалось получить музыкальный файл.');
    else res.destroy(error);
  }
});
app.get('/api/game-config', async (_req, res) => {
  try { res.set('Cache-Control', 'no-store').json({ config: await Storage.getAdminConfig(DEFAULT_ADMIN_CONFIG) }); }
  catch (_e) { res.status(500).json({ error: 'Не удалось прочитать настройки игры.' }); }
});
app.get('/api/admin/config', requireAdmin, async (_req, res) => {
  try { res.json({ config: await Storage.getAdminConfig(DEFAULT_ADMIN_CONFIG) }); }
  catch (_e) { res.status(500).json({ error: 'Не удалось прочитать настройки.' }); }
});
app.put('/api/admin/config', requireAdmin, async (req, res) => {
  try {
    const input = req.body || {};
    const hex = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
    const selectedTrack = typeof input.musicTrack === 'string' && input.musicTrack.length <= 180 &&
      input.musicTrack && await MusicStorage.exists(input.musicTrack) ? input.musicTrack : '';
    const config = {
      tableColor: hex(input.tableColor) ? input.tableColor : DEFAULT_ADMIN_CONFIG.tableColor,
      accentColor: hex(input.accentColor) ? input.accentColor : DEFAULT_ADMIN_CONFIG.accentColor,
      targetScore: [51, 101, 151].includes(Number(input.targetScore)) ? Number(input.targetScore) : DEFAULT_ADMIN_CONFIG.targetScore,
      botSpeed: [250, 550, 900].includes(Number(input.botSpeed)) ? Number(input.botSpeed) : DEFAULT_ADMIN_CONFIG.botSpeed,
      musicEnabled: input.musicEnabled !== false,
      soundEnabled: input.soundEnabled !== false,
      musicTrack: selectedTrack
    };
    await Storage.setAdminConfig(config);
    adminConfig = { ...DEFAULT_ADMIN_CONFIG, ...config };
    res.json({ ok: true, config });
  } catch (error) {
    console.error('Admin settings update failed:', error);
    res.status(502).json({ error: 'Не удалось сохранить настройки или проверить музыкальное хранилище.' });
  }
});
app.delete('/api/admin/music/:name', requireAdmin, async (req, res) => {
  const name = path.basename(req.params.name);
  if (name !== req.params.name) return res.status(400).json({ error: 'Неверное имя файла.' });
  try {
    const removed = await MusicStorage.remove(name);
    if (!removed) return res.status(404).json({ error: 'Файл не найден.' });
  } catch (error) {
    console.error('Music deletion failed:', error);
    return res.status(502).json({ error: 'Не удалось удалить музыкальный файл из хранилища.' });
  }
  try { if (adminConfig.musicTrack === name) { adminConfig = { ...adminConfig, musicTrack: '' }; await Storage.setAdminConfig(adminConfig); } } catch (_e) { /* Не блокируем удаление файла из-за ошибки настроек. */ }
  res.json({ ok: true });
});


io.use((socket, next) => {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    if (!token) return next(new Error('Требуется вход в аккаунт.'));
    const payload = jwt.verify(token, JWT_SECRET);
    socket.user = { username: payload.sub };
    next();
  } catch (_e) { next(new Error('Сессия истекла. Войдите снова.')); }
});

io.on('connection', async socket => {
  socketsByUser.set(socket.user.username, socket.id);
  const safeOn = (eventName, handler) => {
    socket.on(eventName, (...args) => {
      Promise.resolve().then(() => handler(...args)).catch(error => {
        console.error(`Socket event ${eventName} failed:`, error);
        if (socket.connected) socket.emit('app:error', 'Временная ошибка сервера. Повтори действие.');
      });
    });
  };
  try {
    const balance = await Storage.getBalance(socket.user.username);
    const results = await Storage.listRecentResults(socket.user.username, 10);
    socket.emit('lobby:ready', { username: socket.user.username, balance, results, rooms: [...rooms.values()].map(publicRoom) });
  } catch (_error) {
    socket.disconnect(true);
    return;
  }

  safeOn('room:create', async () => {
    await leaveRoom(socket);
    let code;
    do { code = Math.random().toString(36).slice(2, 8).toUpperCase(); } while (rooms.has(code));
    const room = { code, host: socket.user.username, dealer: -1, scores: [0,0], game: null, matchId: null, matchCharged: false, settled: false, players: [{ username: socket.user.username, seat: 0, connected: true }] };
    rooms.set(code, room);
    try { await Storage.saveRoom(room); }
    catch (error) { rooms.delete(code); throw error; }
    socket.join(code); socket.data.roomCode = code;
    socket.emit('room:created', publicRoom(room));
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  });

  safeOn('room:join', async rawCode => {
    const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    await leaveRoom(socket);
    const room = rooms.get(code);
    if (!room) return socket.emit('app:error', 'Комната не найдена. Проверь код.');
    const previous = JSON.parse(JSON.stringify(room));
    let player = room.players.find(p => p.username === socket.user.username);
    if (!player && room.game) return socket.emit('app:error', 'Эта раздача уже началась. Подключиться можно к следующей партии.');
    if (!player && room.players.length >= 4) return socket.emit('app:error', 'Комната уже заполнена.');
    if (!player) {
      const used = new Set(room.players.map(p => p.seat));
      const seat = [0,1,2,3].find(n => !used.has(n));
      player = { username: socket.user.username, seat, connected: true };
      room.players.push(player);
    }
    player.connected = true; player.reconnectUntil = null;
    try { await Storage.saveRoom(room); }
    catch (error) {
      Object.keys(room).forEach(key => delete room[key]);
      Object.assign(room, previous);
      throw error;
    }
    socket.join(code); socket.data.roomCode = code;
    socket.emit('room:joined', publicRoom(room));
    io.to(code).emit('room:update', publicRoom(room));
    if (room.game) broadcastGame(room);
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  });

  safeOn('room:leave', async () => { await leaveRoom(socket); io.emit('lobby:rooms', [...rooms.values()].map(publicRoom)); });
  safeOn('game:start', async () => {
    const room = getRoomForSocket(socket);
    if (!room) return socket.emit('app:error', 'Сначала войди в комнату.');
    if (room.host !== socket.user.username) return socket.emit('app:error', 'Начать раздачу может создатель комнаты.');
    if (room.players.length !== 4 || room.players.some(p => !p.connected)) return socket.emit('app:error', 'Для начала нужны 4 игрока онлайн.');
    if (room.game) return socket.emit('app:error', 'Матч уже начат. Следующую раздачу запускает кнопка «Следующая раздача».');
    const previous = JSON.parse(JSON.stringify(room));
    room.game = makeRoomGame(room);
    room.dealer = room.game.dealer;
    const matchId = crypto.randomUUID();
    try {
      await Storage.startMatch({ matchId, usernames: room.players.map(p => p.username), room });
      broadcastGame(room);
      await broadcastWallets(room);
    } catch (error) {
      Object.keys(room).forEach(key => delete room[key]);
      Object.assign(room, previous);
      socket.emit('app:error', error.message || 'Не удалось начать матч и списать фишки.');
    }
  });
  safeOn('game:action', async action => {
    const room = getRoomForSocket(socket);
    if (!room || !room.game) return socket.emit('app:error', 'В комнате ещё не началась раздача.');
    const player = room.players.find(p => p.username === socket.user.username);
    if (!player) return socket.emit('app:error', 'Ты не занимаешь место за этим столом.');
    const previous = JSON.parse(JSON.stringify(room));
    try {
      BlotOnline.act(room.game, player.seat, action || {});
      room.scores = room.game.scores.slice();
      if (room.game.phase === 'finished' && !room.settled) {
        const score0 = room.game.scores[0], score1 = room.game.scores[1];
        let payouts, outcome;
        if (score0 === score1) {
          payouts = room.players.map(p => ({ username: p.username, amount: Storage.MATCH_ENTRY_FEE }));
          outcome = 'draw-refund';
        } else {
          const winningTeam = score0 > score1 ? 0 : 1;
          payouts = room.players.filter(p => p.seat % 2 === winningTeam).map(p => ({ username: p.username, amount: Storage.WINNER_PAYOUT }));
          outcome = 'team-' + winningTeam;
        }
        await Storage.settleMatch({ matchId: room.matchId, payouts, outcome, room });
        broadcastGame(room);
        await broadcastWallets(room);
      } else {
        await Storage.saveRoom(room);
        broadcastGame(room);
      }
    } catch (e) {
      Object.keys(room).forEach(key => delete room[key]);
      Object.assign(room, previous);
      socket.emit('app:error', e.message || 'Недопустимый ход или ошибка сохранения.');
    }
  });
  safeOn('game:next', async () => {
    const room = getRoomForSocket(socket);
    if (!room || !room.game || !['roundEnd','redeal'].includes(room.game.phase)) return socket.emit('app:error', 'Текущая раздача ещё не завершена.');
    if (room.host !== socket.user.username) return socket.emit('app:error', 'Следующую раздачу запускает создатель комнаты.');
    const previous = JSON.parse(JSON.stringify(room));
    room.game = BlotOnline.makeGame(room); room.dealer = room.game.dealer;
    try { await Storage.saveRoom(room); broadcastGame(room); }
    catch (error) {
      Object.keys(room).forEach(key => delete room[key]);
      Object.assign(room, previous);
      socket.emit('app:error', error.message || 'Не удалось сохранить следующую раздачу.');
    }
  });
  safeOn('matchmaking:join', async () => {
    const joinMatchmaking = async () => {
    await leaveRoom(socket);
    // Keep quick-search rooms separate from private rooms and active matches.
    let room = [...rooms.values()].find(r => r.matchmaking && !r.game && r.players.length < 4);
    const createdRoom = !room;
    if (!room) {
      let code;
      do { code = Math.random().toString(36).slice(2, 8).toUpperCase(); } while (rooms.has(code));
      room = { code, host: socket.user.username, matchmaking: true, dealer: -1, scores: [0,0], game: null, matchId: null, matchCharged: false, settled: false, players: [] };
      rooms.set(code, room);
    }
    const previous = createdRoom ? null : JSON.parse(JSON.stringify(room));
    let player = room.players.find(p => p.username === socket.user.username);
    if (!player) {
      const used = new Set(room.players.map(p => p.seat));
      player = { username: socket.user.username, seat: [0,1,2,3].find(n => !used.has(n)), connected: true };
      room.players.push(player);
    }
    player.connected = true;
    player.reconnectUntil = null;
    try { await Storage.saveRoom(room); }
    catch (error) {
      if (createdRoom) rooms.delete(room.code);
      else {
        Object.keys(room).forEach(key => delete room[key]);
        Object.assign(room, previous);
      }
      throw error;
    }

    socket.join(room.code);
    socket.data.roomCode = room.code;
    socket.emit('room:joined', publicRoom(room));
    io.to(room.code).emit('room:update', publicRoom(room));

    // The fourth connected player starts the deal automatically; no host button is required.
    if (!room.game && room.players.length === 4 && room.players.every(p => p.connected)) {
      const beforeStart = JSON.parse(JSON.stringify(room));
      room.game = makeRoomGame(room);
      room.dealer = room.game.dealer;
      const matchId = crypto.randomUUID();
      try {
        await Storage.startMatch({ matchId, usernames: room.players.map(p => p.username), room });
      } catch (error) {
        Object.keys(room).forEach(key => delete room[key]);
        Object.assign(room, beforeStart);
        try { await Storage.saveRoom(room); } catch (_saveError) { /* Keep the original start error. */ }
        const message = error.message || 'Не удалось начать матч. Попробуйте быстрый поиск ещё раз.';
        for (const member of room.players) {
          const sid = socketsByUser.get(member.username);
          if (sid) io.to(sid).emit('app:error', message);
        }
        io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
        return;
      }
      broadcastGame(room);
      await broadcastWallets(room);
    } else if (room.game) {
      broadcastGame(room);
    }
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
    };
    const queued = matchmakingQueue.then(joinMatchmaking, joinMatchmaking);
    matchmakingQueue = queued.catch(() => {});
    await queued;
  });
  safeOn('disconnect', async () => { await leaveRoom(socket); if (socketsByUser.get(socket.user.username) === socket.id) socketsByUser.delete(socket.user.username); });
});

async function startServer() {
  await Storage.init({ usersFile: USERS_FILE, roomsFile: ROOMS_FILE, resultsFile: RESULTS_FILE, adminConfigFile: ADMIN_CONFIG_FILE });
  await MusicStorage.init({ musicDir: MUSIC_DIR });
  adminConfig = await Storage.getAdminConfig(DEFAULT_ADMIN_CONFIG);
  if (adminConfig.musicTrack && !(await MusicStorage.exists(adminConfig.musicTrack))) {
    console.warn('Configured music track is missing from the active music storage; clearing the selection.');
    adminConfig = { ...adminConfig, musicTrack: '' };
    await Storage.setAdminConfig(adminConfig);
  }
  const restoredRooms = await Storage.loadRooms();
  for (const room of restoredRooms) {
    if (!room || typeof room.code !== 'string' || !Array.isArray(room.players)) continue;
    for (const player of room.players) { player.connected = false; player.reconnectUntil = null; }
    rooms.set(room.code, room);
  }
  server.listen(PORT, () => {
    console.log(`Armenian Blot Online listening on :${PORT}`);
    console.log(`Storage backend: ${Storage.backend()}; durable: ${Storage.isDurable()}`);
    console.log(`Music storage backend: ${MusicStorage.backend()}; durable: ${MusicStorage.isDurable()}`);
  });
}
startServer().catch(error => {
  console.error('Armenian Blot startup failed:', error);
  process.exit(1);
});
