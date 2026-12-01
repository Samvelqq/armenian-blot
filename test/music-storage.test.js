'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { S3Client, CreateBucketCommand, DeleteObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const MusicStorage = require('../music-storage');

function collect(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(Buffer.from(chunk)));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

test('local music storage uploads, lists, streams and deletes files safely', async () => {
  const oldDurable = process.env.AB_MUSIC_STORAGE_DURABLE;
  process.env.AB_MUSIC_STORAGE_DURABLE = 'false';
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-music-'));

  try {
    await MusicStorage.init({ musicDir: directory, forceLocal: true });
    assert.equal(MusicStorage.backend(), 'local');
    assert.equal(MusicStorage.isDurable(), false);

    const audio = Buffer.from('ID3 test audio bytes');
    const track = await MusicStorage.upload({
      originalname: 'intro song.mp3',
      mimetype: 'audio/mpeg',
      buffer: audio
    });
    assert.match(track.name, /^[a-f0-9-]+-intro-song\.mp3$/);
    assert.equal(track.size, audio.length);
    assert.equal(await MusicStorage.exists(track.name), true);

    const listed = await MusicStorage.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].name, track.name);

    const opened = await MusicStorage.open(track.name);
    assert.equal(opened.contentType, 'audio/mpeg');
    assert.deepEqual(await collect(opened.body), audio);

    const ranged = await MusicStorage.open(track.name, 'bytes=0-2');
    assert.equal(ranged.statusCode, 206);
    assert.equal(ranged.contentRange, 'bytes 0-2/' + audio.length);
    assert.deepEqual(await collect(ranged.body), audio.subarray(0, 3));
    const invalidRange = await MusicStorage.open(track.name, 'bytes=999-');
    assert.equal(invalidRange.invalidRange, true);
    assert.equal(invalidRange.totalSize, audio.length);

    assert.equal(await MusicStorage.open('../package.json'), null);
    assert.equal(await MusicStorage.remove('../package.json'), false);
    assert.equal(await MusicStorage.remove(track.name), true);
    assert.equal(await MusicStorage.exists(track.name), false);
    assert.equal((await MusicStorage.list()).length, 0);
  } finally {
    await MusicStorage.close();
    fs.rmSync(directory, { recursive: true, force: true });
    if (oldDurable === undefined) delete process.env.AB_MUSIC_STORAGE_DURABLE;
    else process.env.AB_MUSIC_STORAGE_DURABLE = oldDurable;
  }
});

test('S3-compatible music storage persists uploads and migrates local tracks without deleting originals', {
  skip: !process.env.S3_BUCKET || !process.env.S3_ENDPOINT
}, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'armenian-blot-s3-'));
  const bucket = process.env.S3_BUCKET;
  const client = new S3Client({
    region: process.env.S3_REGION,
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: true,
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY
    }
  });

  const originalName = 'legacy-track.mp3';
  const legacyBytes = Buffer.from('ID3 legacy audio');
  fs.writeFileSync(path.join(directory, originalName), legacyBytes);

  try {
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
    } catch (error) {
      if (!['BucketAlreadyOwnedByYou', 'BucketAlreadyExists'].includes(error.name)) throw error;
    }

    await MusicStorage.init({ musicDir: directory });
    assert.equal(MusicStorage.backend(), 's3');
    assert.equal(MusicStorage.isDurable(), true);

    // Existing local uploads are copied under the exact same name for saved admin settings.
    assert.equal(fs.existsSync(path.join(directory, originalName)), true);
    const migrated = await MusicStorage.open(originalName);
    assert.ok(migrated);
    assert.deepEqual(await collect(migrated.body), legacyBytes);

    const audio = Buffer.from('ID3 S3 uploaded audio');
    const uploaded = await MusicStorage.upload({
      originalname: 'online theme.mp3',
      mimetype: 'audio/mpeg',
      buffer: audio
    });
    assert.equal(await MusicStorage.exists(uploaded.name), true);
    assert.deepEqual(await collect((await MusicStorage.open(uploaded.name)).body), audio);
    const ranged = await MusicStorage.open(uploaded.name, 'bytes=0-2');
    assert.equal(ranged.statusCode, 206);
    assert.equal(ranged.contentRange, 'bytes 0-2/' + audio.length);
    assert.deepEqual(await collect(ranged.body), audio.subarray(0, 3));

    const tracks = await MusicStorage.list();
    assert.equal(tracks.length, 2);
    assert.equal(await MusicStorage.remove(uploaded.name), true);
    assert.equal(await MusicStorage.exists(uploaded.name), false);
    assert.equal(await MusicStorage.remove(originalName), true);
    assert.equal((await MusicStorage.list()).length, 0);
  } finally {
    await MusicStorage.close();
    const objects = await client.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: 'music/' }));
    for (const object of objects.Contents || []) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: object.Key }));
    }
    await client.destroy();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
