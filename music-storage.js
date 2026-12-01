'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  S3Client,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand
} = require('@aws-sdk/client-s3');

const PREFIX = 'music/';
const ALLOWED_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.webm', '.m4a', '.aac', '.flac']);
const MIME_BY_EXTENSION = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.webm': 'audio/webm',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac'
};

let mode = 'local';
let musicDir = null;
let s3 = null;
let bucket = null;
let diskDurable = false;

function safeName(name) {
  if (typeof name !== 'string' || name.length < 1 || name.length > 180) return false;
  return name === path.basename(name) && /^[a-zA-Z0-9._-]+$/.test(name) && !name.startsWith('.');
}

function safeOriginalName(originalName) {
  const ext = path.extname(String(originalName || '')).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) throw new Error('Неподдерживаемый формат музыкального файла.');
  const base = path.basename(String(originalName || 'track'), ext)
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'track';
  return crypto.randomUUID() + '-' + base + ext;
}

async function init(options = {}) {
  musicDir = options.musicDir || path.join(process.cwd(), 'uploads', 'music');
  diskDurable = process.env.AB_MUSIC_STORAGE_DURABLE === 'true';
  fs.mkdirSync(musicDir, { recursive: true });

  const hasAnyS3Setting = Boolean(
    process.env.S3_BUCKET ||
    process.env.S3_ACCESS_KEY_ID ||
    process.env.S3_SECRET_ACCESS_KEY ||
    process.env.S3_ENDPOINT
  );
  if (options.forceLocal || !hasAnyS3Setting) {
    mode = 'local';
    s3 = null;
    bucket = null;
    return;
  }

  const required = ['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
  const missing = required.filter(key => !process.env[key]);
  if (missing.length) {
    throw new Error('S3 music storage is partially configured. Missing: ' + missing.join(', '));
  }

  bucket = process.env.S3_BUCKET;
  const endpoint = process.env.S3_ENDPOINT || undefined;
  if (endpoint) {
    let endpointUrl;
    try { endpointUrl = new URL(endpoint); }
    catch (_error) { throw new Error('S3_ENDPOINT must be a valid HTTPS URL (HTTP is allowed only for localhost tests).'); }
    const localHosts = new Set(['localhost', '127.0.0.1', '::1']);
    if (endpointUrl.protocol !== 'https:' && !(endpointUrl.protocol === 'http:' && localHosts.has(endpointUrl.hostname))) {
      throw new Error('S3_ENDPOINT must use HTTPS outside localhost.');
    }
  }
  s3 = new S3Client({
    region: process.env.S3_REGION,
    endpoint,
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE
      ? process.env.S3_FORCE_PATH_STYLE === 'true'
      : Boolean(endpoint),
    credentials: {
      accessKeyId: process.env.S3_ACCESS_KEY_ID,
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY
    },
    maxAttempts: 3
  });

  // Verify the bucket and credentials during startup, not only on the first admin upload.
  await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  mode = 's3';

  // Copy previously uploaded local tracks without deleting the originals or changing their names.
  for (const entry of fs.readdirSync(musicDir, { withFileTypes: true })) {
    if (!entry.isFile() || !safeName(entry.name)) continue;
    const extension = path.extname(entry.name).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(extension)) continue;
    const source = path.join(musicDir, entry.name);
    const stat = fs.statSync(source);
    if (stat.size > 25 * 1024 * 1024) {
      console.warn('Skipping legacy music file larger than 25 MB:', entry.name);
      continue;
    }
    try {
      await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: PREFIX + entry.name }));
      continue;
    } catch (error) {
      if (error.name !== 'NotFound' && error.name !== 'NoSuchKey' && error.$metadata?.httpStatusCode !== 404) throw error;
    }
    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: PREFIX + entry.name,
      Body: fs.readFileSync(source),
      ContentLength: stat.size,
      ContentType: MIME_BY_EXTENSION[extension],
      CacheControl: 'public, max-age=3600'
    }));
  }
}

function backend() {
  return mode;
}

function isDurable() {
  return mode === 's3' || (mode === 'local' && diskDurable);
}

