'use strict';

const fs = require('fs');
const path = require('path');

const STARTING_BALANCE = 1000;
const MATCH_ENTRY_FEE = 100;
const WINNER_PAYOUT = 150;

let pool = null;
let usersFile = null;
let roomsFile = null;
let adminConfigFile = null;
let resultsFile = null;
let roomCache = new Map();
let durable = false;

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (_error) { return fallback; }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function userKey(username) {
  return String(username).toLocaleLowerCase();
}

async function init(options) {
  usersFile = options.usersFile;
  roomsFile = options.roomsFile;
  adminConfigFile = options.adminConfigFile;
  resultsFile = options.resultsFile || path.join(path.dirname(roomsFile), 'match-results.json');

  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'false' ? false : {
        rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED !== 'false'
      },
      max: Number(process.env.PG_POOL_MAX || 5),
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000
    });
    await pool.query('SELECT 1');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS ab_users (
        username_key TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        balance BIGINT NOT NULL DEFAULT 1000 CHECK (balance >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS ab_rooms (
        code TEXT PRIMARY KEY,
        state JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS ab_settings (
        setting_key TEXT PRIMARY KEY,
        setting_value JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS ab_wallet_ledger (
        id BIGSERIAL PRIMARY KEY,
        username_key TEXT NOT NULL REFERENCES ab_users(username_key),
        amount BIGINT NOT NULL,
        reason TEXT NOT NULL,
        reference_id TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (username_key, reason, reference_id)
      );
      CREATE TABLE IF NOT EXISTS ab_match_settlements (
        match_id TEXT PRIMARY KEY,
        outcome TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS ab_match_results (
        match_id TEXT PRIMARY KEY REFERENCES ab_match_settlements(match_id),
        room_code TEXT NOT NULL,
        players JSONB NOT NULL,
        final_scores JSONB NOT NULL,
        round_result JSONB NOT NULL,
        outcome TEXT NOT NULL,
        settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // One-time, non-destructive migration of accounts created by the earlier JSON version.
    const legacyUsers = readJson(usersFile, {});
    for (const [key, user] of Object.entries(legacyUsers)) {
      if (!user || typeof user.username !== 'string' || typeof user.passwordHash !== 'string') continue;
      const balance = Number.isSafeInteger(Number(user.balance)) && Number(user.balance) >= 0
        ? Number(user.balance) : STARTING_BALANCE;
      const usernameKey = key || userKey(user.username);
      const inserted = await pool.query(
        `INSERT INTO ab_users (username_key, username, password_hash, balance, created_at)
         VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, NOW()))
         ON CONFLICT (username_key) DO NOTHING RETURNING username_key`,
        [usernameKey, user.username, user.passwordHash, balance, user.createdAt || null]
      );
      if (inserted.rowCount) {
        await pool.query(
          `INSERT INTO ab_wallet_ledger (username_key, amount, reason, reference_id)
           VALUES ($1, $2, 'legacy_migration', 'legacy-account') ON CONFLICT DO NOTHING`,
          [usernameKey, balance]
        );
      }
    }

    const legacyConfig = readJson(adminConfigFile, null);
    if (legacyConfig) {
      await pool.query(
        `INSERT INTO ab_settings (setting_key, setting_value)
         VALUES ('admin_config', $1::jsonb) ON CONFLICT (setting_key) DO NOTHING`,
        [JSON.stringify(legacyConfig)]
      );
    }
    durable = true;
    return;
  }

  fs.mkdirSync(path.dirname(usersFile), { recursive: true });
  if (!fs.existsSync(usersFile)) writeJsonAtomic(usersFile, {});
  if (!fs.existsSync(roomsFile)) writeJsonAtomic(roomsFile, {});
  if (!fs.existsSync(resultsFile)) writeJsonAtomic(resultsFile, []);
  if (process.env.NODE_ENV === 'production') {
    console.error('WARNING: DATABASE_URL is missing. File storage is not durable on ephemeral hosts; public launch is not ready.');
  }
}

function isDurable() { return durable; }
function backend() { return durable ? 'postgres' : 'local-json'; }

async function close() {
  if (pool) {
    const activePool = pool;
    pool = null;
    await activePool.end();
  }
  durable = false;
}

async function createUser(username, passwordHash) {
  const key = userKey(username);
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `INSERT INTO ab_users (username_key, username, password_hash, balance)
         VALUES ($1, $2, $3, $4) RETURNING username, password_hash, balance`,
        [key, username, passwordHash, STARTING_BALANCE]
      );
      await client.query(
        `INSERT INTO ab_wallet_ledger (username_key, amount, reason, reference_id)
         VALUES ($1, $2, 'signup_grant', 'initial-balance')`,
        [key, STARTING_BALANCE]
      );
      await client.query('COMMIT');
      return { username: result.rows[0].username, passwordHash: result.rows[0].password_hash, balance: Number(result.rows[0].balance) };
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') {
        const duplicate = new Error('Это имя уже занято.');
        duplicate.code = 'USER_EXISTS';
        throw duplicate;
      }
      throw error;
    } finally { client.release(); }
  }

  const users = readJson(usersFile, {});
  if (users[key]) {
    const duplicate = new Error('Это имя уже занято.');
    duplicate.code = 'USER_EXISTS';
    throw duplicate;
  }
  const user = { username, passwordHash, balance: STARTING_BALANCE, createdAt: new Date().toISOString() };
  users[key] = user;
  writeJsonAtomic(usersFile, users);
  return user;
}

