'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Pool } = require('pg');
const Storage = require('../storage');

test('PostgreSQL migrates legacy accounts and persists rooms and idempotent match payouts', {
  skip: !process.env.DATABASE_URL
}, async () => {
  const baseUrl = process.env.DATABASE_URL;
  const ssl = process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false };
  const adminPool = new Pool({ connectionString: baseUrl, ssl });
  const schema = 'ab_test_' + process.pid + '_' + Date.now();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-pg-'));
  const usersFile = path.join(directory, 'users.json');
  const roomsFile = path.join(directory, 'rooms.json');
  const adminConfigFile = path.join(directory, 'admin-config.json');

  const legacy = {
    legacy_player: {
      username: 'legacy_player',
      passwordHash: 'bcrypt-hash-preserved',
      balance: 525,
      createdAt: new Date().toISOString()
    }
  };
  fs.writeFileSync(usersFile, JSON.stringify(legacy));
  fs.writeFileSync(adminConfigFile, JSON.stringify({ targetScore: 151 }));

  try {
    await adminPool.query('CREATE SCHEMA "' + schema + '"');
    const scopedUrl = new URL(baseUrl);
    scopedUrl.searchParams.set('options', '-c search_path=' + schema);
    process.env.DATABASE_URL = scopedUrl.toString();

    await Storage.init({ usersFile, roomsFile, adminConfigFile });
    assert.equal(Storage.backend(), 'postgres');
    assert.equal(Storage.isDurable(), true);

    const migrated = await Storage.findUser('legacy_player');
    assert.equal(migrated.passwordHash, 'bcrypt-hash-preserved');
    assert.equal(migrated.balance, 525);

    const players = ['pg_player_a', 'pg_player_b', 'pg_player_c', 'pg_player_d'];
    for (const username of players) {
      const user = await Storage.createUser(username, 'test-password-hash');
      assert.equal(user.balance, 1000);
    }

    const room = {
      code: 'PGROOM',
      host: players[0],
      dealer: -1,
      scores: [0, 0],
      matchId: 'pg-match-1',
      matchCharged: false,
      settled: false,
      game: { phase: 'bazaar', revision: 1 },
      players: players.map((username, seat) => ({ username, seat, connected: true }))
    };
    await Storage.startMatch({ matchId: 'pg-match-1', usernames: players, room });
    await Storage.startMatch({ matchId: 'pg-match-1', usernames: players, room });
    for (const username of players) assert.equal(await Storage.getBalance(username), 900);

    const payouts = players.slice(0, 2).map(username => ({ username, amount: 150 }));
    await Storage.settleMatch({ matchId: 'pg-match-1', payouts, outcome: 'team-0', room });
    assert.equal(await Storage.getBalance(players[0]), 1050);
    assert.equal(await Storage.getBalance(players[1]), 1050);
    assert.equal(await Storage.getBalance(players[2]), 900);
    assert.equal(await Storage.getBalance(players[3]), 900);

    await Storage.close();
    await Storage.init({ usersFile, roomsFile, adminConfigFile });
    const restored = await Storage.loadRooms();
    assert.equal(restored.length, 1);
    assert.equal(restored[0].code, 'PGROOM');
    assert.equal(restored[0].game.phase, 'bazaar');
    assert.equal(restored[0].settled, true);

    await Storage.startMatch({ matchId: 'pg-match-1', usernames: players, room: restored[0] });
    await Storage.settleMatch({ matchId: 'pg-match-1', payouts, outcome: 'team-0', room: restored[0] });
    assert.equal(await Storage.getBalance(players[0]), 1050);
    assert.equal(await Storage.getBalance(players[1]), 1050);
    assert.deepEqual(await Storage.getAdminConfig({ targetScore: 101, soundEnabled: true }), {
      targetScore: 151,
      soundEnabled: true
    });

    const ledger = await adminPool.query(
      'SELECT reason, COUNT(*)::int AS count FROM "' + schema + '".ab_wallet_ledger GROUP BY reason ORDER BY reason'
    );
    const counts = Object.fromEntries(ledger.rows.map(row => [row.reason, row.count]));
    assert.equal(counts.signup_grant, 4);
    assert.equal(counts.match_entry, 4);
    assert.equal(counts.match_payout, 2);
  } finally {
    await Storage.close();
    process.env.DATABASE_URL = baseUrl;
    await adminPool.query('DROP SCHEMA IF EXISTS "' + schema + '" CASCADE');
    await adminPool.end();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
