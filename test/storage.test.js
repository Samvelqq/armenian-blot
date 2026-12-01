'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Storage = require('../storage');

test('local storage keeps test accounts, room snapshots and wallet operations consistent', async () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const previousNodeEnv = process.env.NODE_ENV;
  delete process.env.DATABASE_URL;
  process.env.NODE_ENV = 'test';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-storage-'));
  const usersFile = path.join(directory, 'users.json');
  const roomsFile = path.join(directory, 'rooms.json');
  const adminConfigFile = path.join(directory, 'admin-config.json');

  try {
    await Storage.init({ usersFile, roomsFile, adminConfigFile });
    assert.equal(Storage.backend(), 'local-json');
    assert.equal(Storage.isDurable(), false);

    const players = ['storage_a', 'storage_b', 'storage_c', 'storage_d'];
    for (const username of players) {
      const user = await Storage.createUser(username, 'test-password-hash');
      assert.equal(user.balance, 1000);
    }

    const room = {
      code: 'STORE1',
      host: players[0],
      scores: [0, 0],
      game: { phase: 'bazaar', revision: 1 },
      players: players.map((username, seat) => ({ username, seat, connected: false }))
    };
    await Storage.saveRoom(room);
    const savedRooms = await Storage.loadRooms();
    assert.equal(savedRooms.length, 1);
    assert.equal(savedRooms[0].code, 'STORE1');

    await Storage.startMatch({ matchId: 'match-storage-1', usernames: players, room });
    await Storage.startMatch({ matchId: 'match-storage-1', usernames: players, room });
    for (const username of players) assert.equal(await Storage.getBalance(username), 900);

    const payouts = players.slice(0, 2).map(username => ({ username, amount: 150 }));
    await Storage.settleMatch({ matchId: 'match-storage-1', payouts, outcome: 'team-0', room });
    await Storage.settleMatch({ matchId: 'match-storage-1', payouts, outcome: 'team-0', room });

    assert.equal(await Storage.getBalance(players[0]), 1050);
    assert.equal(await Storage.getBalance(players[1]), 1050);
    assert.equal(await Storage.getBalance(players[2]), 900);
    assert.equal(await Storage.getBalance(players[3]), 900);
    assert.equal((await Storage.loadRooms())[0].settled, true);

    const history = await Storage.listRecentResults(players[0], 10);
    assert.equal(history.length, 1);
    assert.equal(history[0].matchId, 'match-storage-1');
    assert.equal(history[0].outcome, 'team-0');
    await Storage.deleteRoom('STORE1');
    assert.equal((await Storage.loadRooms()).length, 0);
    assert.equal((await Storage.listRecentResults(players[0], 10)).length, 1, 'Finished results must survive room cleanup.');

    const config = { targetScore: 151, tableColor: '#102030' };
    await Storage.setAdminConfig(config);
    assert.deepEqual(await Storage.getAdminConfig({ targetScore: 101, soundEnabled: true }), {
      targetScore: 151,
      soundEnabled: true,
      tableColor: '#102030'
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabaseUrl;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
  }
});