async function findUser(username) {
  const key = userKey(username);
  if (pool) {
    const result = await pool.query(
      'SELECT username, password_hash, balance FROM ab_users WHERE username_key = $1', [key]
    );
    if (!result.rowCount) return null;
    return { username: result.rows[0].username, passwordHash: result.rows[0].password_hash, balance: Number(result.rows[0].balance) };
  }
  const users = readJson(usersFile, {});
  const user = users[key];
  if (!user) return null;
  if (!Number.isSafeInteger(Number(user.balance)) || Number(user.balance) < 0) user.balance = STARTING_BALANCE;
  return user;
}

async function getBalance(username) {
  const user = await findUser(username);
  if (!user) throw new Error('Игровой аккаунт не найден.');
  return Number(user.balance);
}

async function listRecentResults(username, limit = 10) {
  const safeLimit = Math.max(1, Math.min(50, Number.isInteger(Number(limit)) ? Number(limit) : 10));
  if (pool) {
    const result = await pool.query(
      `SELECT match_id, room_code, players, final_scores, round_result, outcome, settled_at
       FROM ab_match_results
       WHERE players @> $1::jsonb
       ORDER BY settled_at DESC LIMIT $2`,
      [JSON.stringify([{ username }]), safeLimit]
    );
    return result.rows.map(row => ({
      matchId: row.match_id,
      roomCode: row.room_code,
      players: row.players,
      finalScores: row.final_scores,
      roundResult: row.round_result,
      outcome: row.outcome,
      settledAt: row.settled_at
    }));
  }
  return readJson(resultsFile, [])
    .filter(result => Array.isArray(result.players) && result.players.some(player => player.username === username))
    .sort((a, b) => new Date(b.settledAt).getTime() - new Date(a.settledAt).getTime())
    .slice(0, safeLimit);
}

async function loadRooms() {
  if (pool) {
    const result = await pool.query('SELECT state FROM ab_rooms ORDER BY updated_at DESC');
    return result.rows.map(row => row.state);
  }
  const stored = readJson(roomsFile, {});
  roomCache = new Map(Object.entries(stored));
  return [...roomCache.values()];
}

async function saveRoom(room, client = null) {
  if (!room || typeof room.code !== 'string') throw new Error('Некорректная комната.');
  if (pool) {
    const db = client || pool;
    await db.query(
      `INSERT INTO ab_rooms (code, state, updated_at) VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (code) DO UPDATE SET state = EXCLUDED.state, updated_at = NOW()`,
      [room.code, JSON.stringify(room)]
    );
    return;
  }
  roomCache.set(room.code, room);
  writeJsonAtomic(roomsFile, Object.fromEntries(roomCache));
}

async function deleteRoom(code) {
  if (pool) {
    await pool.query('DELETE FROM ab_rooms WHERE code = $1', [code]);
    return;
  }
  roomCache.delete(code);
  writeJsonAtomic(roomsFile, Object.fromEntries(roomCache));
}

async function getAdminConfig(fallback) {
  if (pool) {
    const result = await pool.query("SELECT setting_value FROM ab_settings WHERE setting_key = 'admin_config'");
    return result.rowCount ? { ...fallback, ...result.rows[0].setting_value } : { ...fallback };
  }
  return { ...fallback, ...readJson(adminConfigFile, {}) };
}

async function setAdminConfig(config) {
  if (pool) {
    await pool.query(
      `INSERT INTO ab_settings (setting_key, setting_value, updated_at)
       VALUES ('admin_config', $1::jsonb, NOW())
       ON CONFLICT (setting_key) DO UPDATE
       SET setting_value = EXCLUDED.setting_value, updated_at = NOW()`,
      [JSON.stringify(config)]
    );
    return;
  }
  writeJsonAtomic(adminConfigFile, config);
}

