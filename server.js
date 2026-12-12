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
const atomicWriteJson = require('./lib/atomic-json');
const migratePersistentFiles = require('./lib/migrate-persistent-files');
const isAllowedAudioFile = require('./lib/audio-upload');
const BlotOnline = require('./online-engine');

const PORT = Number(process.env.PORT || 3000);
const RECONNECT_GRACE_MS = Number.isSafeInteger(Number(process.env.AB_RECONNECT_GRACE_MS)) && Number(process.env.AB_RECONNECT_GRACE_MS) >= 50 ? Number(process.env.AB_RECONNECT_GRACE_MS) : 90000;
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('Set JWT_SECRET to a random secret of at least 32 characters.');
  process.exit(1);
}
const DATA_DIR = process.env.AB_DATA_DIR || path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const MUSIC_DIR = process.env.AB_MUSIC_DIR || path.join(__dirname, 'uploads', 'music');
const ADMIN_CONFIG_FILE = path.join(DATA_DIR, 'admin-config.json');
fs.mkdirSync(MUSIC_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
const storageMigration = migratePersistentFiles({
  legacyDataDir: path.join(__dirname, 'data'),
  dataDir: DATA_DIR,
  legacyMusicDir: path.join(__dirname, 'uploads', 'music'),
  musicDir: MUSIC_DIR
});
if (storageMigration.copied.length) {
  console.log('Migrated existing data into configured persistent storage:', storageMigration.copied.join(', '));
}
if (!fs.existsSync(USERS_FILE)) atomicWriteJson(USERS_FILE, {});
const DEFAULT_ADMIN_CONFIG = { tableColor: '#145b3e', accentColor: '#e5c27a', tableTheme: 'green', cardStyle: 'classic', buttonStyle: 'classic', buttonColor: 'gold', animationsEnabled: true, targetScore: 101, botSpeed: 550, botLevel: 'smart', botNames: ['Арам', 'Миша', 'Карен'], announcement: '', musicEnabled: true, soundEnabled: true, musicTrack: '', terz: true, fifty: true, hundred: true, fourKind: true, blot: true, capotEnabled: true, contraEnabled: true, recontraEnabled: true, specialRaiseEnabled: true };
if (!fs.existsSync(ADMIN_CONFIG_FILE)) atomicWriteJson(ADMIN_CONFIG_FILE, DEFAULT_ADMIN_CONFIG);
const SYSTEM_KEY = '__armenian_blot_system__';
const readUsers = () => {
  const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
  if (!users[SYSTEM_KEY] || typeof users[SYSTEM_KEY] !== 'object') users[SYSTEM_KEY] = {};
  if (!users[SYSTEM_KEY].matches || typeof users[SYSTEM_KEY].matches !== 'object') users[SYSTEM_KEY].matches = {};
  if (!Array.isArray(users[SYSTEM_KEY].adminActions)) users[SYSTEM_KEY].adminActions = [];
  return users;
};
const writeUsers = users => atomicWriteJson(USERS_FILE, users);
function refundInterruptedMatches() {
  const users = readUsers();
  let changed = false;
  for (const match of Object.values(users[SYSTEM_KEY].matches)) {
    if (!match || match.status !== 'charged') continue;
    const fee = Number.isSafeInteger(match.entryFee) ? match.entryFee : 100;
    for (const username of match.players || []) {
      const account = users[String(username).toLocaleLowerCase()];
      if (account && Number.isSafeInteger(account.chips)) account.chips += fee;
    }
    match.status = 'refunded_after_restart';
    match.refundedAt = new Date().toISOString();
    changed = true;
  }
  if (changed) writeUsers(users);
}
refundInterruptedMatches();
function makeRoomGame(room) {
  // Freeze the admin configuration at match creation. Every later deal in this match
  // must use the same rules and target; admin changes apply to the next match only.
  if (!room.matchConfig) {
    let config = DEFAULT_ADMIN_CONFIG;
    try { config = { ...DEFAULT_ADMIN_CONFIG, ...JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf8')) }; } catch (_e) { /* Use safe defaults if settings cannot be read. */ }
    room.matchConfig = {
      targetScore: config.targetScore,
      rules: {
        terz: config.terz,
        fifty: config.fifty,
        hundred: config.hundred,
        fourKind: config.fourKind,
        blot: config.blot,
        capotEnabled: config.capotEnabled,
        contraEnabled: config.contraEnabled,
        recontraEnabled: config.recontraEnabled,
        specialRaiseEnabled: config.specialRaiseEnabled
      }
    };
  }
  return BlotOnline.makeGame({ ...room, targetScore: room.matchConfig.targetScore, rules: { ...room.matchConfig.rules } });
}
const app = express();
app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
const allowedOrigin = process.env.CORS_ORIGIN;
if (allowedOrigin) app.use(cors({ origin: allowedOrigin.split(',').map(x => x.trim()), credentials: true }));
app.use(express.json({ limit: '16kb' }));
const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: 'draft-7', legacyHeaders: false });
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads/music', express.static(MUSIC_DIR, { fallthrough: false, maxAge: '1h' })); 
app.use('/admin', express.static(path.join(__dirname, 'admin')));
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: allowedOrigin ? allowedOrigin.split(',').map(x => x.trim()) : false, credentials: true } });
const rooms = new Map();
const tournaments = new Map();
let tournamentSequence = 0;
const socketsByUser = new Map();

