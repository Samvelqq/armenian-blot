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

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('Set JWT_SECRET to a random secret of at least 32 characters.');
  process.exit(1);
}
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE, '{}');
const readUsers = () => JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
const writeUsers = users => fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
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
const socketsByUser = new Map();

function cleanName(value) {
  return typeof value === 'string' ? value.trim().replace(/[^\p{L}\p{N}_ -]/gu, '').slice(0, 20) : '';
}
function issueToken(username) {
  return jwt.sign({ sub: username }, JWT_SECRET, { expiresIn: '7d' });
}
function publicRoom(room) {
  return { code: room.code, host: room.host, status: room.players.length === 4 ? 'full' : 'waiting', players: room.players.map(p => ({ username: p.username, seat: p.seat, connected: p.connected })), capacity: 4 };
}
function getRoomForSocket(socket) {
  const code = socket.data.roomCode;
  return code ? rooms.get(code) : null;
}
function leaveRoom(socket) {
  const room = getRoomForSocket(socket);
  if (!room) return;
  const p = room.players.find(x => x.username === socket.user.username);
  if (p) p.connected = false;
  socket.leave(room.code);
  socket.data.roomCode = null;
  io.to(room.code).emit('room:update', publicRoom(room));
  // Keep the seat for 90 seconds to allow a reconnect. The timeout is cancelled on rejoin.
  if (p) {
    p.reconnectUntil = Date.now() + 90000;
    setTimeout(() => {
      const current = rooms.get(room.code);
      if (!current) return;
      const stale = current.players.find(x => x.username === p.username);
      if (stale && !stale.connected && stale.reconnectUntil <= Date.now()) {
        current.players = current.players.filter(x => x.username !== p.username);
        if (!current.players.length) rooms.delete(room.code);
        else io.to(room.code).emit('room:update', publicRoom(current));
      }
    }, 90100).unref();
  }
}

app.post('/api/register', authLimiter, async (req, res) => {
  const username = cleanName(req.body.username);
  const password = req.body.password;
  if (username.length < 3 || username.length > 20) return res.status(400).json({ error: 'Имя должно содержать 3–20 символов.' });
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) return res.status(400).json({ error: 'Пароль должен содержать 8–72 символа.' });
  const users = readUsers();
  const key = username.toLocaleLowerCase();
  if (users[key]) return res.status(409).json({ error: 'Это имя уже занято.' });
  users[key] = { username, passwordHash: await bcrypt.hash(password, 12), createdAt: new Date().toISOString() };
  writeUsers(users);
  res.json({ token: issueToken(username), username });
});
app.post('/api/login', authLimiter, async (req, res) => {
  const username = cleanName(req.body.username);
  const password = req.body.password;
  const users = readUsers();
  const user = users[username.toLocaleLowerCase()];
  if (!user || typeof password !== 'string' || !await bcrypt.compare(password, user.passwordHash)) return res.status(401).json({ error: 'Неверное имя или пароль.' });
  res.json({ token: issueToken(user.username), username: user.username });
});
app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'Armenian Blot Online', version: '0.18' }));

io.use((socket, next) => {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    if (!token) return next(new Error('Требуется вход в аккаунт.'));
    const payload = jwt.verify(token, JWT_SECRET);
    socket.user = { username: payload.sub };
    next();
  } catch (_e) { next(new Error('Сессия истекла. Войдите снова.')); }
});

io.on('connection', socket => {
  socketsByUser.set(socket.user.username, socket.id);
  socket.emit('lobby:ready', { username: socket.user.username, rooms: [...rooms.values()].map(publicRoom) });

  socket.on('room:create', () => {
    leaveRoom(socket);
    let code;
    do { code = Math.random().toString(36).slice(2, 8).toUpperCase(); } while (rooms.has(code));
    const room = { code, host: socket.user.username, players: [{ username: socket.user.username, seat: 0, connected: true }] };
    rooms.set(code, room);
    socket.join(code); socket.data.roomCode = code;
    socket.emit('room:created', publicRoom(room));
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  });

  socket.on('room:join', rawCode => {
    const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    leaveRoom(socket);
    const room = rooms.get(code);
    if (!room) return socket.emit('app:error', 'Комната не найдена. Проверь код.');
    let player = room.players.find(p => p.username === socket.user.username);
    if (!player && room.players.length >= 4) return socket.emit('app:error', 'Комната уже заполнена.');
    if (!player) {
      const used = new Set(room.players.map(p => p.seat));
      const seat = [0,1,2,3].find(n => !used.has(n));
      player = { username: socket.user.username, seat, connected: true };
      room.players.push(player);
    }
    player.connected = true; player.reconnectUntil = null;
    socket.join(code); socket.data.roomCode = code;
    socket.emit('room:joined', publicRoom(room));
    io.to(code).emit('room:update', publicRoom(room));
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  });

  socket.on('room:leave', () => { leaveRoom(socket); io.emit('lobby:rooms', [...rooms.values()].map(publicRoom)); });
  socket.on('matchmaking:join', () => {
    leaveRoom(socket);
    let room = [...rooms.values()].find(r => r.players.length < 4);
    if (!room) {
      let code; do { code = Math.random().toString(36).slice(2, 8).toUpperCase(); } while (rooms.has(code));
      room = { code, host: socket.user.username, players: [] }; rooms.set(code, room);
    }
    let player = room.players.find(p => p.username === socket.user.username);
    if (!player) { const used = new Set(room.players.map(p => p.seat)); player = { username: socket.user.username, seat: [0,1,2,3].find(n => !used.has(n)), connected: true }; room.players.push(player); }
    player.connected = true; socket.join(room.code); socket.data.roomCode = room.code;
    socket.emit('room:joined', publicRoom(room)); io.to(room.code).emit('room:update', publicRoom(room));
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  });
  socket.on('disconnect', () => { leaveRoom(socket); if (socketsByUser.get(socket.user.username) === socket.id) socketsByUser.delete(socket.user.username); });
});

server.listen(PORT, () => console.log(`Armenian Blot Online listening on :${PORT}`));