async function startMatch({ matchId, usernames, room }) {
  const uniqueNames = [...new Set(usernames)];
  if (uniqueNames.length !== 4) throw new Error('Для ставки нужны четыре разных аккаунта.');
  const alreadyCharged = room.matchCharged === true && room.matchId === matchId;
  room.matchId = matchId;
  room.matchCharged = true;
  room.settled = false;
  if (alreadyCharged) { await saveRoom(room); return; }

  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const keys = uniqueNames.map(userKey).sort();
      const result = await client.query(
        'SELECT username_key, balance FROM ab_users WHERE username_key = ANY($1::text[]) ORDER BY username_key FOR UPDATE',
        [keys]
      );
      if (result.rowCount !== 4) throw new Error('Не удалось проверить все четыре игровых аккаунта.');
      for (const row of result.rows) {
        const existing = await client.query(
          `SELECT 1 FROM ab_wallet_ledger
           WHERE username_key = $1 AND reason = 'match_entry' AND reference_id = $2`,
          [row.username_key, matchId]
        );
        if (existing.rowCount) continue;
        if (Number(row.balance) < MATCH_ENTRY_FEE) {
          const error = new Error('У каждого игрока должно быть не менее 100 фишек для начала матча.');
          error.code = 'INSUFFICIENT_BALANCE';
          throw error;
        }
        await client.query('UPDATE ab_users SET balance = balance - $2 WHERE username_key = $1', [row.username_key, MATCH_ENTRY_FEE]);
        await client.query(
          `INSERT INTO ab_wallet_ledger (username_key, amount, reason, reference_id)
           VALUES ($1, $2, 'match_entry', $3)`,
          [row.username_key, -MATCH_ENTRY_FEE, matchId]
        );
      }
      await saveRoom(room, client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    return;
  }

  const users = readJson(usersFile, {});
  for (const username of uniqueNames) {
    const user = users[userKey(username)];
    if (!user) throw new Error('Не удалось проверить все четыре игровых аккаунта.');
    if (!Number.isSafeInteger(Number(user.balance))) user.balance = STARTING_BALANCE;
    if (Number(user.balance) < MATCH_ENTRY_FEE) {
      const error = new Error('У каждого игрока должно быть не менее 100 фишек для начала матча.');
      error.code = 'INSUFFICIENT_BALANCE';
      throw error;
    }
  }
  for (const username of uniqueNames) users[userKey(username)].balance -= MATCH_ENTRY_FEE;
  writeJsonAtomic(usersFile, users);
  await saveRoom(room);
}

async function settleMatch({ matchId, payouts, outcome, room }) {
  room.settled = true;
  if (pool) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query(
        `INSERT INTO ab_match_settlements (match_id, outcome)
         VALUES ($1, $2) ON CONFLICT (match_id) DO NOTHING RETURNING match_id`,
        [matchId, outcome]
      );
      if (inserted.rowCount) {
        for (const payout of payouts) {
          const key = userKey(payout.username);
          const found = await client.query('SELECT username_key FROM ab_users WHERE username_key = $1 FOR UPDATE', [key]);
          if (!found.rowCount) throw new Error('Не удалось начислить приз: аккаунт игрока не найден.');
          await client.query('UPDATE ab_users SET balance = balance + $2 WHERE username_key = $1', [key, payout.amount]);
          await client.query(
            `INSERT INTO ab_wallet_ledger (username_key, amount, reason, reference_id)
             VALUES ($1, $2, 'match_payout', $3) ON CONFLICT DO NOTHING`,
            [key, payout.amount, matchId]
          );
        }
      }
      // Keep a permanent result even when a settlement from an earlier deployment already exists.
      await client.query(
        `INSERT INTO ab_match_results (match_id, room_code, players, final_scores, round_result, outcome)
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6)
         ON CONFLICT (match_id) DO NOTHING`,
        [
          matchId,
          room.code,
          JSON.stringify(room.players.map(player => ({ username: player.username, seat: player.seat }))),
          JSON.stringify(room.game && room.game.scores || [0, 0]),
          JSON.stringify(room.game && room.game.result || {}),
          outcome
        ]
      );
      await saveRoom(room, client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
    return;
  }

  const users = readJson(usersFile, {});
  if (!room.settlementApplied) {
    for (const payout of payouts) {
      const user = users[userKey(payout.username)];
      if (!user) throw new Error('Не удалось начислить приз: аккаунт игрока не найден.');
      user.balance = Number(user.balance || 0) + payout.amount;
    }
    room.settlementApplied = true;
    writeJsonAtomic(usersFile, users);
    const results = readJson(resultsFile, []);
    if (!results.some(result => result.matchId === matchId)) {
      results.push({
        matchId,
        roomCode: room.code,
        players: room.players.map(player => ({ username: player.username, seat: player.seat })),
        finalScores: room.game && room.game.scores || [0, 0],
        roundResult: room.game && room.game.result || {},
        outcome,
        settledAt: new Date().toISOString()
      });
      writeJsonAtomic(resultsFile, results);
    }
  }
  await saveRoom(room);
}

module.exports = {
  STARTING_BALANCE,
  MATCH_ENTRY_FEE,
  WINNER_PAYOUT,
  init,
  isDurable,
  backend,
  close,
  createUser,
  findUser,
  getBalance,
  listRecentResults,
  loadRooms,
  saveRoom,
  deleteRoom,
  getAdminConfig,
  setAdminConfig,
  startMatch,
  settleMatch
};