function cleanName(value) {
  return typeof value === 'string' ? value.trim().replace(/[^\p{L}\p{N}_ -]/gu, '').slice(0, 20) : '';
}
function issueToken(username) {
  return jwt.sign({ sub: username }, JWT_SECRET, { expiresIn: '7d' });
}
function publicRoom(room) {
  return { code: room.code, host: room.host, matchmaking: !!room.matchmaking, tournament: !!room.tournamentId, status: room.game ? room.game.phase : (room.players.length === 4 ? 'full' : 'waiting'), players: room.players.map(p => ({ username: p.username, seat: p.seat, connected: p.connected })), capacity: 4 };
}
function publicTournament(tournament) {
  return {
    id: tournament.id,
    title: tournament.title,
    format: 'Бесплатный турнир на 8 игроков · полуфиналы + финал',
    status: tournament.status,
    participants: tournament.participants.slice(),
    rounds: (tournament.rounds || []).map(round => ({
      name: round.name,
      matches: round.matches.map(match => ({
        index: match.index,
        status: match.status,
        participants: match.participants.slice(),
        roomCode: match.roomCode || null,
        winners: (match.winners || []).slice(),
        runnersUp: (match.runnersUp || []).slice(),
        score: match.score || null
      }))
    })),
    champions: (tournament.champions || []).slice(),
    runnerUp: (tournament.runnerUp || []).slice(),
    cancelReason: tournament.cancelReason || '',
    score: tournament.score || null,
    createdAt: tournament.createdAt,
    finishedAt: tournament.finishedAt || null
  };
}
function tournamentList() {
  return [...tournaments.values()].slice(-12).reverse().map(publicTournament);
}
function broadcastTournaments() {
  io.emit('tournaments:update', tournamentList());
}
function removeTournamentRegistration(username) {
  let changed = false;
  for (const tournament of tournaments.values()) {
    if (tournament.status !== 'registration') continue;
    const updated = tournament.participants.filter(name => name !== username);
    if (updated.length !== tournament.participants.length) {
      tournament.participants = updated;
      changed = true;
    }
  }
  if (changed) broadcastTournaments();
}
function getActiveTournamentForUser(username) {
  return [...tournaments.values()].find(t => t.status === 'in_progress' && t.participants.includes(username)) || null;
}
function createTournamentRoom(tournament, participants, roundIndex, matchIndex) {
  if (!tournament || participants.length !== 4) return false;
  const connectedPlayers = participants.map(username => {
    const sid = socketsByUser.get(username);
    const client = sid && io.sockets.sockets.get(sid);
    return client && client.connected ? { username, socket: client } : null;
  });
  if (connectedPlayers.some(player => !player)) return false;

  let code;
  do { code = Math.random().toString(36).slice(2, 8).toUpperCase(); } while (rooms.has(code));
  const room = {
    code,
    host: connectedPlayers[0].username,
    tournamentId: tournament.id,
    tournamentRoundIndex: roundIndex,
    tournamentMatchIndex: matchIndex,
    freeEntry: true,
    dealer: -1,
    scores: [0, 0],
    game: null,
    players: connectedPlayers.map((player, seat) => ({ username: player.username, seat, connected: true }))
  };
  rooms.set(code, room);

  const match = tournament.rounds[roundIndex].matches[matchIndex];
  match.roomCode = code;
  match.status = 'in_progress';
  for (const player of connectedPlayers) {
    const oldRoom = getRoomForSocket(player.socket);
    if (oldRoom) {
      const oldPlayer = oldRoom.players.find(item => item.username === player.username);
      if (oldPlayer) oldPlayer.connected = false;
      player.socket.leave(oldRoom.code);
      io.to(oldRoom.code).emit('room:update', publicRoom(oldRoom));
    }
    player.socket.join(code);
    player.socket.data.roomCode = code;
    player.socket.emit('room:joined', publicRoom(room));
  }
  room.game = makeRoomGame(room);
  room.dealer = room.game.dealer;
  broadcastGame(room);
  io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  return true;
}
function startTournamentBracket(tournament) {
  if (!tournament || tournament.status !== 'registration' || tournament.participants.length !== 8) return false;
  const connected = tournament.participants.every(username => {
    const sid = socketsByUser.get(username);
    const client = sid && io.sockets.sockets.get(sid);
    return !!(client && client.connected);
  });
  if (!connected) {
    const available = tournament.participants.filter(username => {
      const sid = socketsByUser.get(username);
      const client = sid && io.sockets.sockets.get(sid);
      return !!(client && client.connected);
    });
    tournament.participants = available;
    broadcastTournaments();
    return false;
  }
  tournament.status = 'in_progress';
  tournament.rounds = [
    { name: 'Полуфиналы', matches: [
      { index: 0, status: 'waiting', participants: tournament.participants.slice(0, 4), winners: [], runnersUp: [], roomCode: null, score: null },
      { index: 1, status: 'waiting', participants: tournament.participants.slice(4, 8), winners: [], runnersUp: [], roomCode: null, score: null }
    ]},
    { name: 'Финал', matches: [] }
  ];
  const first = createTournamentRoom(tournament, tournament.rounds[0].matches[0].participants, 0, 0);
  const second = createTournamentRoom(tournament, tournament.rounds[0].matches[1].participants, 0, 1);
  if (!first || !second) {
    tournament.status = 'cancelled';
    tournament.cancelReason = 'Не удалось подключить всех восьмерых участников. Турнир отменён.';
    tournament.finishedAt = new Date().toISOString();
    const result = publicTournament(tournament);
    for (const username of tournament.participants) {
      const sid = socketsByUser.get(username);
      if (sid) io.to(sid).emit('tournament:cancelled', result);
    }
    closeTournamentRooms(tournament.id, tournament.cancelReason);
    broadcastTournaments();
    return false;
  }
  broadcastTournaments();
  return true;
}
function finishTournamentMatch(room) {
  if (!room.tournamentId || !room.game || room.game.phase !== 'finished') return;
  const tournament = tournaments.get(room.tournamentId);
  if (!tournament || tournament.status !== 'in_progress') return;
  const round = tournament.rounds[room.tournamentRoundIndex];
  const match = round && round.matches[room.tournamentMatchIndex];
  if (!match || match.status !== 'in_progress') return;

  const scores = room.game.scores || [0, 0];
  let winnerTeam = scores[0] === scores[1] ? -1 : (scores[0] > scores[1] ? 0 : 1);
  if (winnerTeam < 0) {
    const tricks = room.game.tricks || [0, 0];
    winnerTeam = tricks[0] === tricks[1] ? -1 : (tricks[0] > tricks[1] ? 0 : 1);
  }
  if (winnerTeam < 0) {
    tournament.status = 'cancelled';
    tournament.cancelReason = 'Матч завершился вничью даже по числу взяток. Турнир отменён без списания фишек.';
    tournament.finishedAt = new Date().toISOString();
    match.status = 'draw';
    match.score = scores.slice();
    const result = publicTournament(tournament);
    for (const username of tournament.participants) {
      const sid = socketsByUser.get(username);
      if (sid) io.to(sid).emit('tournament:cancelled', result);
    }
    closeTournamentRooms(tournament.id, tournament.cancelReason);
    broadcastTournaments();
    return;
  }

  match.status = 'completed';
  match.score = scores.slice();
  match.winners = room.players.filter(player => player.seat % 2 === winnerTeam).map(player => player.username);
  match.runnersUp = room.players.filter(player => player.seat % 2 !== winnerTeam).map(player => player.username);
  if (room.tournamentRoundIndex === 0) {
    const semifinals = tournament.rounds[0].matches;
    if (semifinals.every(item => item.status === 'completed')) {
      // Seats 0 and 2 form one team; seats 1 and 3 form the other.
      const firstPair = semifinals[0].winners;
      const secondPair = semifinals[1].winners;
      const finalPlayers = [firstPair[0], secondPair[0], firstPair[1], secondPair[1]];
      tournament.rounds[1].matches = [{
        index: 0, status: 'waiting', participants: finalPlayers, winners: [], runnersUp: [], roomCode: null, score: null
      }];
      const started = createTournamentRoom(tournament, finalPlayers, 1, 0);
      if (!started) {
        tournament.status = 'cancelled';
        tournament.cancelReason = 'Не удалось собрать финал. Турнир отменён без списания фишек.';
        tournament.finishedAt = new Date().toISOString();
      }
    }
  } else {
    tournament.status = 'completed';
    tournament.score = scores.slice();
    tournament.champions = match.winners.slice();
    tournament.runnerUp = match.runnersUp.slice();
    tournament.finishedAt = new Date().toISOString();
    const result = publicTournament(tournament);
    for (const username of tournament.participants) {
      const sid = socketsByUser.get(username);
      if (sid) io.to(sid).emit('tournament:result', result);
    }
    closeTournamentRooms(tournament.id, null);
    while (tournaments.size > 30) tournaments.delete(tournaments.keys().next().value);
  }
  broadcastTournaments();
}
function getUserRecord(username) {
  const users = readUsers();
  const key = String(username).toLocaleLowerCase();
  const user = users[key];
  if (!user) throw new Error('Аккаунт игрока не найден: ' + username);
  if (!Number.isSafeInteger(user.chips) || user.chips < 0) user.chips = 1000;
  return { users, key, user };
}
function emitWallet(username) {
  const sid = socketsByUser.get(username);
  if (!sid) return;
  const { user } = getUserRecord(username);
  io.to(sid).emit('wallet:update', { chips: user.chips });
}
function chargeMatchEntry(room) {
  if (room.entryFeeCharged) return true;
  if (room.players.length !== 4 || room.players.some(p => !p.connected)) return false;
  const users = readUsers();
  const records = room.players.map(p => {
    const key = p.username.toLocaleLowerCase();
    const user = users[key];
    if (!user) throw new Error('Аккаунт игрока не найден: ' + p.username);
    if (!Number.isSafeInteger(user.chips) || user.chips < 0) user.chips = 1000;
    return { username: p.username, user };
  });
  const poor = records.filter(x => x.user.chips < 100);
  if (poor.length) {
    const poorNames = new Set(poor.map(x => x.username));
    for (const p of poor) {
      const sid = socketsByUser.get(p.username);
      const client = sid && io.sockets.sockets.get(sid);
      if (client) {
        client.emit('app:error', 'Недостаточно фишек. Для входа в партию нужно 100 фишек.');
        client.leave(room.code);
        client.data.roomCode = null;
      }
    }
    room.players = room.players.filter(p => !poorNames.has(p.username));
    if (!room.players.some(p => p.username === room.host)) room.host = room.players[0]?.username || '';
    io.to(room.code).emit('room:update', publicRoom(room));
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
    return false;
  }
  const matchId = room.matchId || crypto.randomUUID();
  const previous = users[SYSTEM_KEY].matches[matchId];
  if (previous && ['charged', 'settled', 'refunded_after_restart', 'refunded_tie'].includes(previous.status)) {
    room.matchId = matchId;
    room.entryFeeCharged = previous.status === 'charged' || previous.status === 'settled';
    room.entryFee = 100;
    room.payoutSettled = previous.status !== 'charged';
    return room.entryFeeCharged;
  }
  for (const x of records) x.user.chips -= 100;
  room.matchId = matchId;
  room.entryFeeCharged = true;
  room.entryFee = 100;
  room.payoutSettled = false;
  users[SYSTEM_KEY].matches[matchId] = {
    status: 'charged',
    entryFee: 100,
    players: records.map(x => x.username),
    roomCode: room.code,
    chargedAt: new Date().toISOString()
  };
  writeUsers(users);
  for (const x of records) emitWallet(x.username);
  return true;
}
function settleMatch(room) {
  if (!room.game || room.game.phase !== 'finished' || room.payoutSettled || !room.entryFeeCharged) return;
  const users = readUsers();
  const ledger = users[SYSTEM_KEY].matches[room.matchId];
  if (!ledger || ledger.status !== 'charged') {
    room.payoutSettled = true;
    return;
  }
  const scores = room.game.scores || [0, 0];
  const winningTeam = scores[0] === scores[1] ? -1 : (scores[0] > scores[1] ? 0 : 1);
  if (winningTeam < 0) {
    for (const username of ledger.players) {
      const user = users[String(username).toLocaleLowerCase()];
      if (user) user.chips += ledger.entryFee;
    }
    ledger.status = 'refunded_tie';
    ledger.refundedAt = new Date().toISOString();
    writeUsers(users);
    room.payoutSettled = true;
    room.payout = 0;
    for (const username of ledger.players) emitWallet(username);
    io.to(room.code).emit('match:payout', { winningTeam: -1, amountPerWinner: 0, refunded: true });
    return;
  }
  const winners = room.players.filter(p => p.seat % 2 === winningTeam);
  if (winners.length !== 2) throw new Error('Невозможно начислить выигрыш: команда победителей неполная.');
  for (const p of winners) {
    const user = users[p.username.toLocaleLowerCase()];
    if (!user) throw new Error('Аккаунт победителя не найден: ' + p.username);
    if (!Number.isSafeInteger(user.chips) || user.chips < 0) user.chips = 1000;
    user.chips += 150;
  }
  ledger.status = 'settled';
  ledger.winningTeam = winningTeam;
  ledger.payout = 300;
  ledger.settledAt = new Date().toISOString();
  writeUsers(users);
  room.payoutSettled = true;
  room.payout = 300;
  for (const p of winners) emitWallet(p.username);
  io.to(room.code).emit('match:payout', { winningTeam, amountPerWinner: 150 });
}
function refundMatch(room, status = 'refunded_abandoned', reason = 'Партия отменена. Входные фишки возвращены.') {
  if (!room || !room.entryFeeCharged || room.payoutSettled) return false;
  const users = readUsers();
  const ledger = users[SYSTEM_KEY].matches[room.matchId];
  if (!ledger || ledger.status !== 'charged') {
    room.payoutSettled = true;
    return false;
  }
  const fee = Number.isSafeInteger(ledger.entryFee) ? ledger.entryFee : 100;
  for (const username of ledger.players || []) {
    const user = users[String(username).toLocaleLowerCase()];
    if (user && Number.isSafeInteger(user.chips)) user.chips += fee;
  }
  ledger.status = status;
  ledger.refundedAt = new Date().toISOString();
  ledger.refundReason = String(reason).slice(0, 160);
  writeUsers(users);
  room.payoutSettled = true;
  room.payout = 0;
  for (const username of ledger.players || []) emitWallet(username);
  io.to(room.code).emit('match:refund', { amountPerPlayer: fee, reason: ledger.refundReason });
  return true;
}
function closeTournamentRooms(tournamentId, notice) {
  for (const [code, room] of [...rooms.entries()]) {
    if (room.tournamentId !== tournamentId) continue;
    if (notice) io.to(code).emit('app:error', notice);
    for (const player of room.players) {
      const sid = socketsByUser.get(player.username);
      const client = sid && io.sockets.sockets.get(sid);
      if (client && client.data.roomCode === code) {
        client.leave(code);
        client.data.roomCode = null;
      }
    }
    rooms.delete(code);
  }
  io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
}
function cancelTournamentRoom(room, reason) {
  if (!room || !room.tournamentId) return;
  const tournament = tournaments.get(room.tournamentId);
  if (!tournament || tournament.status === 'completed' || tournament.status === 'cancelled') return;
  tournament.status = 'cancelled';
  tournament.cancelReason = String(reason || 'Турнирный матч отменён.').slice(0, 160);
  tournament.finishedAt = new Date().toISOString();
  const result = publicTournament(tournament);
  for (const username of tournament.participants) {
    const sid = socketsByUser.get(username);
    if (sid) io.to(sid).emit('tournament:cancelled', result);
  }
  closeTournamentRooms(tournament.id, tournament.cancelReason);
  broadcastTournaments();
}
function broadcastGame(room) {
  if (!room.game) return;
  for (const p of room.players) {
    const sid = socketsByUser.get(p.username);
    if (sid && p.connected) io.to(sid).emit('game:state', BlotOnline.publicState(room.game, p.seat, publicRoom(room).players));
  }
  io.to(room.code).emit('room:update', publicRoom(room));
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
    p.reconnectUntil = Date.now() + RECONNECT_GRACE_MS;
    setTimeout(() => {
      const current = rooms.get(room.code);
      if (!current) return;
      const stale = current.players.find(x => x.username === p.username);
      if (stale && !stale.connected && stale.reconnectUntil && stale.reconnectUntil <= Date.now()) {
        if (current.game && current.game.phase !== 'finished') {
          refundMatch(current, 'refunded_abandoned', 'Игрок не вернулся в течение 90 секунд. Партия отменена, вход возвращён.');
          cancelTournamentRoom(current, 'Игрок не вернулся в течение 90 секунд. Турнирный матч отменён.');
          io.to(room.code).emit('app:error', 'Игрок не вернулся в течение 90 секунд. Партия закрыта.');
          for (const member of current.players) {
            const memberSid = socketsByUser.get(member.username);
            const client = memberSid && io.sockets.sockets.get(memberSid);
            if (client && client.data.roomCode === room.code) {
              client.leave(room.code);
              client.data.roomCode = null;
            }
          }
          rooms.delete(room.code);
        } else {
          current.players = current.players.filter(x => x.username !== p.username);
          if (!current.players.some(x => x.username === current.host)) current.host = current.players.find(x => x.connected)?.username || current.players[0]?.username || '';
          if (!current.players.length) rooms.delete(room.code);
          else io.to(room.code).emit('room:update', publicRoom(current));
        }
        io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
      }
    }, RECONNECT_GRACE_MS + 100).unref();
  }
}