async function list() {
  if (mode === 's3') {
    const tracks = [];
    let continuationToken;
    do {
      const result = await s3.send(new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: PREFIX,
        ContinuationToken: continuationToken
      }));
      for (const object of result.Contents || []) {
        const name = String(object.Key || '').slice(PREFIX.length);
        if (!safeName(name)) continue;
        tracks.push({
          name,
          url: '/uploads/music/' + encodeURIComponent(name),
          size: Number(object.Size || 0)
        });
      }
      continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
    } while (continuationToken);
    return tracks.sort((a, b) => a.name.localeCompare(b.name));
  }

  return fs.readdirSync(musicDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && safeName(entry.name))
    .map(entry => ({
      name: entry.name,
      url: '/uploads/music/' + encodeURIComponent(entry.name),
      size: fs.statSync(path.join(musicDir, entry.name)).size
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function exists(name) {
  if (!safeName(name)) return false;
  if (mode === 's3') {
    try {
      await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: PREFIX + name }));
      return true;
    } catch (error) {
      if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) return false;
      throw error;
    }
  }
  const target = path.join(musicDir, name);
  return fs.existsSync(target) && fs.statSync(target).isFile();
}

async function upload(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    throw new Error('Музыкальный файл пуст или не получен.');
  }
  if (file.buffer.length > 25 * 1024 * 1024) {
    throw new Error('Максимальный размер музыкального файла — 25 МБ.');
  }
  const name = safeOriginalName(file.originalname);
  const extension = path.extname(name);
  const contentType = MIME_BY_EXTENSION[extension];
  const declaredType = String(file.mimetype || '').toLowerCase();
  if (declaredType && ![
    contentType,
    'audio/mp3',
    'audio/x-wav',
    'audio/aac'
  ].includes(declaredType)) {
    throw new Error('Тип файла не соответствует расширению.');
  }

  if (mode === 's3') {
    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: PREFIX + name,
      Body: file.buffer,
      ContentLength: file.buffer.length,
      ContentType: contentType,
      CacheControl: 'public, max-age=3600'
    }));
  } else {
    fs.writeFileSync(path.join(musicDir, name), file.buffer, { flag: 'wx', mode: 0o640 });
  }

  return {
    name,
    url: '/uploads/music/' + encodeURIComponent(name),
    size: file.buffer.length
  };
}

function parseByteRange(header, totalSize) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match || totalSize <= 0) return { invalid: true, totalSize };
  let start;
  let end;
  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { invalid: true, totalSize };
    start = Math.max(0, totalSize - suffixLength);
    end = totalSize - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : totalSize - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= totalSize) {
      return { invalid: true, totalSize };
    }
    end = Math.min(end, totalSize - 1);
  }
  return {
    start,
    end,
    length: end - start + 1,
    contentRange: 'bytes ' + start + '-' + end + '/' + totalSize
  };
}

async function open(name, rangeHeader = '') {
  if (!safeName(name)) return null;
  if (mode === 's3') {
    try {
      const result = await s3.send(new GetObjectCommand({
        Bucket: bucket,
        Key: PREFIX + name,
        Range: rangeHeader || undefined
      }));
      return {
        body: result.Body,
        contentType: result.ContentType || MIME_BY_EXTENSION[path.extname(name).toLowerCase()] || 'application/octet-stream',
        size: Number(result.ContentLength || 0),
        statusCode: result.ContentRange ? 206 : 200,
        contentRange: result.ContentRange || null
      };
    } catch (error) {
      if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) return null;
      if (error.$metadata?.httpStatusCode === 416) {
        const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: PREFIX + name }));
        return { invalidRange: true, totalSize: Number(head.ContentLength || 0) };
      }
      throw error;
    }
  }

  const target = path.join(musicDir, name);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
  const totalSize = fs.statSync(target).size;
  const range = parseByteRange(rangeHeader, totalSize);
  if (range && range.invalid) return { invalidRange: true, totalSize };
  return {
    body: fs.createReadStream(target, range ? { start: range.start, end: range.end } : undefined),
    contentType: MIME_BY_EXTENSION[path.extname(name).toLowerCase()] || 'application/octet-stream',
    size: range ? range.length : totalSize,
    statusCode: range ? 206 : 200,
    contentRange: range ? range.contentRange : null
  };
}

async function remove(name) {
  if (!safeName(name)) return false;
  if (mode === 's3') {
    const found = await exists(name);
    if (!found) return false;
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: PREFIX + name }));
    return true;
  }
  const target = path.join(musicDir, name);
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return false;
  fs.unlinkSync(target);
  return true;
}

async function close() {
  if (s3) {
    const activeClient = s3;
    s3 = null;
    await activeClient.destroy();
  }
  mode = 'local';
  bucket = null;
}

module.exports = {
  init,
  backend,
  isDurable,
  list,
  exists,
  upload,
  open,
  remove,
  close,
  safeName
};