app.post('/api/register', authLimiter, async (req, res) => {
  const username = cleanName(req.body.username);
  const password = req.body.password;
  if (username.length < 3 || username.length > 20 || username.toLocaleLowerCase() === SYSTEM_KEY) return res.status(400).json({ error: 'Имя должно содержать 3–20 символов и не должно быть системным.' });
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) return res.status(400).json({ error: 'Пароль должен содержать 8–72 символа.' });
  const users = readUsers();
  const key = username.toLocaleLowerCase();
  if (users[key]) return res.status(409).json({ error: 'Это имя уже занято.' });
  users[key] = { username, passwordHash: await bcrypt.hash(password, 12), chips: 1000, banned: false, createdAt: new Date().toISOString() };
  writeUsers(users);
  res.json({ token: issueToken(username), username });
});
app.post('/api/login', authLimiter, async (req, res) => {
  const username = cleanName(req.body.username);
  const password = req.body.password;
  const users = readUsers();
  const user = users[username.toLocaleLowerCase()];
  if (!user || typeof password !== 'string' || !await bcrypt.compare(password, user.passwordHash)) return res.status(401).json({ error: 'Неверное имя или пароль.' });
  if (user.banned) return res.status(403).json({ error: 'Этот аккаунт заблокирован главным администратором.' });
  if (!Number.isSafeInteger(user.chips) || user.chips < 0) { user.chips = 1000; writeUsers(users); }
  res.json({ token: issueToken(user.username), username: user.username });
});
app.get('/api/me', (req, res) => {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const payload = jwt.verify(token, JWT_SECRET);
    const users = readUsers();
    const user = users[String(payload.sub || '').toLocaleLowerCase()];
    if (!user) return res.status(401).json({ error: 'Аккаунт не найден.' });
    if (user.banned) return res.status(403).json({ error: 'Этот аккаунт заблокирован главным администратором.' });
    if (!Number.isSafeInteger(user.chips) || user.chips < 0) { user.chips = 1000; writeUsers(users); }
    res.set('Cache-Control', 'no-store').json({ username: user.username, chips: user.chips });
  } catch (_e) { res.status(401).json({ error: 'Требуется повторный вход.' }); }
});
app.get('/api/health', (_req, res) => res.set('Cache-Control', 'no-store').json({ ok: true, service: 'Armenian Blot Online', version: '0.27.10', commit: process.env.RENDER_GIT_COMMIT || 'unknown' }));

const musicStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, MUSIC_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const safe = path.basename(file.originalname, ext).normalize('NFKD').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'track';
    cb(null, Date.now() + '-' + safe + ext);
  }
});
const musicUpload = multer({
  storage: musicStorage,
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!isAllowedAudioFile(file)) {
      return cb(new Error('Разрешены только аудиофайлы MP3, WAV, OGG, WEBM, M4A, AAC и FLAC с соответствующим типом содержимого.'));
    }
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
  const supplied = Buffer.from(typeof req.body.password === 'string' ? req.body.password : '');
  const expected = Buffer.from(configured);
  if (supplied.length > 200 || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected))
    return res.status(401).json({ error: 'Неверный пароль администратора.' });
  const token = jwt.sign({ sub: 'main-admin', role: 'admin' }, JWT_SECRET, { expiresIn: '12h' });
  res.set('Cache-Control', 'no-store').json({ token });
});
app.get('/api/admin/overview', requireAdmin, (_req, res) => {
  try {
    const users = readUsers();
    const players = Object.entries(users)
      .filter(([key, user]) => key !== SYSTEM_KEY && user && typeof user === 'object' && typeof user.passwordHash === 'string')
      .map(([, user]) => ({
        username: user.username,
        chips: Number.isSafeInteger(user.chips) ? user.chips : 0,
        createdAt: user.createdAt || null,
        banned: !!user.banned,
        online: socketsByUser.has(user.username)
      }))
      .sort((a, b) => a.username.localeCompare(b.username));
    res.set('Cache-Control', 'no-store').json({
      onlineCount: players.filter(p => p.online).length,
      playerCount: players.length,
      roomCount: rooms.size,
      rooms: [...rooms.values()].map(publicRoom),
      players,
      recentActions: users[SYSTEM_KEY].adminActions.slice(-30).reverse()
    });
  } catch (_e) { res.status(500).json({ error: 'Не удалось загрузить состояние сервера.' }); }
});
app.put('/api/admin/users/:username/ban', requireAdmin, (req, res) => {
  const username = cleanName(req.params.username);
  const users = readUsers();
  const key = username.toLocaleLowerCase();
  const user = users[key];
  if (!user || typeof user.passwordHash !== 'string') return res.status(404).json({ error: 'Игрок не найден.' });
  if (typeof req.body.banned !== 'boolean') return res.status(400).json({ error: 'Укажи banned: true или false.' });
  user.banned = req.body.banned;
  users[SYSTEM_KEY].adminActions.push({ type: user.banned ? 'player_banned' : 'player_unbanned', username: user.username, at: new Date().toISOString() });
  users[SYSTEM_KEY].adminActions = users[SYSTEM_KEY].adminActions.slice(-200);
  writeUsers(users);
  if (user.banned) {
    const sid = socketsByUser.get(user.username);
    const client = sid && io.sockets.sockets.get(sid);
    if (client) {
      client.emit('app:error', 'Аккаунт заблокирован главным администратором.');
      client.disconnect(true);
    }
  }
  res.json({ ok: true, username: user.username, banned: user.banned });
});
app.put('/api/admin/users/:username/chips', requireAdmin, (req, res) => {
  const username = cleanName(req.params.username);
  const users = readUsers();
  const key = username.toLocaleLowerCase();
  const user = users[key];
  if (!user || typeof user.passwordHash !== 'string') return res.status(404).json({ error: 'Игрок не найден.' });
  const chips = Number(req.body.chips);
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 120) : '';
  if (!Number.isSafeInteger(chips) || chips < 0 || chips > 1000000000) return res.status(400).json({ error: 'Баланс должен быть целым числом от 0 до 1 000 000 000.' });
  if (reason.length < 3) return res.status(400).json({ error: 'Укажи причину изменения баланса (не менее 3 символов).' });
  const previous = Number.isSafeInteger(user.chips) ? user.chips : 0;
  user.chips = chips;
  users[SYSTEM_KEY].adminActions.push({ type: 'wallet_adjustment', username: user.username, previous, chips, reason, at: new Date().toISOString() });
  users[SYSTEM_KEY].adminActions = users[SYSTEM_KEY].adminActions.slice(-200);
  writeUsers(users);
  emitWallet(user.username);
  res.json({ ok: true, username: user.username, previous, chips });
});
app.delete('/api/admin/rooms/:code', requireAdmin, (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const room = rooms.get(code);
  if (!room) return res.status(404).json({ error: 'Комната не найдена.' });
  io.to(code).emit('app:error', 'Комната закрыта главным администратором.');
  refundMatch(room, 'refunded_admin', 'Главный администратор закрыл партию. Входные фишки возвращены.');
  cancelTournamentRoom(room, 'Главный администратор закрыл турнирный матч.');
  for (const player of room.players) {
    const sid = socketsByUser.get(player.username);
    const client = sid && io.sockets.sockets.get(sid);
    if (client && client.data.roomCode === code) {
      client.leave(code);
      client.data.roomCode = null;
    }
  }
  rooms.delete(code);
  io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  res.json({ ok: true, code });
});
app.get('/api/admin/music', requireAdmin, (_req, res) => {
  const tracks = fs.readdirSync(MUSIC_DIR, { withFileTypes: true })
    .filter(x => x.isFile())
    .map(x => ({ name: x.name, url: '/uploads/music/' + encodeURIComponent(x.name), size: fs.statSync(path.join(MUSIC_DIR, x.name)).size }))
    .sort((a,b) => a.name.localeCompare(b.name));
  res.json({ tracks });
});
app.post('/api/admin/music', requireAdmin, (req, res, next) => {
  musicUpload.single('track')(req, res, err => {
    if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.message || 'Не удалось загрузить файл.' });
    if (!req.file) return res.status(400).json({ error: 'Выберите музыкальный файл.' });
    res.status(201).json({ track: { name: req.file.filename, url: '/uploads/music/' + encodeURIComponent(req.file.filename), size: req.file.size } });
  });
});
app.get('/api/game-config', (_req, res) => {
  try { const saved = JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf8')); res.set('Cache-Control', 'no-store').json({ config: { ...DEFAULT_ADMIN_CONFIG, ...saved } }); }
  catch (_e) { res.status(500).json({ error: 'Не удалось прочитать настройки игры.' }); }
});
app.get('/api/admin/config', requireAdmin, (_req, res) => {
  try {
    const saved = JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf8'));
    res.json({ config: { ...DEFAULT_ADMIN_CONFIG, ...saved } });
  } catch (_e) { res.status(500).json({ error: 'Не удалось прочитать настройки.' }); }
});
app.put('/api/admin/config', requireAdmin, (req, res) => {
  const input = req.body || {};
  const hex = v => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
  const config = {
    tableColor: hex(input.tableColor) ? input.tableColor : DEFAULT_ADMIN_CONFIG.tableColor,
    accentColor: hex(input.accentColor) ? input.accentColor : DEFAULT_ADMIN_CONFIG.accentColor,
    targetScore: [51, 101, 151, 201, 301].includes(Number(input.targetScore)) ? Number(input.targetScore) : DEFAULT_ADMIN_CONFIG.targetScore,
    botSpeed: [250, 550, 900].includes(Number(input.botSpeed)) ? Number(input.botSpeed) : DEFAULT_ADMIN_CONFIG.botSpeed,
    musicEnabled: input.musicEnabled !== false,
    soundEnabled: input.soundEnabled !== false,
    musicTrack: typeof input.musicTrack === 'string' && input.musicTrack.length <= 120 && path.basename(input.musicTrack) === input.musicTrack && (!input.musicTrack || (fs.existsSync(path.join(MUSIC_DIR, input.musicTrack)) && fs.statSync(path.join(MUSIC_DIR, input.musicTrack)).isFile())) ? input.musicTrack : '',
    terz: input.terz !== false,
    fifty: input.fifty !== false,
    hundred: input.hundred !== false,
    fourKind: input.fourKind !== false,
    blot: input.blot !== false,
    capotEnabled: input.capotEnabled !== false,
    contraEnabled: input.contraEnabled !== false,
    recontraEnabled: input.recontraEnabled !== false,
    specialRaiseEnabled: input.specialRaiseEnabled !== false,
    tableTheme: ['green','burgundy','blue','dark'].includes(input.tableTheme) ? input.tableTheme : DEFAULT_ADMIN_CONFIG.tableTheme,
    cardStyle: ['classic','round','square'].includes(input.cardStyle) ? input.cardStyle : DEFAULT_ADMIN_CONFIG.cardStyle,
    buttonStyle: ['classic','round','square'].includes(input.buttonStyle) ? input.buttonStyle : DEFAULT_ADMIN_CONFIG.buttonStyle,
    buttonColor: ['gold','burgundy','blue','green'].includes(input.buttonColor) ? input.buttonColor : DEFAULT_ADMIN_CONFIG.buttonColor,
    animationsEnabled: input.animationsEnabled !== false,
    botLevel: ['easy','smart'].includes(input.botLevel) ? input.botLevel : DEFAULT_ADMIN_CONFIG.botLevel,
    botNames: Array.isArray(input.botNames) && input.botNames.length === 3
      ? input.botNames.map((name, i) => {
          const value = typeof name === 'string' ? name.trim().replace(/[^\p{L}\p{N}_ -]/gu, '').slice(0, 20) : '';
          return value || DEFAULT_ADMIN_CONFIG.botNames[i];
        })
      : DEFAULT_ADMIN_CONFIG.botNames.slice(),
    announcement: typeof input.announcement === 'string' ? input.announcement.trim().replace(/[<>]/g, '').slice(0, 240) : ''
  };
  try { atomicWriteJson(ADMIN_CONFIG_FILE, config); io.emit('game-config:update', { announcement: config.announcement, tableColor: config.tableColor, accentColor: config.accentColor }); res.json({ ok: true, config }); }
  catch (_e) { res.status(500).json({ error: 'Не удалось сохранить настройки.' }); }
});
app.delete('/api/admin/music/:name', requireAdmin, (req, res) => {
  const name = path.basename(req.params.name);
  if (name !== req.params.name) return res.status(400).json({ error: 'Неверное имя файла.' });
  const target = path.join(MUSIC_DIR, name);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return res.status(404).json({ error: 'Файл не найден.' });
  fs.unlinkSync(target);
  try { const config = JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf8')); if (config.musicTrack === name) { config.musicTrack = ''; atomicWriteJson(ADMIN_CONFIG_FILE, config); } } catch (_e) { /* Не блокируем удаление файла из-за ошибки настроек. */ }
  res.json({ ok: true });
});


io.use((socket, next) => {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    if (!token) return next(new Error('Требуется вход в аккаунт.'));
    const payload = jwt.verify(token, JWT_SECRET);
    const users = readUsers();
    const account = users[String(payload.sub || '').toLocaleLowerCase()];
    if (!account || account.banned) return next(new Error(account ? 'Аккаунт заблокирован.' : 'Аккаунт не найден.'));
    socket.user = { username: account.username };
    next();
  } catch (_e) { next(new Error('Сессия истекла. Войдите снова.')); }
});

io.on('connection', socket => {
  const previousId = socketsByUser.get(socket.user.username);
  if (previousId && previousId !== socket.id) {
    const previous = io.sockets.sockets.get(previousId);
    if (previous) {
      previous.emit('app:error', 'В аккаунт выполнен вход с другого устройства. Эта сессия закрыта.');
      previous.disconnect(true);
    }
  }
  socketsByUser.set(socket.user.username, socket.id);
  socket.emit('lobby:ready', { username: socket.user.username, rooms: [...rooms.values()].map(publicRoom), tournaments: tournamentList(), chips: (() => { const { user } = getUserRecord(socket.user.username); return user.chips; })() });
  socket.on('tournaments:list', () => socket.emit('tournaments:list', tournamentList()));
  socket.on('tournament:join', () => {
    const username = socket.user.username;
    const activeRoom = getRoomForSocket(socket);
    if (activeRoom && activeRoom.game && activeRoom.game.phase !== 'finished') {
      return socket.emit('app:error', 'Сначала заверши текущую партию. После её завершения сможешь записаться в турнир.');
    }
    if ([...tournaments.values()].some(t => t.status === 'in_progress' && t.participants.includes(username))) return socket.emit('app:error', 'Ты уже участвуешь в турнирном матче.');
    const existing = [...tournaments.values()].find(t => t.status === 'registration' && t.participants.includes(username));
    if (existing) return socket.emit('tournament:state', publicTournament(existing));
    removeTournamentRegistration(username);
    let tournament = [...tournaments.values()].find(t => t.status === 'registration' && t.participants.length < 8);
    if (!tournament) {
      const id = crypto.randomUUID();
      tournament = { id, title: 'Мини-турнир #' + (++tournamentSequence), status: 'registration', participants: [], createdAt: new Date().toISOString(), champions: [], runnerUp: [] };
      tournaments.set(id, tournament);
    }
    leaveRoom(socket);
    tournament.participants.push(username);
    socket.emit('tournament:state', publicTournament(tournament));
    broadcastTournaments();
    if (tournament.participants.length === 8) startTournamentBracket(tournament);
  });
  socket.on('tournament:leave', () => {
    const username = socket.user.username;
    const tournament = [...tournaments.values()].find(t => t.status === 'registration' && t.participants.includes(username));
    if (!tournament) return socket.emit('app:error', 'Нет ожидающей турнирной регистрации для выхода.');
    tournament.participants = tournament.participants.filter(name => name !== username);
    socket.emit('tournament:left', publicTournament(tournament));
    broadcastTournaments();
  });

  socket.on('room:create', () => {
    if (getActiveTournamentForUser(socket.user.username)) return socket.emit('app:error', 'Ты участвуешь в турнире. Заверши его, прежде чем создавать обычную комнату.');
    removeTournamentRegistration(socket.user.username);
    leaveRoom(socket);
    let code;
    do { code = Math.random().toString(36).slice(2, 8).toUpperCase(); } while (rooms.has(code));
    const room = { code, host: socket.user.username, dealer: -1, scores: [0,0], game: null, players: [{ username: socket.user.username, seat: 0, connected: true }] };
    rooms.set(code, room);
    socket.join(code); socket.data.roomCode = code;
    socket.emit('room:created', publicRoom(room));
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  });

  socket.on('room:join', rawCode => {
    const username = socket.user.username;
    const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
    const room = rooms.get(code);
    const activeTournament = getActiveTournamentForUser(username);
    if (activeTournament) {
      const isOwnTournamentRoom = room && room.tournamentId === activeTournament.id &&
        room.players.some(player => player.username === username);
      if (!isOwnTournamentRoom) {
        return socket.emit('app:error', 'Ты участвуешь в турнире. Обычные комнаты будут доступны после завершения.');
      }
    } else {
      removeTournamentRegistration(username);
    }
    leaveRoom(socket);
    if (!room) return socket.emit('app:error', 'Комната не найдена. Проверь код.');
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
    socket.join(code); socket.data.roomCode = code;
    socket.emit('room:joined', publicRoom(room));
    io.to(code).emit('room:update', publicRoom(room));
    if (!room.game && room.players.length === 4 && room.players.every(p => p.connected)) {
      // Start a regular invite-code room as soon as its fourth player is connected.
      // This mirrors quick matchmaking and avoids leaving all four players on the waiting screen.
      try {
        if (chargeMatchEntry(room)) {
          room.game = makeRoomGame(room);
          room.dealer = room.game.dealer;
          broadcastGame(room);
        }
      } catch (error) {
        room.game = null;
        try {
          refundMatch(room, 'refunded_start_failure', 'Не удалось запустить раздачу. Входные фишки возвращены.');
        } catch (refundError) {
          console.error('Room start refund failed:', refundError);
        }
        console.error('Room auto-start failed:', error);
        for (const player of room.players) {
          const sid = socketsByUser.get(player.username);
          if (sid) io.to(sid).emit('app:error', 'Не удалось запустить игру. Входные фишки возвращены. Создатель комнаты может попробовать начать раздачу ещё раз.');
        }
      }
    } else if (room.game) {
      broadcastGame(room);
    }
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  });

  socket.on('room:leave', () => { leaveRoom(socket); io.emit('lobby:rooms', [...rooms.values()].map(publicRoom)); });
  socket.on('game:start', () => {
    const room = getRoomForSocket(socket);
    if (!room) return socket.emit('app:error', 'Сначала войди в комнату.');
    if (room.host !== socket.user.username) return socket.emit('app:error', 'Начать раздачу может создатель комнаты.');
    if (room.players.length !== 4 || room.players.some(p => !p.connected)) return socket.emit('app:error', 'Для начала нужны 4 игрока онлайн.');
    if (room.game && !['roundEnd','redeal'].includes(room.game.phase)) return socket.emit('app:error', 'Раздача уже идёт.');
    if (!chargeMatchEntry(room)) return;
    room.game = makeRoomGame(room);
    room.dealer = room.game.dealer;
    broadcastGame(room);
  });
  socket.on('game:action', action => {
    const room = getRoomForSocket(socket);
    if (!room || !room.game) return socket.emit('app:error', 'В комнате ещё не началась раздача.');
    const player = room.players.find(p => p.username === socket.user.username);
    if (!player) return socket.emit('app:error', 'Ты не занимаешь место за этим столом.');
    try { BlotOnline.act(room.game, player.seat, action || {}); room.scores = room.game.scores.slice(); settleMatch(room); broadcastGame(room); finishTournamentMatch(room); }
    catch (e) { socket.emit('app:error', e.message || 'Недопустимый ход.'); }
  });
  socket.on('game:next', () => {
    const room = getRoomForSocket(socket);
    if (!room || !room.game || !['roundEnd','redeal'].includes(room.game.phase)) return socket.emit('app:error', 'Текущая раздача ещё не завершена.');
    if (room.host !== socket.user.username) return socket.emit('app:error', 'Следующую раздачу запускает создатель комнаты.');
    room.game = makeRoomGame(room);
    room.dealer = room.game.dealer;
    broadcastGame(room);
  });
  socket.on('matchmaking:join', () => {
    if (getActiveTournamentForUser(socket.user.username)) return socket.emit('app:error', 'Ты участвуешь в турнире. Быстрый поиск будет доступен после завершения.');
    removeTournamentRegistration(socket.user.username);
    leaveRoom(socket);
    // Quick matchmaking must never place a new player into an active deal.
    let room = [...rooms.values()].find(r => r.matchmaking && !r.game && r.players.length < 4);
    if (!room) {
      let code; do { code = Math.random().toString(36).slice(2, 8).toUpperCase(); } while (rooms.has(code));
      room = { code, host: socket.user.username, matchmaking: true, dealer: -1, scores: [0,0], game: null, players: [] }; rooms.set(code, room);
    }
    let player = room.players.find(p => p.username === socket.user.username);
    if (!player) { const used = new Set(room.players.map(p => p.seat)); player = { username: socket.user.username, seat: [0,1,2,3].find(n => !used.has(n)), connected: true }; room.players.push(player); }
    player.connected = true; socket.join(room.code); socket.data.roomCode = room.code;
    socket.emit('room:joined', publicRoom(room)); io.to(room.code).emit('room:update', publicRoom(room));
    if (!room.game && room.players.length === 4 && room.players.every(p => p.connected)) {
      try {
        if (!chargeMatchEntry(room)) {
          io.to(room.code).emit('room:update', publicRoom(room));
          io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
          return;
        }
        room.game = makeRoomGame(room);
        room.dealer = room.game.dealer;
        broadcastGame(room);
      } catch (error) {
        // A failed deal must never leave four players stuck in a full matchmaking room.
        // If the entry fee was already charged, refund it before reporting the failure.
        room.game = null;
        room.matchConfig = null;
        try {
          refundMatch(room, 'refunded_start_failure', 'Не удалось запустить раздачу. Входные фишки возвращены.');
        } catch (refundError) {
          console.error('Matchmaking refund failed:', refundError);
        }
        const message = 'Не удалось запустить игру. Входные фишки возвращены, попробуйте быстрый поиск ещё раз.';
        console.error('Matchmaking start failed:', error);
        for (const player of room.players) {
          const sid = socketsByUser.get(player.username);
          if (sid) io.to(sid).emit('app:error', message);
        }
        room.players = [];
        rooms.delete(room.code);
        io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
      }
    } else if (room.game) broadcastGame(room);
    io.emit('lobby:rooms', [...rooms.values()].map(publicRoom));
  });
  socket.on('disconnect', () => {
    // A replaced/old socket must never mark the new active session as disconnected.
    if (socketsByUser.get(socket.user.username) !== socket.id) return;
    leaveRoom(socket);
    removeTournamentRegistration(socket.user.username);
    socketsByUser.delete(socket.user.username);
  });
});

server.listen(PORT, () => console.log(`Armenian Blot Online listening on :${PORT}`));
