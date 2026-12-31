// Serves the built site, the team file API and the admin API. Runs directly on Windows (not in Docker)
// so drives can be plugged in and out at any time; the Cloudflare tunnel container reaches it as web:3080.
// Everything is configured from the admin panel and stored in data/config.json:
//   drives  - which external drives are connected (by volume id; the current letter comes from status.json)
//   spaces  - shared folders on those drives, with per-member rights: none < view < upload < edit
//   members - each member's personal space (drive + size limit)
//   admins  - usernames that can open the admin panel (always "edit" everywhere)
// drive-watch.ps1 writes data/status.json (drives + letters, PC, Docker, Tailscale) every minute.
import http from 'node:http';
import os from 'node:os';
import { fork, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync, statSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, normalize, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { deflateRawSync, gunzipSync, gzipSync } from 'node:zlib';
import { verifyToken } from '@clerk/backend';
import sharp from 'sharp';
import webpush from 'web-push';
import { initializeCanvas, readPsd } from 'ag-psd';
import ffmpegPath from 'ffmpeg-static';
import { cleanHtml, decodeXml, escAttr } from './feed-html.mjs';

// ag-psd needs a pixel-buffer factory on the server (there's no canvas); we only read raw composite pixels.
initializeCanvas(
  () => {
    throw new Error('no canvas on the server');
  },
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
);

const PORT = Number(process.env.PORT || 3080);
// DIST_DIR: auto-deploy tests the fresh build (dist-next) before it goes live
const DIST = resolve(process.env.DIST_DIR || new URL('../dist/', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const HOST = process.env.HOST || '127.0.0.1';
const DATA = process.env.DATA_DIR || resolve(DIST, '../data');
const LOCAL_CACHE = process.env.THUMB_CACHE || resolve(DIST, '../cache/thumbs'); // on the SSD; used when the cache drive is unplugged
const TUNNEL_READY = process.env.TUNNEL_READY || 'http://127.0.0.1:2000/ready';
const SITE_ORIGINS = (process.env.SITE_ORIGINS || '').split(',').filter(Boolean);
const CLERK = process.env.CLERK_API_URL || 'https://api.clerk.com/v1'; // overridable so tests can use a fake Clerk
const RANK = { none: 0, view: 1, upload: 2, edit: 3 };
const FAT32_MAX = 4 * 1024 ** 3 - 1;
const started = Date.now();

const MIME = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.lrc': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/mp4', // QuickTime is MP4's parent format; Firefox refuses to play video/quicktime
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.eot': 'application/vnd.ms-fontobject',
  '.webmanifest': 'application/manifest+json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.psd': 'image/vnd.adobe.photoshop',
  '.ai': 'application/pdf',
  '.logicx': 'application/x-apple-logicx',
};
// Camera RAW files: previewed from the JPEG inside them (rawPreview)
const RAW_PHOTO = new Set('.cr2 .cr3 .nef .nrw .arw .srf .sr2 .dng .raf .orf .rw2 .pef .srw .3fr .erf .kdc .iiq'.split(' '));
const RAW_MAX = 300 * 1024 ** 2;
const THUMBABLE = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.tif', '.tiff', '.psd', '.ai', ...RAW_PHOTO]);
const PSD_MAX = 400 * 1024 ** 2; // flattening reads the whole file into memory
// User files that are safe to show in the browser. Anything else (HTML, SVG, scripts, unknown) is served as a
// sandboxed download, so an uploaded page can never run as the viewer on sanktuary.studio.
const SAFE_INLINE = /^(image\/(png|jpeg|gif|webp|avif|tiff|x-icon)|audio\/|video\/|application\/pdf|text\/plain)/;
const HIDDEN = /^(\.|desktop\.ini$|thumbs\.db$|\$recycle\.bin$|system volume information$|found\.\d+$)/i;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new HttpError(status, message);
};
/** db[id] for an id from a request, only if db really holds it: "__proto__" or "constructor" must never reach the prototype. */
const own = (db, id) => (db && typeof id === 'string' && Object.hasOwn(db, id) ? db[id] : undefined);

// ── Config & status files ──────────────────────────────────────────────
// Only a missing file means "start empty": any other read error (a lock from antivirus or OneDrive) must not
// load an empty store that the next save would write over the real data
const readJson = async (file, fallback) =>
  JSON.parse(
    (await readFile(join(DATA, file), 'utf8').catch((e) => (e.code === 'ENOENT' ? 'null' : Promise.reject(e)))).replace(/^﻿/, ''), // PowerShell may write a BOM
  ) ?? fallback;
const loadConfig = () => readJson('config.json', { admins: [], drives: {}, spaces: [], members: {}, backup: { drive: null, hour: 3 } });
async function saveJson(file, value) {
  await writeFile(join(DATA, file + '.tmp'), JSON.stringify(value, null, 2));
  await rename(join(DATA, file + '.tmp'), join(DATA, file));
}

// ── Auth ───────────────────────────────────────────────────────────────
const clerk = (path, init = {}) =>
  fetch(CLERK + path, {
    ...init,
    headers: { Authorization: `Bearer ${process.env.CLERK_SECRET_KEY}`, 'Content-Type': 'application/json', ...init.headers },
  });

const usernames = new Map(); // clerk user id -> { username, at }
async function usernameOf(userId) {
  const hit = usernames.get(userId);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.username;
  const res = await clerk(`/users/${userId}`);
  if (res.status === 404) fail(401, 'Account no longer exists');
  const username = res.ok ? (await res.json()).username || userId : userId;
  usernames.set(userId, { username, at: Date.now() });
  return username;
}

// Candidates in order: Authorization header, ?t= (short-lived, for links), then Clerk's __session cookie,
// which Clerk keeps fresh on our domain so long <audio>/<video> streams keep working after ?t= expires.
function sessionTokens(req, url) {
  const cookies = (req.headers.cookie || '').split(/;\s*/).filter((c) => /^__session(_\w+)?=/.test(c));
  return [
    req.headers.authorization?.replace(/^Bearer /, ''),
    url.searchParams.get('t'),
    ...cookies.map((c) => c.slice(c.indexOf('=') + 1)),
  ].filter(Boolean);
}

// CLERK_JWT_KEY (Clerk dashboard > API keys > JWT public key) lets tokens be checked without a call to Clerk;
// without it, Clerk's published keys are fetched as before.
const clerkVerifyOptions = () => ({
  secretKey: process.env.CLERK_SECRET_KEY,
  jwtKey: process.env.CLERK_JWT_KEY || undefined,
  authorizedParties: SITE_ORIGINS.length ? SITE_ORIGINS : undefined,
});

async function currentUser(req, url, cfg) {
  const asUser = async (sub) => {
    const username = await usernameOf(sub);
    count('member', username);
    return { id: sub, username, admin: cfg.admins.includes(username) };
  };
  for (const token of sessionTokens(req, url)) {
    try {
      const { sub } = await verifyToken(token, clerkVerifyOptions());
      return await asUser(sub);
    } catch (err) {
      if (err instanceof HttpError) throw err;
    }
  }
  const sub = cookieUserId(req);
  if (sub) return asUser(sub);
  fail(401, 'Sign in required');
}

// Our own signed cookie, set by /api/me after a Clerk-verified request. It keeps <img>/<audio>/<video> tags
// and the live feed (EventSource can't send headers) authorised without putting tokens in URLs.
const COOKIE = 'sk_session';
const COOKIE_HOURS = 8;
const sign = (payload) => createHmac('sha256', process.env.CLERK_SECRET_KEY).update(payload).digest('base64url');

// dev: a device signed in with a pairing code (see /lite/pair); unpairing it ends its cookie straight away
function sessionCookie(req, user, dev) {
  const payload = Buffer.from(JSON.stringify({ sub: user.id, exp: Date.now() + COOKIE_HOURS * 3.6e6, dev })).toString('base64url');
  const secure = /https/.test(req.headers['cf-visitor'] || '') ? '; Secure' : '';
  return `${COOKIE}=${payload}.${sign(payload)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_HOURS * 3600}${secure}`;
}

function sessionPayload(req) {
  const raw =
    (req.headers.cookie || '')
      .split(/;\s*/)
      .find((c) => c.startsWith(COOKIE + '='))
      ?.slice(COOKIE.length + 1) || '';
  const [payload, sig] = raw.split('.');
  if (!payload || !sig) return null;
  const expected = Buffer.from(sign(payload));
  if (expected.length !== Buffer.byteLength(sig) || !timingSafeEqual(expected, Buffer.from(sig))) return null;
  const p = JSON.parse(Buffer.from(payload, 'base64url').toString());
  return p.exp > Date.now() && (!p.dev || own(pairedDevices, p.dev)?.sub === p.sub) ? p : null;
}
const cookieUserId = (req) => sessionPayload(req)?.sub || null;

async function logout(req, res) {
  res.setHeader('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  return json(res, { ok: true });
}

// ── Spaces ─────────────────────────────────────────────────────────────
/** Root of an enabled, plugged-in drive ("G:\"), or null. Letters can change; the volume id can't. */
function driveDir(cfg, status, driveId) {
  const letter = cfg.drives[driveId]?.enabled && status.drives.find((d) => d.id === driveId)?.letter;
  return letter && existsSync(letter + sep) ? letter + sep : null;
}

/** A space's folders: [{ drive, path, label? }]. Older spaces have a single drive + path. */
const foldersOf = (s) => (Array.isArray(s.folders) && s.folders.length ? s.folders : [{ drive: s.drive, path: s.path || '' }]);

/** What a member may do in a space: their own setting if they have one, else the best of Everyone and their groups. */
function rightsIn(user, cfg, s) {
  if (user.admin) return 'edit';
  if (s.access?.[user.username]) return s.access[user.username];
  let best = s.everyone || 'none';
  for (const [g, r] of Object.entries(s.groups || {}))
    if (cfg.groups?.[g]?.members?.includes(user.username) && RANK[r] > RANK[best]) best = r;
  return best;
}

/** How each folder of a combined space is named inside it: its label, else its folder name (made unique). */
function folderLabels(folders, cfg) {
  const seen = new Set();
  return folders.map((f) => {
    const base = String(f.label || f.path?.split(/[\\/]/).filter(Boolean).pop() || cfg.drives[f.drive]?.name || 'Drive').slice(0, 60);
    let label = base;
    for (let n = 2; seen.has(label.toLowerCase()); n++) label = `${base} (${n})`;
    seen.add(label.toLowerCase());
    return label;
  });
}

/** Every space this user can see, including their personal space ("me"). A space with several folders
 * ("combined") shows each folder as a top-level folder inside it; see partOf(). */
function spacesFor(user, cfg, status) {
  const list = cfg.spaces.map((s) => ({ ...s, rights: rightsIn(user, cfg, s), viewer: user })).filter((s) => RANK[s.rights] > 0);
  const mine = cfg.members[user.username];
  if (mine?.drive) {
    list.unshift({
      id: 'me',
      name: `My Space (${user.username})`,
      drive: mine.drive,
      rights: 'edit',
      quotaGB: mine.quotaGB,
      folders: [{ drive: mine.drive, path: join('Sanktuary Members', user.username) }],
    });
  }
  return list.map((s) => {
    const folders = foldersOf(s);
    const labels = folderLabels(folders, cfg);
    const sources = folders.map((f, i) => {
      const dir = driveDir(cfg, status, f.drive);
      return {
        label: labels[i],
        drive: f.drive,
        sub: f.path || '',
        online: !!dir,
        driveRoot: dir,
        root: dir ? join(dir, f.path || '') : null,
      };
    });
    if (sources.length === 1) {
      const [f] = sources;
      return { ...s, drive: f.drive, sub: f.sub, online: f.online, driveRoot: f.driveRoot, root: f.root, sources: undefined };
    }
    return { ...s, drive: null, sub: null, online: sources.some((f) => f.online), driveRoot: null, root: null, sources };
  });
}

/** One folder of a combined space, as an ordinary single-folder space (same id and rights). */
function partOf(space, label) {
  const src = space.sources.find((f) => f.label === label) || fail(404, 'No such folder');
  if (!src.online) fail(503, `${src.label} is on a drive that isn't connected`);
  return { ...space, drive: src.drive, sub: src.sub, driveRoot: src.driveRoot, root: src.root, online: true, sources: undefined, label };
}

/** Where a file lives on its drive: { drive, dpath } (works for combined spaces too). */
function onDrive(space, file) {
  const src = space.sources?.find((f) => f.root && inside(resolve(f.root), file)) || space;
  return { drive: src.drive, dpath: relative(src.driveRoot, file).split(sep).join('/') };
}

// Folder sizes (personal-space quotas, zip progress) are cached for a minute and dropped on any write, so
// refreshing the desktop doesn't re-walk every file on the drive each time.
const sizeCache = new Map(); // dir -> { size, at }
const forgetSizes = () => (sizeCache.clear(), kindCache.clear()); // also which subfolders are projects (see listedKind)
async function folderSize(dir) {
  const hit = sizeCache.get(dir);
  if (hit && Date.now() - hit.at < 60_000) return hit.size;
  const walk = async (d) => {
    const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
    const sizes = await Promise.all(
      entries.map((e) =>
        e.isDirectory()
          ? walk(join(d, e.name))
          : stat(join(d, e.name)).then(
              (x) => x.size,
              () => 0,
            ),
      ),
    );
    return sizes.reduce((a, b) => a + b, 0);
  };
  const size = await walk(dir);
  sizeCache.set(dir, { size, at: Date.now() });
  return size;
}

async function spaceInfo(s) {
  const info = { id: s.id, name: s.name, rights: s.rights, online: s.online, driveName: null, free: null, total: null };
  if (!s.online) return info;
  const fs = s.driveRoot && (await statfs(s.driveRoot).catch(() => null)); // combined spaces have no one drive
  if (fs) Object.assign(info, { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize });
  if (s.id === 'me') {
    await mkdir(s.root, { recursive: true });
    Object.assign(info, { used: await folderSize(s.root), quota: (s.quotaGB || 0) * 1024 ** 3 });
  }
  return info;
}

// ── File API ───────────────────────────────────────────────────────────
const loadStatus = () => readJson('status.json', { drives: [] });

async function files(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const status = await loadStatus();
  const [, , , spaceId, ...rest] = url.pathname.split('/'); // /api/files/<space>/<path...>
  const whole = spacesFor(user, cfg, status).find((s) => s.id === spaceId) || fail(404, 'No such space');
  if (!whole.online) fail(503, 'Drive offline');
  if (whole.id === 'me') await mkdir(whole.root, { recursive: true });
  const q = url.searchParams;

  let parts = rest.map(decodeURIComponent);
  if (parts.some((p) => /[:\x00-\x1f]/.test(p))) fail(400, 'Bad path');
  // A combined space: its top level lists its folders; below that, everything happens in one folder on one drive
  let space = whole;
  let label = null;
  if (whole.sources) {
    parts = parts.filter(Boolean);
    if (!parts.length) {
      if (req.method === 'GET' && q.has('list')) {
        const now = new Date().toISOString();
        return json(res, {
          rights: whole.rights,
          combined: true,
          entries: whole.sources.map((f) => ({ name: f.label, isDir: true, size: 0, modified: now, offline: !f.online })),
        });
      }
      if (req.method === 'GET' && q.has('find')) {
        // Search every connected folder of the space, as one newest-first list
        await loadTracks();
        const found = await Promise.all(
          whole.sources
            .filter((f) => f.online)
            .map(async (f) => {
              const got = await findIn(f.root, ...findArgs(q), [f.label]);
              const part = partOf(whole, f.label);
              return { ...got, entries: got.entries.filter((e) => !sealedFor(user, part, join(f.root, ...e.dir.slice(1), e.name))) };
            }),
        );
        const entries = found.flatMap((f) => f.entries).sort((a, b) => b.modified.localeCompare(a.modified));
        return json(res, { entries: entries.slice(0, 300), more: entries.length > 300 || found.some((f) => f.more) });
      }
      fail(400, 'Open one of the folders in this space first');
    }
    label = parts[0];
    if (!whole.sources.some((f) => f.label === label))
      fail(req.method === 'GET' ? 404 : 400, req.method === 'GET' ? 'No such folder' : 'Put files inside one of the folders in this space');
    space = partOf(whole, label);
    parts = parts.slice(1);
  }
  const root = resolve(space.root);
  const target = resolve(root, ...parts);
  if (!inside(root, target)) fail(400, 'Bad path');
  await loadTracks();
  // Zipping, moving, renaming or deleting a folder takes everything in it along; listing and searching just leave private folders out
  assertUnsealed(user, space, target, !(req.method === 'GET' && (q.has('list') || q.has('find'))) && req.method !== 'PUT');
  const open = (list, at = (e) => join(target, ...(e.dir || []), e.name)) => list.filter((e) => !sealedFor(user, space, at(e)));
  const rel = relative(root, target);
  const need = (level) => RANK[space.rights] >= RANK[level] || fail(403, `You need ${level} rights here`);
  /** A path as the member sees it in the space (with the folder's name first in a combined space). */
  const shown = (p) => [label, p.split(sep).join('/')].filter(Boolean).join('/');

  // Downloads of projects say why: view only / playground copy / check-out
  const purpose = { view: ' (view only)', playground: ' (playground copy)', checkout: ' (checked out)' }[q.get('purpose')] || '';
  const transfer = (action, bytes, path = rel) => logTransfer(req, user, action + purpose, space, shown(path), bytes);
  if (req.method !== 'GET') forgetSizes(); // any change to files: cached folder sizes and project kinds are stale
  if (req.method === 'GET') {
    need('view');
    if (q.has('list')) {
      const all = await loadProjects();
      const entries = open(await listDir(target));
      // Subfolders are checked for a project file 12 at a time (was one after another; all at once would queue
      // thousands of disk reads ahead of everyone else's downloads on a huge folder)
      let next = 0;
      const check = async () => {
        while (next < entries.length) {
          const e = entries[next++];
          const abs = join(target, e.name);
          const p = all[ownerKey(space, abs)];
          const kind = p?.kind || (await listedKind(abs, e.isDir));
          if (kind) e.project = p ? projectView(p, user.username) : { kind, status: 'Not started', lock: null, turn: null, queue: [] };
        }
      };
      await Promise.all(Array.from({ length: 12 }, check));
      const lock = Object.entries(all).find(([k, p]) => p.lock && (ownerKey(space, target) + '/').startsWith(k + '/'))?.[1];
      return json(res, {
        rights: space.rights,
        entries,
        lockedBy: lock && lock.lock.user !== user.username ? { user: lock.lock.user, project: lock.name } : null,
        ...(space.id === 'me' ? { used: await folderSize(root), quota: (space.quotaGB || 0) * 1024 ** 3 } : {}),
      });
    }
    if (q.has('find')) {
      const found = await findIn(target, ...findArgs(q));
      return json(res, { ...found, entries: open(found.entries) });
    }
    if (q.has('versions')) return json(res, await listDir(join(root, '.sk-versions', rel), true));
    // ?version=<name>: an earlier version of this file, which previews, measures and downloads like the current one
    const file = q.has('version') ? join(root, '.sk-versions', rel, safeName(q.get('version'))) : target;
    if (q.has('thumb')) return thumb(res, file);
    if (q.has('audioinfo')) return json(res, await audioInfo(file));
    if (q.has('preview') && (AUDIO_PREVIEW[extname(file).toLowerCase()] || VIDEO_PREVIEW[extname(file).toLowerCase()]))
      return stream(req, res, new URLSearchParams(), await previewFile(file));
    if (q.has('preview')) return thumb(res, file, [800, 1600].includes(Number(q.get('preview'))) ? Number(q.get('preview')) : 2400);
    if (file !== target) return stream(req, res, q, file, transfer);
    if (q.has('zip')) return zipFolder(res, target, target === root ? space.name : basename(target), transfer);
    if (q.has('bundle')) return setBundle(res, target, transfer);
    return stream(req, res, q, target, transfer);
  }
  const log = (action, extra = {}) =>
    space.id !== 'me' && logActivity(user, action, { space: space.id, spaceName: space.name, ...extra, path: shown(extra.path ?? rel) });
  if (req.method === 'PUT' && q.has('stage')) {
    // Check-in upload: goes to a hidden staging folder beside the project; POST /api/projects?action=checkin swaps it in
    const { abs: proj } = locateIn(whole, q.get('project'));
    if (!inside(root, proj)) fail(400, 'Bad check-in upload');
    if ((await loadProjects())[ownerKey(space, proj)]?.lock?.user !== user.username)
      fail(423, 'Check the project out before checking it in');
    if (!/^[\w-]{8,64}$/.test(q.get('stage')) || !inside(proj, target) || proj === root) fail(400, 'Bad check-in upload');
    const stageDir = join(dirname(proj), `.sk-checkin-${q.get('stage')}`);
    const staged = target === proj ? join(stageDir, basename(proj)) : join(stageDir, relative(proj, target));
    return upload(req, res, q, { status, space, root, target: staged, need, log, user, transfer, staged: true });
  }
  if (req.method !== 'GET') await assertUnlocked(space, target, user.username);
  if (req.method === 'POST' && q.has('mkdir')) {
    need('upload');
    if (q.has('parents')) {
      // Whole path at once (the New... window's folders); fine if it's already there. Every level made is theirs.
      const made = (await mkdir(target, { recursive: true }))?.replace(/^\\\\\?\\/, ''); // Windows: \\?\C:\...
      for (let d = target; made && inside(made, d); d = dirname(d)) await setOwner(space, d, user);
      log('made folder');
      return json(res, { ok: true });
    }
    await mkdir(target);
    await setOwner(space, target, user);
    log('made folder');
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && q.has('rename')) {
    need('edit');
    const to = join(dirname(target), safeName(q.get('rename')));
    if (existsSync(to)) fail(409, 'Already exists');
    await rename(target, to);
    await moveOwners(space, target, to);
    await moveProjects(space, target, to);
    autoScan(space, to, user.username).catch(console.error);
    log('renamed', { to: q.get('rename') });
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && q.has('move')) {
    // Drag and drop into another folder of the same space. ?move=<folder, "/"-separated; "" = the space's top>
    need('upload');
    if (target === root) fail(400, "Can't move the space itself");
    let into = q.get('move').split('/').filter(Boolean);
    if (label) {
      // Each folder of a combined space can be on a different drive: moves stay within one folder
      if (into[0] !== label) fail(400, `Files can only be moved within "${label}" here (the other folders are on other drives)`);
      into = into.slice(1);
    }
    const dest = resolve(root, ...into.map(safeName));
    if (!inside(root, dest) || inside(target, dest)) fail(400, "Can't move a folder into itself");
    if (!(await stat(dest).catch(() => null))?.isDirectory()) fail(404, 'No such folder');
    if (RANK[space.rights] < RANK.edit && !(await ownsAll(space, target, user.username)))
      fail(403, 'You can only move things you added. Ask an admin to move this.');
    const to = join(dest, basename(target));
    if (existsSync(to)) fail(409, `There's already a "${basename(target)}" in that folder`);
    await assertUnlocked(space, dest, user.username, false); // moving into a folder that merely contains one is fine
    await rename(target, to);
    await moveOwners(space, target, to);
    await moveProjects(space, target, to);
    autoScan(space, to, user.username).catch(console.error);
    log('moved', { to: shown(relative(root, to)) });
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && q.has('restore')) {
    need('edit');
    const version = join(root, '.sk-versions', rel, safeName(q.get('restore')));
    if (!existsSync(version)) fail(404, 'No such version');
    await keepVersion(root, target);
    await cp(version, target);
    log('restored an older version of');
    return json(res, { ok: true });
  }
  if (req.method === 'DELETE') {
    need('upload');
    if (target === root) fail(400, "Can't delete the space itself");
    // Members can only bin what they added themselves; admins and personal spaces are unrestricted
    if (!user.admin && space.id !== 'me' && !(await ownsAll(space, target, user.username)))
      fail(403, 'You can only delete things you added. Ask an admin to remove this.');
    const bin = join(root, '.sk-trash', stamp(), rel); // recoverable: nothing is ever really deleted
    await mkdir(dirname(bin), { recursive: true });
    await rename(target, bin);
    await moveProjects(space, target, null);
    log('deleted');
    return json(res, { ok: true });
  }
  if (req.method === 'PUT') return upload(req, res, q, { status, space, root, target, need, log, user, transfer });
  fail(405, 'Not allowed');
}

// ── Who added what: data/owners.json, "<drive id>|<path on drive>" -> username ──
// Keyed by drive + path (not space) so two spaces over the same folder agree, and letters can change.
// Files that were already on the drive have no owner, so only admins can delete them.
let owners = null;
let ownersSaved = Promise.resolve();
const ownerKey = (space, file) => {
  const { drive, dpath } = onDrive(space, file);
  return `${drive}|${dpath.toLowerCase()}`;
};
const loadOwners = async () => (owners ??= await readJson('owners.json', {}));
const saveOwners = () => (ownersSaved = ownersSaved.then(() => saveJson('owners.json', owners)).catch(console.error));

async function setOwner(space, file, user) {
  (await loadOwners())[ownerKey(space, file)] = user.username;
  return saveOwners();
}

async function moveOwners(space, from, to) {
  const o = await loadOwners();
  const [a, b] = [ownerKey(space, from), ownerKey(space, to)];
  for (const k of Object.keys(o))
    if (k === a || k.startsWith(a + '/')) {
      o[b + k.slice(a.length)] = o[k];
      delete o[k];
    }
  return saveOwners();
}

/** Did this member add the file, or the folder and every file in it? (Windows/Sanktuary clutter is ignored.) */
async function ownsAll(space, target, username) {
  const o = await loadOwners();
  if (o[ownerKey(space, target)] !== username) return false;
  if (!(await stat(target)).isDirectory()) return true;
  for (const e of await readdir(target, { withFileTypes: true, recursive: true })) {
    const file = join(e.parentPath, e.name);
    if (
      e.isDirectory() ||
      relative(target, file)
        .split(sep)
        .some((p) => HIDDEN.test(p))
    )
      continue;
    if (o[ownerKey(space, file)] !== username) return false;
  }
  return true;
}

// ── Transfer log: data/transfers.jsonl, every upload and download (Admin Panel > Log) ──
// ── Usage: small daily counts for Admin Panel > Usage (data/usage.json, last 120 days) ──
// Who was active (usernames only), uploads, downloads, share-link opens, story and release-page views. No IPs,
// no visitor tracking: public views are plain counters.
let usageDb = null;
let usageTimer = null;
let usageSaved = Promise.resolve();
const loadUsage = async () => (usageDb ??= await readJson('usage.json', { days: {} }));
/** Counting never gets in the way of a request: it can't throw or be awaited by accident. */
const count = (what, key) => void countNow(what, key).catch(console.error);
async function countNow(what, key) {
  const db = await loadUsage();
  const d = (db.days[localDate()] ??= { members: [], uploads: 0, downloads: 0, linkOpens: 0, views: {} });
  if (what === 'member') {
    if (!key || d.members.includes(key)) return;
    d.members.push(key);
  } else if (what === 'view') d.views[key] = (d.views[key] || 0) + 1;
  else d[what] = (d[what] || 0) + 1;
  usageTimer ??= setTimeout(() => {
    usageTimer = null;
    db.days = Object.fromEntries(
      Object.keys(db.days)
        .sort()
        .slice(-120)
        .map((k) => [k, db.days[k]]),
    );
    usageSaved = usageSaved.then(() => saveJson('usage.json', db)).catch(console.error);
  }, 5000).unref();
}

/** Week by week (Monday first), the last 8 weeks. */
async function usageReport() {
  const db = await loadUsage();
  const monday = (d) => {
    const x = new Date(`${d}T12:00:00`);
    x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
    return x.toLocaleDateString('en-CA');
  };
  const weeks = new Map();
  for (const [day, d] of Object.entries(db.days)) {
    const w = weeks.get(monday(day)) || { week: monday(day), members: new Set(), uploads: 0, downloads: 0, linkOpens: 0, views: {} };
    d.members.forEach((m) => w.members.add(m));
    w.uploads += d.uploads;
    w.downloads += d.downloads;
    w.linkOpens += d.linkOpens;
    for (const [k, n] of Object.entries(d.views)) w.views[k] = (w.views[k] || 0) + n;
    weeks.set(w.week, w);
  }
  const list = [...weeks.values()]
    .sort((a, b) => b.week.localeCompare(a.week))
    .slice(0, 8)
    .map((w) => ({ ...w, active: w.members.size, members: [...w.members].sort() }));
  const tdb = await loadTracks();
  const content = {
    releases: Object.values(tdb.releases).filter((r) => !r.deleted).length,
    tracks: Object.values(tdb.tracks).filter((t) => !t.deleted).length,
    withBounce: Object.values(tdb.tracks).filter((t) => !t.deleted && t.bounce).length,
    timeline: Object.keys((await loadTimeline()).items).length,
    stories: Object.values((await loadStories()).stories).filter((st) => st.public && !st.deleted).length,
    products: Object.values((await loadShop()).products).filter((p) => p.active && !p.deleted).length,
  };
  return { weeks: list, content };
}

function logTransfer(req, user, action, space, path, bytes) {
  if (action.startsWith('uploaded')) count('uploads');
  else if (action.startsWith('downloaded')) count('downloads');
  const entry = {
    at: new Date().toISOString(),
    user: user.username,
    action,
    space: space.name,
    path,
    bytes,
    ip: req.headers['cf-connecting-ip'] || req.socket.remoteAddress,
  };
  appendFile(join(DATA, 'transfers.jsonl'), JSON.stringify(entry) + '\n').catch(console.error);
}

// A folder as one .zip (e.g. an Ableton project with its Samples), streamed by Windows' own tar so nothing
// is staged on disk. Stored, not compressed: audio barely shrinks and this keeps it fast.
// Windows' tar.exe is bsdtar (libarchive); elsewhere (test CI) the same tool is installed as bsdtar
const TAR = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'bsdtar';
async function zipFolder(res, dir, name, transfer) {
  if (!(await stat(dir).catch(() => null))?.isDirectory()) fail(404, 'Not a folder');
  const items = (await readdir(dir)).filter((n) => !HIDDEN.test(n));
  if (!items.length) fail(404, 'This folder is empty');
  // Start sending straight away; the size is only for the progress bar, so wait at most 0.4 s for it
  // An Ableton project downloads ready to open: its sets point at the samples in its own folder (relinked copies
  // go in the zip; the sets on the drive stay as they are)
  const sets = items.filter((n) => extname(n).toLowerCase() === '.als');
  const fixed = [];
  const tmp = await mkdtemp(join(os.tmpdir(), 'sk-zip-'));
  if (sets.length) {
    const files = await projectFiles(dir);
    for (const n of sets) {
      const raw = await readFile(join(dir, n)).catch(() => null);
      if (!raw || raw.length > SCAN_MAX) continue;
      let next, changed;
      try {
        [next, changed] = relinkSet(alsXml(raw), files);
      } catch {
        continue; // not a readable set: zipped as it is
      }
      if (!changed) continue;
      await writeFile(join(tmp, n), gzipSync(Buffer.from(next, 'utf8')));
      fixed.push(n);
    }
  }
  const sizing = folderSize(dir);
  const size = await Promise.race([sizing, new Promise((r) => setTimeout(() => r(0), 400))]);
  const list = [{ cd: dir }, ...items.filter((n) => !fixed.includes(n)), ...(fixed.length ? [{ cd: tmp }, ...fixed] : [])];
  return sendZip(res, name, size, sizing, transfer, 'downloaded folder (zip)', tmp, list, ['--exclude', '.sk-*']);
}

/**
 * Streams a stored (uncompressed) zip of `list`: paths, with { cd: folder } entries switching folders. The list goes
 * to tar as a file (-T), so names are never read as options and a set's hundreds of samples fit; names are stored
 * as given, with no "./" in front (Windows' own zip folders show a zip whose names start with "./" as empty).
 * `tmp` (the list and any staged files) is removed once it's sent.
 */
async function sendZip(res, name, size, sizing, transfer, label, tmp, list, extra = []) {
  const lines = list.flatMap((n) => (typeof n === 'object' ? ['-C', n.cd] : [n === '-C' ? './-C' : n]));
  await writeFile(join(tmp, '.list'), lines.join('\n') + '\n');
  const tar = spawn(TAR, ['--format', 'zip', '--options', 'zip:compression=store', ...extra, '-cf', '-', '-T', join(tmp, '.list')]);
  tar.on('close', () => rm(tmp, { recursive: true, force: true }).catch(() => {}));
  tar.stderr.resume();
  tar.on('error', (e) => res.destroy(e)); // tar missing: end this download, don't crash the whole server
  res.on('close', () => tar.kill());
  res.writeHead(200, {
    'content-type': 'application/zip',
    'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name + '.zip')}`,
    ...(size ? { 'x-total-bytes': size } : {}),
  });
  sizing.then((bytes) => transfer(label, bytes));
  return pipeline(tar.stdout, res);
}

// One Ableton set with what it uses: a folder holding many sets that share Samples (Recorded, Imported,
// Processed...) downloads one set at a time with only its own samples and recordings, relinked so it opens
// straight away. Samples it uses from outside the folder are listed in "Missing samples.txt".
async function setBundle(res, file, transfer) {
  if (extname(file).toLowerCase() !== '.als' || !(await stat(file).catch(() => null))?.isFile()) fail(400, 'Pick an Ableton set (.als)');
  const raw = await readFile(file);
  if (raw.length > SCAN_MAX) fail(413, 'That set is too big to read');
  const dir = dirname(file);
  const name = basename(file);
  const files = await projectFiles(dir);
  let xml;
  try {
    xml = alsXml(raw);
  } catch {
    fail(400, "That set can't be read");
  }
  const { used, missing } = setRefs(xml, files);
  const tmp = await mkdtemp(join(os.tmpdir(), 'sk-set-'));
  await writeFile(join(tmp, name), gzipSync(Buffer.from(relinkSet(xml, files)[0], 'utf8')));
  if (missing.length)
    await writeFile(
      join(tmp, 'Missing samples.txt'),
      `${name} also uses these samples, which aren't in its project folder:\r\n\r\n${missing.join('\r\n')}\r\n`,
    );
  const list = [{ cd: dir }, ...used, { cd: tmp }, name, ...(missing.length ? ['Missing samples.txt'] : [])];
  let size = raw.length;
  for (const r of used) size += (await stat(join(dir, r)).catch(() => ({ size: 0 }))).size;
  return sendZip(
    res,
    basename(name, extname(name)),
    size,
    Promise.resolve(size),
    transfer,
    'downloaded set with its samples (zip)',
    tmp,
    list,
  );
}

// ── Projects: check-out / check-in, turns and followers — data/projects.json ──
// A project is a folder holding an Ableton / FL Studio / Premiere / After Effects project file, or a single
// Photoshop / Illustrator file. Checking out locks it: everyone can still view and download it, nobody else can
// change it. Checking in uploads the new version to a hidden staging folder, checks it, then swaps it in and
// keeps the old one in .sk-versions. The next person in the queue then gets a turn to claim it.
// Keyed like owners.json (drive + path) so every space over the same folder agrees.
const PROJECT_FILES = {
  '.als': 'Ableton Live',
  '.flp': 'FL Studio',
  '.prproj': 'Premiere Pro',
  '.aep': 'After Effects',
  '.aepx': 'After Effects',
  '.logicx': 'Logic Pro',
};
const PROJECT_SINGLE = { '.psd': 'Photoshop', '.psb': 'Photoshop', '.ai': 'Illustrator', '.logicx': 'Logic Pro' };
const STATUSES = ['Not started', 'In progress', 'In review', 'Done'];
const TURN_HOURS = 24;
const REMIND_HOURS = 48;
let projects = null;
let projectsSaved = Promise.resolve();
const loadProjects = async () => (projects ??= await readJson('projects.json', {}));
const saveProjects = () => (projectsSaved = projectsSaved.then(() => saveJson('projects.json', projects)).catch(console.error));

/** "Ableton Live", "Photoshop", "Logic Pro"... or null if this isn't a project. */
async function projectKind(abs, isDir) {
  if (abs.toLowerCase().endsWith('.logicx')) return 'Logic Pro';
  if (!isDir) return PROJECT_SINGLE[extname(abs).toLowerCase()] || null;
  for (const n of await readdir(abs).catch(() => []))
    if (PROJECT_FILES[extname(n).toLowerCase()]) return PROJECT_FILES[extname(n).toLowerCase()];
  return null;
}

// Whether a subfolder is a project, remembered for a minute so moving around a folder doesn't re-read every
// subfolder each time. Dropped with forgetSizes() on every write through Sanktuary; the minute covers changes made
// on the drive directly (a folder's modified time can't be trusted for that: FAT32 USB drives never update it).
const kindCache = new Map(); // folder -> { at, kind }
async function listedKind(abs, isDir) {
  if (!isDir) return projectKind(abs, false);
  const hit = kindCache.get(abs);
  if (hit && Date.now() - hit.at < 60_000) return hit.kind;
  const kind = await projectKind(abs, true);
  if (kindCache.size > 50_000) kindCache.clear();
  kindCache.set(abs, { at: Date.now(), kind });
  return kind;
}

/** The project's record, created on first use. */
async function projectAt(space, abs) {
  const all = await loadProjects();
  const key = ownerKey(space, abs);
  if (!all[key]) {
    const s = (await stat(abs).catch(() => null)) || fail(404, 'Not found');
    const kind =
      (await projectKind(abs, s.isDirectory())) ||
      fail(400, "This isn't a project (no Ableton, Logic Pro, FL Studio, Premiere or After Effects file inside, or not a PSD/AI file)");
    all[key] = {
      kind,
      name: basename(abs),
      ...onDrive(space, abs),
      status: 'Not started',
      lock: null,
      turn: null,
      queue: [],
      followers: [],
      history: [],
    };
  }
  return all[key];
}

const pushHistory = (p, user, action, note) =>
  (p.history = [{ at: new Date().toISOString(), user, action, ...(note ? { note } : {}) }, ...p.history].slice(0, 100));

/** Where this project shows up for a member: { space, dir, name, isDir } in a space they can see, or null. */
function locate(username, p, cfg, status) {
  const admin = cfg.admins.includes(username);
  for (const s of spacesFor({ username, admin }, cfg, status))
    for (const f of s.sources || [{ drive: s.drive, sub: s.sub, label: null }]) {
      if (f.drive !== p.drive) continue;
      const sub = f.sub.split(/[\\/]/).filter(Boolean);
      const parts = p.dpath.split('/');
      if (sub.every((x, i) => x.toLowerCase() === parts[i]?.toLowerCase()) && parts.length > sub.length) {
        const rel = [...(f.label ? [f.label] : []), ...parts.slice(sub.length)];
        return { space: s.id, spaceName: s.name, rights: s.rights, dir: rel.slice(0, -1), name: rel[rel.length - 1] };
      }
    }
  return null;
}

/** Tell everyone attached to a project (followers, queue, holder) what happened, except whoever did it. */
async function notifyProject(p, actor, text) {
  const [cfg, status] = [await loadConfig(), await loadStatus()];
  for (const u of new Set([...p.followers, ...p.queue, p.lock?.user, p.turn?.user].filter(Boolean)))
    if (u !== actor) {
      const at = locate(u, p, cfg, status);
      if (at) await notify(u, text, { project: p.name, where: at });
    }
}

/** Offer the project to the next person in the queue, if anyone is waiting. */
async function passTurn(p) {
  const next = p.queue.shift();
  p.turn = next ? { user: next, until: new Date(Date.now() + TURN_HOURS * 3.6e6).toISOString() } : null;
  if (next) {
    const at = locate(next, p, await loadConfig(), await loadStatus());
    if (at)
      await notify(next, `It's your turn on ${p.name}. Check it out within ${TURN_HOURS} hours or it passes to the next person.`, {
        project: p.name,
        where: at,
        turn: true,
      });
  }
}

/** Unclaimed turns expire; long-held locks get a reminder. Runs hourly and whenever a project is looked at. */
async function tickProject(p) {
  if (p.turn && Date.parse(p.turn.until) < Date.now()) {
    pushHistory(p, p.turn.user, "didn't claim their turn");
    const at = locate(p.turn.user, p, await loadConfig(), await loadStatus());
    if (at) await notify(p.turn.user, `Your turn on ${p.name} ran out.`, { project: p.name, where: at });
    await passTurn(p);
    saveProjects();
  }
  if (p.lock && !p.lock.reminded && Date.now() - Date.parse(p.lock.at) > REMIND_HOURS * 3.6e6) {
    p.lock.reminded = true;
    const at = locate(p.lock.user, p, await loadConfig(), await loadStatus());
    if (at)
      await notify(
        p.lock.user,
        `You've had ${p.name} checked out for over ${REMIND_HOURS} hours. Check it in (or release it) so others can work on it.`,
        { project: p.name, where: at },
      );
    saveProjects();
  }
}
setInterval(async () => {
  for (const p of Object.values(await loadProjects())) await tickProject(p).catch(console.error);
}, 3.6e6).unref();

/** Refuse changes inside a project someone else has checked out (or, with around, to a folder holding one). */
async function assertUnlocked(space, abs, username, around = true) {
  const k = ownerKey(space, abs);
  for (const [pk, p] of Object.entries(await loadProjects()))
    if (p.lock && p.lock.user !== username && (k === pk || k.startsWith(pk + '/') || (around && pk.startsWith(k + '/'))))
      fail(423, `${p.name} is checked out by ${p.lock.user}. You can view and download it, but not change it until it's checked back in.`);
}

/** Project records and share links follow renames and moves; deleting ends them. */
async function moveProjects(space, from, to) {
  const all = await loadProjects();
  const [a, b] = [ownerKey(space, from), to && ownerKey(space, to)];
  for (const k of Object.keys(all))
    if (k === a || k.startsWith(a + '/')) {
      if (b)
        all[b + k.slice(a.length)] = {
          ...all[k],
          name: k === a ? basename(to) : all[k].name,
          dpath: onDrive(space, to).dpath + all[k].dpath.slice(onDrive(space, from).dpath.length),
        };
      delete all[k];
    }
  saveProjects();
  const { drive: fromDrive, dpath: fromD } = onDrive(space, from);
  for (const l of Object.values(await loadLinks()))
    if (
      l.drive === fromDrive &&
      (l.dpath.toLowerCase() === fromD.toLowerCase() || l.dpath.toLowerCase().startsWith(fromD.toLowerCase() + '/'))
    ) {
      if (!to)
        l.revoked = true; // deleted: the link stops working
      else {
        const toD = onDrive(space, to).dpath;
        if (l.dpath.length === fromD.length) l.name = basename(to);
        l.dpath = toD + l.dpath.slice(fromD.length);
      }
    }
  saveLinks();
}

// Files a project points at that aren't inside it, i.e. what would come up "missing" on someone else's computer.
// Reliable for Ableton and Premiere (paths in gzipped XML); best effort for FL Studio, After Effects,
// Photoshop linked smart objects and Illustrator linked images (paths inside binary files).
const MEDIA_REF =
  /(?:[A-Za-z]:[\\/]|\/(?:Users|Volumes)\/)[^\x00-\x1f"<>|*?]{1,300}?\.(?:wav|aiff?|mp3|flac|ogg|m4a|rx2|rex|mid|mp4|mov|mxf|avi|m4v|png|jpe?g|tiff?|psd|psb|ai|eps|pdf|svg|gif|exr|dng|cr[23]|nef|arw)(?![\w])/gi;
const LIBRARY = /Ableton|Core Library|Program Files|Image-Line|FL Studio|Native Instruments|Splice/i; // everyone has their own copy
// ...except what's in your own User Library's Samples (Live saves recordings there when a set isn't in a project)
const library = (path) => LIBRARY.test(path) && !/User Library[\\/]Samples[\\/]/i.test(path);
const SCAN_MAX = 300 * 1024 ** 2;

async function missingFiles(dir) {
  const all = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
  const have = new Set(all.map((e) => e.name.toLowerCase()));
  const missing = new Set();
  for (const e of all) {
    const ext = extname(e.name).toLowerCase();
    if (!PROJECT_FILES[ext] && !PROJECT_SINGLE[ext]) continue;
    const file = join(e.parentPath, e.name);
    if ((await stat(file)).size > SCAN_MAX) continue;
    let buf = await readFile(file);
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf); // .als and .prproj are gzipped XML
    for (const text of [buf.toString('latin1'), buf.toString('utf16le'), buf.subarray(1).toString('utf16le')])
      for (const [ref] of text.matchAll(MEDIA_REF)) {
        const name = decodeXml(ref).split(/[\\/]/).pop(); // .als is XML: & arrives as &amp;
        if (!library(ref) && !have.has(name.toLowerCase())) missing.add(name);
      }
  }
  return [...missing].slice(0, 50);
}

// Ableton sample links: every reference to a file that's somewhere in the project folder (Samples/, or anywhere
// else in it) is pointed at that copy, project-relative, which is what Live's own "Collect All and Save" writes.
// References that already resolve inside the folder are left alone. Live 11 / 12 .als files.
/** The files in a project folder: lower-case name -> path inside it (Samples/ first), and lower-case path -> path. */
async function projectFiles(dir) {
  const byName = new Map();
  const rels = new Map(); // lower-case path -> path
  const all = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  for (const e of all) {
    if (!e.isFile() || HIDDEN.test(e.name)) continue;
    const rel = relative(dir, join(e.parentPath, e.name)).split(sep).join('/');
    if (/^(backup|ableton project info)\//i.test(rel) || rel.split('/').some((p) => HIDDEN.test(p))) continue;
    rels.set(rel.toLowerCase(), rel);
    const k = e.name.toLowerCase();
    if (!byName.has(k) || (/^samples\//i.test(rel) && !/^samples\//i.test(byName.get(k)))) byName.set(k, rel);
  }
  return { byName, rels };
}
const alsXml = (raw) => (raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw, { maxOutputLength: 512 * 1024 ** 2 }) : raw).toString('utf8');
/** The set with its references repointed at the project's own files, and how many were changed. */
function relinkSet(xml, { byName, rels }) {
  let n = 0;
  const next = xml.replace(/<FileRef>[\s\S]*?<\/FileRef>/g, (ref) => {
    const path = ref.match(/<Path Value="([^"]*)"/)?.[1] || '';
    const base = decodeXml(path).split(/[\\/]/).pop();
    const have = base && byName.get(base.toLowerCase());
    if (!have) return ref;
    const relNow = decodeXml(ref.match(/<RelativePath Value="([^"]*)"/)?.[1] || '');
    if (/<RelativePathType Value="3"/.test(ref) && rels.has(relNow.toLowerCase())) return ref; // already inside
    n++;
    const rel = have.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    return ref
      .replace(/<RelativePathType Value="\d+"\s*\/>/, '<RelativePathType Value="3" />')
      .replace(/<RelativePath Value="[^"]*"\s*\/>/, `<RelativePath Value="${rel}" />`);
  });
  return [next, n];
}

/** What one set uses: the files in its project folder (paths inside it) and the outside ones it would be missing. */
function setRefs(xml, { byName, rels }) {
  const used = new Set();
  const missing = new Set();
  for (const [ref] of xml.matchAll(/<FileRef>[\s\S]*?<\/FileRef>/g)) {
    const path = decodeXml(ref.match(/<Path Value="([^"]*)"/)?.[1] || '');
    // Live 11 / 12 keep the relative path as a string; Live 10 as <RelativePathElement Dir="..."/> plus <Name>
    const name = path.split(/[\\/]/).pop() || decodeXml(ref.match(/<Name Value="([^"]*)"/)?.[1] || '');
    if (!name) continue;
    const dirs = [...ref.matchAll(/<RelativePathElement[^>]*Dir="([^"]*)"/g)].map((m) => decodeXml(m[1]));
    const rel = decodeXml(ref.match(/<RelativePath Value="([^"]*)"/)?.[1] || '') || [...dirs, name].join('/');
    const have = rels.get(rel.replace(/^\.\//, '').toLowerCase()) || byName.get(name.toLowerCase());
    if (have) used.add(have);
    else if (!library(path || rel)) missing.add(name); // library sounds: everyone has their own copy
  }
  return { used: [...used], missing: [...missing] };
}

// "Add the missing files": the files someone picked were uploaded into the project's Samples/Imported folder;
// at check-in the set is relinked to them (and to anything else in the folder). The untouched set goes to Backup/.
async function relinkAbleton(stageDir) {
  const files = await projectFiles(stageDir);
  let changed = 0;
  for (const name of await readdir(stageDir)) {
    if (extname(name).toLowerCase() !== '.als') continue;
    const file = join(stageDir, name);
    const raw = await readFile(file);
    const [next, n] = relinkSet(alsXml(raw), files);
    if (!n) continue;
    await mkdir(join(stageDir, 'Backup'), { recursive: true });
    await writeFile(join(stageDir, 'Backup', `${basename(name, '.als')} [before Sanktuary relink ${stamp()}].als`), raw);
    await writeFile(file, gzipSync(Buffer.from(next, 'utf8')));
    changed += n;
  }
  return changed;
}

// ── Notifications: data/notifications/<user>.jsonl, shown in Profile > My Projects and the tray,
// and pushed to every phone/computer the member turned notifications on for ──
async function notify(username, text, extra = {}) {
  if (!/^[\w.-]{1,64}$/.test(username)) return;
  const n = { id: randomUUID().slice(0, 12), at: new Date().toISOString(), text, ...extra };
  await mkdir(join(DATA, 'notifications'), { recursive: true });
  await appendFile(join(DATA, 'notifications', `${username}.jsonl`), JSON.stringify(n) + '\n');
  emit('notify', n, (u) => u.username === username);
  push(username, { title: extra.turn ? "Sanktuary: it's your turn" : 'Sanktuary', body: text, tag: extra.project }).catch(console.error);
}

// ── Push notifications (Web Push): data/push.json holds each member's subscribed devices ──
// Keys are made once and kept in data/vapid.json; the public half goes to browsers when they subscribe.
let pushSubs = null;
let pushSaved = Promise.resolve();
const loadPush = async () => (pushSubs ??= await readJson('push.json', {}));
const savePush = () => (pushSaved = pushSaved.then(() => saveJson('push.json', pushSubs)).catch(console.error));
let vapid = null;
async function vapidKeys() {
  if (vapid) return vapid;
  vapid = await readJson('vapid.json', null);
  if (!vapid) {
    vapid = webpush.generateVAPIDKeys();
    await mkdir(DATA, { recursive: true });
    await saveJson('vapid.json', vapid);
  }
  webpush.setVapidDetails('https://sanktuary.studio', vapid.publicKey, vapid.privateKey);
  return vapid;
}

/** Sends to every device the member subscribed; devices that unsubscribed or expired are dropped. */
async function push(username, payload) {
  const devices = (await loadPush())[username];
  if (!devices?.length) return;
  await vapidKeys();
  const body = JSON.stringify({ url: '/', ...payload });
  const results = await Promise.all(
    devices.map((d) =>
      webpush.sendNotification(d, body, { TTL: 24 * 3600 }).then(
        () => true,
        (err) => ![404, 410].includes(err.statusCode), // gone: forget it; anything else: keep and retry next time
      ),
    ),
  );
  if (results.includes(false)) {
    pushSubs[username] = devices.filter((_, i) => results[i]);
    savePush();
  }
}

async function pushApi(req, res, url) {
  const user = await currentUser(req, url, await loadConfig());
  const action = url.pathname.split('/')[3];
  if (req.method === 'GET' && action === 'key') return json(res, { key: (await vapidKeys()).publicKey });
  const all = await loadPush();
  const mine = (all[user.username] ||= []);
  if (req.method === 'POST' && action === 'subscribe') {
    const { subscription: s } = await jsonBody(req);
    const ok = s && /^https:\/\//.test(s.endpoint) && typeof s.keys?.p256dh === 'string' && typeof s.keys?.auth === 'string';
    if (!ok) fail(400, 'Bad subscription');
    all[user.username] = [
      ...mine.filter((d) => d.endpoint !== s.endpoint),
      { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } },
    ].slice(-10);
    savePush();
    return json(res, { ok: true, devices: all[user.username].length });
  }
  if (req.method === 'POST' && action === 'unsubscribe') {
    const { endpoint } = await jsonBody(req);
    all[user.username] = mine.filter((d) => d.endpoint !== endpoint);
    savePush();
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && action === 'test') {
    if (!mine.length) fail(400, 'Turn notifications on first');
    await push(user.username, { title: 'Sanktuary', body: 'Notifications are working on this device.' });
    return json(res, { ok: true });
  }
  fail(404, 'Unknown push action');
}

/** Resolve "a/b/c" inside a space, refusing anything that escapes it. */
function locateIn(space, relPath) {
  let parts = String(relPath || '')
    .split('/')
    .filter(Boolean);
  if (parts.some((p) => /[:\x00-\x1f]/.test(p) || p === '..')) fail(400, 'Bad path');
  if (space.sources) {
    if (!parts.length) fail(400, 'Pick one of the folders in this space');
    space = partOf(space, parts[0]);
    parts = parts.slice(1);
  }
  const root = resolve(space.root);
  const abs = resolve(root, ...parts);
  if (!inside(root, abs)) fail(400, 'Bad path');
  assertUnsealed(space.viewer, space, abs);
  return { root, abs };
}

// ── /api/projects ──────────────────────────────────────────────────────
async function projectsApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const status = await loadStatus();
  const q = url.searchParams;

  if (req.method === 'GET' && q.has('notifications')) {
    const lines = (await readFile(join(DATA, 'notifications', `${user.username}.jsonl`), 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean);
    return json(
      res,
      lines
        .slice(-50)
        .map((l) => JSON.parse(l))
        .reverse(),
    );
  }
  // Clear the tray: empties your own log (on every device), the other members' logs stay as they are
  if (req.method === 'DELETE' && q.has('notifications')) {
    await writeFile(join(DATA, 'notifications', `${user.username}.jsonl`), '').catch(() => {});
    return json(res, { ok: true });
  }
  if (req.method === 'GET' && q.has('mine')) {
    const list = [];
    for (const p of Object.values(await loadProjects())) {
      const u = user.username;
      const owner = (await loadOwners())[`${p.drive}|${p.dpath.toLowerCase()}`] === u;
      if (!(owner || p.followers.includes(u) || p.queue.includes(u) || p.lock?.user === u || p.turn?.user === u)) continue;
      const at = locate(u, p, cfg, status);
      if (!at) continue;
      await tickProject(p);
      list.push({ ...projectView(p, u), owner, at });
    }
    return json(res, list);
  }

  const space = spacesFor(user, cfg, status).find((s) => s.id === q.get('space')) || fail(404, 'No such space');
  if (!space.online) fail(503, 'Drive offline');
  const { root, abs } = locateIn(space, q.get('path'));
  if (abs === root) fail(400, 'Pick a project');
  const need = (level) => RANK[space.rights] >= RANK[level] || fail(403, `You need ${level} rights here`);
  need('view');
  const p = await projectAt(space, abs);
  await tickProject(p);
  if (req.method === 'GET') return json(res, { ...projectView(p, user.username), history: p.history });

  const action = q.get('action');
  const me = user.username;
  const owner = (await loadOwners())[ownerKey(space, abs)] === me;
  const note = String(q.get('note') || '').slice(0, 300);
  const done = async (text) => {
    saveProjects();
    if (text) await notifyProject(p, me, text);
    return json(res, projectView(p, me));
  };

  if (action === 'follow' || action === 'unfollow') {
    p.followers = p.followers.filter((u) => u !== me).concat(action === 'follow' ? [me] : []);
    return done();
  }
  need('upload');
  if (action === 'checkout') {
    if (p.lock) fail(409, `Already checked out by ${p.lock.user}`);
    if (p.turn && p.turn.user !== me)
      fail(409, `It's ${p.turn.user}'s turn until ${new Date(p.turn.until).toLocaleString()}. Join the queue to go next.`);
    await assertUnlocked(space, abs, me); // nothing inside or around it is checked out by someone else
    p.lock = { user: me, at: new Date().toISOString() };
    p.turn = null;
    p.queue = p.queue.filter((u) => u !== me);
    if (!p.followers.includes(me)) p.followers.push(me);
    pushHistory(p, me, 'checked out', note);
    return done(`${me} checked out ${p.name}.`);
  }
  if (action === 'queue') {
    if (!p.lock && !p.turn) fail(409, 'Nobody has it: check it out instead');
    if (p.lock?.user === me || p.turn?.user === me) fail(409, "You're already up");
    if (!p.queue.includes(me)) p.queue.push(me);
    if (!p.followers.includes(me)) p.followers.push(me);
    pushHistory(p, me, 'joined the queue');
    return done();
  }
  if (action === 'unqueue') {
    p.queue = p.queue.filter((u) => u !== me);
    if (p.turn?.user === me) {
      pushHistory(p, me, 'passed on their turn');
      await passTurn(p);
    }
    return done();
  }
  if (action === 'status') {
    if (p.lock?.user !== me && !owner && !user.admin)
      fail(403, 'Only whoever has it checked out, its owner or an admin can change the status');
    p.status = STATUSES.includes(q.get('status')) ? q.get('status') : fail(400, 'Bad status');
    pushHistory(p, me, `set the status to ${p.status}`, note);
    return done(`${p.name} is now "${p.status}"${note ? `: ${note}` : ''} (${me}).`);
  }
  if (action === 'release') {
    if (!p.lock) fail(409, "It isn't checked out");
    const forced = p.lock.user !== me;
    if (forced && !owner && !user.admin) fail(403, "Only its owner or an admin can release someone else's check-out");
    const was = p.lock.user;
    p.lock = null;
    pushHistory(p, me, forced ? `force-released ${was}'s check-out` : 'released it without changes', note);
    if (forced) {
      const at = locate(was, p, cfg, status);
      if (at)
        await notify(was, `${me} released your check-out of ${p.name}. Your local changes weren't uploaded.`, {
          project: p.name,
          where: at,
        });
    }
    await passTurn(p);
    return done(forced ? `${me} released ${was}'s check-out of ${p.name}.` : `${p.name} is free again (${me} released it).`);
  }
  if (action === 'checkin') {
    if (p.lock?.user !== me) fail(423, 'Check it out before checking it in');
    const stage = q.get('stage') || '';
    if (!/^[\w-]{8,64}$/.test(stage)) fail(400, 'Bad check-in');
    const stageDir = join(dirname(abs), `.sk-checkin-${stage}`);
    if (!existsSync(stageDir)) fail(400, 'Nothing was uploaded for this check-in');
    const isDir = (await stat(abs)).isDirectory();
    const staged = (await readdir(stageDir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
    if (staged.some((e) => e.name.startsWith('.sk-upload-'))) fail(409, "Some files haven't finished uploading. Try the check-in again.");
    if (staged.length !== Number(q.get('files')))
      fail(409, `Only ${staged.length} of ${q.get('files')} files arrived. Try the check-in again.`);
    const incoming = isDir ? stageDir : join(stageDir, basename(abs));
    if (isDir && !(await projectKind(stageDir, true)))
      fail(400, `There's no ${p.kind} project file at the top of what you picked. Pick the project folder itself.`);
    if (!isDir && !existsSync(incoming)) fail(400, `Upload ${p.name} itself`);
    // Files added through "Add the missing files" landed in Samples/Imported: repoint the set at them first
    if (q.has('relink') && p.kind === 'Ableton Live') await relinkAbleton(stageDir);
    if (!q.has('force')) {
      const missing = await missingFiles(stageDir);
      if (missing.length) return json(res, { ok: false, missing });
    }
    // Swap: current version into .sk-versions, staged one into place (undone if the second step fails)
    const versions = join(root, '.sk-versions', relative(root, abs));
    await mkdir(versions, { recursive: true });
    const old = join(versions, stamp() + (isDir ? '' : extname(abs)));
    try {
      await rename(abs, old);
    } catch {
      fail(409, "Some of the project's files are open right now (maybe someone is previewing them). Try again in a minute.");
    }
    try {
      await rename(incoming, abs);
    } catch (err) {
      await rename(old, abs);
      throw err;
    }
    if (!isDir) await rm(stageDir, { recursive: true, force: true });
    p.lock = null;
    pushHistory(p, me, 'checked in a new version', note);
    const text = `${me} checked in a new version of ${p.name}${note ? `: ${note}` : '.'}`;
    await notifyProject(p, me, text);
    await passTurn(p);
    saveProjects();
    logActivity(user, 'checked in', { space: space.id, spaceName: space.name, path: relative(root, abs).split(sep).join('/'), text: note });
    return json(res, { ok: true, ...projectView(p, me) });
  }
  fail(400, 'Unknown project action');
}

// ── Share links: sanktuary.studio/s/<token> for people without an account — data/links.json ──
// 192-bit random tokens, optional expiry and password (scrypt), revocable, downloads on or off. Views and
// downloads are counted; only whoever made the link, the item's owner and admins can see the counts.
// A link points at drive + path, so it survives spaces being rearranged and follows renames/moves.
let links = null;
let linksSaved = Promise.resolve();
const loadLinks = async () => (links ??= await readJson('links.json', {}));
const saveLinks = () => (linksSaved = linksSaved.then(() => saveJson('links.json', links)).catch(console.error));
const hashPassword = (pw, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(pw, salt, 32).toString('hex')}`;
const passwordOk = (pw, stored) => {
  const [salt, hash] = stored.split(':');
  return timingSafeEqual(scryptSync(String(pw), salt, 32), Buffer.from(hash, 'hex'));
};
const LINK_DAYS = [1, 7, 30, 90, 0]; // 0 = never expires
const unlockTries = new Map(); // "<token>|<ip>" -> { n, since }

async function canManageLink(l, user) {
  return user.admin || l.createdBy === user.username || (await loadOwners())[`${l.drive}|${l.dpath.toLowerCase()}`] === user.username;
}
const linkView = (token, l) => ({
  token,
  url: `/s/${token}`,
  name: l.name,
  isDir: l.isDir,
  createdBy: l.createdBy,
  created: l.created,
  expires: l.expires,
  password: !!l.password,
  download: l.download,
  revoked: !!l.revoked,
  views: l.views,
  downloads: l.downloads,
  lastOpened: l.lastOpened || null,
});

async function linksApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const status = await loadStatus();
  const all = await loadLinks();
  const token = url.pathname.split('/')[3];

  if (token && req.method === 'DELETE') {
    const l = own(all, token) || fail(404, 'No such link');
    if (!(await canManageLink(l, user))) fail(403, 'Only whoever made the link, the owner or an admin can turn it off');
    l.revoked = true;
    saveLinks();
    return json(res, linkView(token, l));
  }
  if (req.method === 'GET' && url.searchParams.has('mine')) {
    const list = [];
    for (const [t, l] of Object.entries(all)) if (await canManageLink(l, user)) list.push(linkView(t, l));
    return json(res, list.reverse());
  }

  const q = req.method === 'POST' ? await jsonBody(req) : Object.fromEntries(url.searchParams);
  const space = spacesFor(user, cfg, status).find((s) => s.id === q.space) || fail(404, 'No such space');
  if (!space.online) fail(503, 'Drive offline');
  const { root, abs } = locateIn(space, q.path);
  if (abs === root) fail(400, 'Share a folder or file inside the space');
  if (req.method === 'POST') assertUnsealed(user, space, abs, true);
  const key = ownerKey(space, abs);

  if (req.method === 'GET') {
    const list = [];
    for (const [t, l] of Object.entries(all))
      if (`${l.drive}|${l.dpath.toLowerCase()}` === key && (await canManageLink(l, user))) list.push(linkView(t, l));
    return json(res, list.reverse());
  }
  if (req.method === 'POST') {
    if (RANK[space.rights] < RANK.upload) fail(403, 'You need upload rights in this space to share it outside the team');
    const s = (await stat(abs).catch(() => null)) || fail(404, 'Not found');
    const days = LINK_DAYS.includes(Number(q.days)) ? Number(q.days) : fail(400, 'Bad expiry');
    const password = String(q.password || '');
    if (password && password.length < 4) fail(400, 'Use a password of at least 4 characters');
    const t = randomBytes(24).toString('base64url');
    all[t] = {
      ...onDrive(space, abs),
      name: basename(abs),
      isDir: s.isDirectory(),
      createdBy: user.username,
      created: new Date().toISOString(),
      expires: days ? new Date(Date.now() + days * 864e5).toISOString() : null,
      password: password ? hashPassword(password) : null,
      download: !!q.download,
      views: 0,
      downloads: 0,
    };
    saveLinks();
    logActivity(user, 'made a share link for', { space: space.id, spaceName: space.name, path: relative(root, abs).split(sep).join('/') });
    return json(res, linkView(t, all[t]));
  }
  fail(405, 'Not allowed');
}

// Public side. Everything under /s/<token> is reachable without an account, so every request re-checks the
// link (exists, not revoked, not expired, unlocked if it has a password) and keeps paths inside it.
const SHARE_PAGE = new URL('./share.html', import.meta.url);
async function publicShare(req, res, url) {
  res.setHeader('x-robots-tag', 'noindex, nofollow');
  res.setHeader('referrer-policy', 'no-referrer'); // the token is in the URL
  const [, , token = '', action = ''] = url.pathname.split('/'); // /s/<token>/<info|unlock|list|file|zip|thumb>
  if (!action) {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; frame-src 'self'",
    });
    return pipeline(createReadStream(SHARE_PAGE), res);
  }
  const l = (/^[\w-]{32}$/.test(token) && (await loadLinks())[token]) || fail(404, 'This link does not exist');
  if (l.revoked) fail(410, 'This link has been turned off');
  if (l.expires && Date.parse(l.expires) < Date.now()) fail(410, 'This link has expired');
  const cookieName = `sk_link_${token.slice(0, 10)}`;
  const pass = l.password ? createHmac('sha256', process.env.CLERK_SECRET_KEY).update(`${token}:${l.password}`).digest('base64url') : null;
  const unlocked = !l.password || (req.headers.cookie || '').split(/;\s*/).includes(`${cookieName}=${pass}`);
  const saved = () => saveLinks();

  if (action === 'info') {
    if (unlocked) {
      count('linkOpens');
      l.views++;
      l.lastOpened = new Date().toISOString();
      saved();
    }
    // A password-protected link shows nothing about what it holds until it's unlocked
    if (!unlocked)
      return json(res, { name: 'Protected link', locked: true, sharedBy: l.createdBy, expires: l.expires, download: l.download });
    return json(res, { name: l.name, isDir: l.isDir, download: l.download, locked: false, sharedBy: l.createdBy, expires: l.expires });
  }
  if (action === 'unlock' && req.method === 'POST') {
    const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
    const k = `${token}|${ip}`;
    const t = unlockTries.get(k);
    const tries = t && Date.now() - t.since < 15 * 60_000 ? t : { n: 0, since: Date.now() };
    if (tries.n >= 10) fail(429, 'Too many wrong passwords. Try again in 15 minutes.');
    if (!l.password || !passwordOk((await jsonBody(req)).password || '', l.password)) {
      unlockTries.set(k, { ...tries, n: tries.n + 1 });
      fail(403, 'Wrong password');
    }
    unlockTries.delete(k);
    const secure = /https/.test(req.headers['cf-visitor'] || '') ? '; Secure' : '';
    res.setHeader('set-cookie', `${cookieName}=${pass}; Path=/s/${token}; HttpOnly; SameSite=Lax; Max-Age=${12 * 3600}${secure}`);
    return json(res, { ok: true });
  }
  if (!unlocked) fail(401, 'This link needs a password');

  const cfg = await loadConfig();
  const driveRoot = driveDir(cfg, await loadStatus(), l.drive) || fail(503, 'The drive this is on is offline right now. Try again later.');
  const base = resolve(driveRoot, ...l.dpath.split('/'));
  if (!existsSync(base)) fail(404, 'This item no longer exists');
  const parts = String(url.searchParams.get('path') || '')
    .split('/')
    .filter(Boolean);
  if (parts.some((p) => /[:\x00-\x1f]/.test(p) || p === '..' || HIDDEN.test(p)) || (!l.isDir && parts.length)) fail(400, 'Bad path');
  const target = resolve(base, ...parts);
  if (!inside(base, target)) fail(400, 'Bad path');
  const who = { username: `link by ${l.createdBy}` };
  const transfer = (action, bytes) => logTransfer(req, who, action, { name: 'Share link' }, [l.name, ...parts].join('/'), bytes);

  if (action === 'list') {
    if (!l.isDir) fail(400, 'Not a folder');
    return json(res, await listDir(target));
  }
  if (action === 'thumb') return thumb(res, target);
  if (action === 'preview' && AUDIO_PREVIEW[extname(target).toLowerCase()])
    return stream(req, res, new URLSearchParams(), await previewFile(target));
  if (action === 'preview') return thumb(res, target, 2400); // lighter images, and PSD / TIFF which browsers can't show
  if (action === 'zip') {
    if (!l.download || !l.isDir) fail(403, 'Downloads are turned off for this link');
    l.downloads++;
    saved();
    return zipFolder(res, target, basename(target), transfer);
  }
  if (action === 'file') {
    const q = url.searchParams;
    const inlineOk = SAFE_INLINE.test(MIME[extname(target).toLowerCase()] || '');
    if ((q.has('download') || !inlineOk) && !l.download) fail(403, 'Downloads are turned off for this link');
    if (q.has('download') && !/^bytes=[1-9]/.test(req.headers.range || '')) {
      l.downloads++;
      saved();
    }
    return stream(req, res, q, target, transfer);
  }
  fail(404, 'Not found');
}

// ── /api/tracks: releases (album / EP / single) and their track pages — data/tracks.json ──
// A track points at files in the spaces (current bounce, project folder, stems folder) rather than holding
// them, so playing or opening them still goes through the normal space rights. Releases are open to every
// member unless `members` lists who may see them (owner + admins always can), like boards. People in `listeners`
// can only listen, comment and follow: they can't change the release or its songs.
const TRACK_STATUSES = ['Idea', 'Writing', 'Recording', 'Mixing', 'Mastering', 'Done'];
// A Folder holds loose songs (demos, beats); a Playlist holds no songs of its own, only `items`: songs from other projects
const RELEASE_KINDS = ['Album', 'EP', 'Single', 'Video', 'Photos', 'Folder', 'Playlist']; // Video, Photos: a video or photo set that is its own project
// A song's BMI work-registration sheet (and split sheet): only the song's team sees it, never public pages.
// Identifiers are checked for shape here; shares adding up to 100% is checked in the app (drafts may not yet).
const PROS = ['BMI', 'ASCAP', 'SESAC', 'GMR', 'SOCAN', 'PRS', 'Other', 'None'];
/** A release's usual songwriters (names, PRO, IPIs...), the starting point for each song's BMI sheet. */
const releaseWriters = (list) => cleanBmi({ writers: Array.isArray(list) ? list.filter((w) => String(w?.name ?? '').trim()) : [] }).writers;
function cleanBmi(v) {
  if (v === null) return null;
  const s = (x, max) =>
    String(x ?? '')
      .trim()
      .slice(0, max);
  const digits = (x, what) => {
    const d = s(x, 20).replace(/\D/g, '');
    if (d && !/^\d{9,11}$/.test(d)) fail(400, `${what} IPI numbers are 9 to 11 digits`);
    return d;
  };
  const isrc = s(v?.isrc, 20).toUpperCase().replace(/-/g, '');
  if (isrc && !/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(isrc)) fail(400, 'ISRCs look like US-ABC-26-00001');
  const iswc = s(v?.iswc, 20)
    .toUpperCase()
    .replace(/[^T\d]/g, '');
  if (iswc && !/^T\d{10}$/.test(iswc)) fail(400, 'ISWCs look like T-123.456.789-0');
  const workId = s(v?.workId, 20).replace(/\D/g, '');
  return {
    altTitle: s(v?.altTitle, 120),
    artist: s(v?.artist, 120),
    duration: /^\d{1,2}:\d{2}$/.test(s(v?.duration, 8)) ? s(v.duration, 8) : '',
    isrc,
    iswc: iswc && `T-${iswc.slice(1, 4)}.${iswc.slice(4, 7)}.${iswc.slice(7, 10)}-${iswc.slice(10)}`,
    samples: s(v?.samples, 1000),
    workId,
    registered: v?.registered ? dateOrNull(v.registered) : null,
    writers: (Array.isArray(v?.writers) ? v.writers : []).slice(0, 12).map((w) => ({
      name: s(w?.name, 80),
      pro: PROS.includes(w?.pro) ? w.pro : 'BMI',
      ipi: digits(w?.ipi, 'Writer'),
      share: Math.round(Math.max(0, Math.min(100, Number(w?.share) || 0)) * 100) / 100,
      publisher: s(w?.publisher, 80),
      publisherIpi: digits(w?.publisherIpi, 'Publisher'),
    })),
  };
}

// ── The label side: a release's UPC and readiness; per song explicit flag, registrations, master splits ──
// The composition (songwriters, BMI sheet) and the recording (the master: artist, producers, label) are separate
// rights with separate splits. Master splits are signed off in the app by the members on them; a sign-off holds a
// hash of the splits it agreed to, so changing the splits leaves the old sign-offs visibly out of date.
const REGISTRATIONS = ['mlc', 'soundexchange', 'contentId']; // BMI is on the BMI sheet
const MASTER_ROLES = ['Artist', 'Featured artist', 'Producer', 'Co-producer', 'Engineer', 'Label', 'Other'];
/** UPC-A (12 digits) or EAN-13, with a correct check digit, or '' for none. */
function upcOrEmpty(v) {
  const d = String(v ?? '').replace(/\D/g, '');
  if (!d) return '';
  if (!/^\d{12,13}$/.test(d)) fail(400, 'UPCs are 12 digits (EANs 13)');
  const n = d.padStart(13, '0').split('').map(Number);
  const sum = n.slice(0, 12).reduce((t, x, i) => t + x * (i % 2 ? 3 : 1), 0);
  if ((10 - (sum % 10)) % 10 !== n[12]) fail(400, "That UPC's last digit doesn't check out: look for a typo");
  return d;
}
const cents = (x) => Math.round(Math.max(0, Math.min(100, Number(x) || 0)) * 100) / 100;
const shareSum = (rows = []) => Math.round(rows.reduce((t, r) => t + (Number(r.share) || 0), 0) * 100) / 100;
function cleanMaster(list) {
  const splits = (Array.isArray(list) ? list : [])
    .slice(0, 16)
    .map((x) => ({
      name: String(x?.name ?? '')
        .trim()
        .slice(0, 80),
      role: MASTER_ROLES.includes(x?.role) ? x.role : 'Other',
      share: cents(x?.share),
      member: /^[\w.-]{1,64}$/.test(x?.member || '') ? x.member : '', // their Sanktuary account, if they have one
    }))
    .filter((x) => x.name);
  return { splits, hash: createHash('sha1').update(JSON.stringify(splits)).digest('hex').slice(0, 16) };
}
/** Members on the master split who haven't signed off on the splits as they are now. */
const unsigned = (t) => (t.master?.splits || []).filter((x) => x.member && !signatureOf(t, 'master', x));

// ── Agreements: a song's split sheet (songwriters) and master agreement, one page to print or to sign by link ──
// A sign link is for one person on the sheet as it is now: it carries an HMAC of the song, the sheet, their name and
// the sheet's hash, so editing the shares turns every link off and leaves earlier signatures visibly out of date.
// Signing is never required: nothing waits on it.
const SHEETS = { bmi: (t) => (t.bmi?.writers || []).filter((w) => w.name), master: (t) => t.master?.splits || [] };
const sheetHash = (t, kind) =>
  kind === 'master'
    ? t.master?.hash
    : createHash('sha1')
        .update(JSON.stringify(SHEETS.bmi(t)))
        .digest('hex')
        .slice(0, 16);
const signToken = (t, kind, name) =>
  createHmac('sha256', process.env.CLERK_SECRET_KEY)
    .update(`sign|${t.id}|${kind}|${name}|${sheetHash(t, kind)}`)
    .digest('base64url')
    .slice(0, 24);
/** This person's signature on the sheet as it is now: in the app (members on the master split) or by link. */
const signatureOf = (t, kind, row) => {
  const h = sheetHash(t, kind);
  return ((kind === 'master' ? t.master : t.bmi)?.signoffs || []).find(
    (s) => s.hash === h && (s.party === row.name || (row.member && s.user === row.member)),
  );
};
const signLinks = (t, kind, origin) =>
  SHEETS[kind](t).map((row) => {
    const s = signatureOf(t, kind, row);
    return { name: row.name, url: `${origin}/sign/${t.id}/${kind}/${signToken(t, kind, row.name)}`, signed: s ? s.at : null };
  });

/** The sheet as a printable page; `signer` (a row) adds the form that person signs with. */
function agreementPage(t, r, kind, signer = null) {
  const e = (v) => escAttr(String(v ?? ''));
  const sig = (row) => {
    const s = signatureOf(t, kind, row);
    return s
      ? `Signed by ${e(s.name || `@${s.user}`)}<br><small>${e(new Date(s.at).toLocaleString('en-US', { timeZoneName: 'short' }))}</small>`
      : '';
  };
  const head = (title) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} - ${e(t.title)}</title>
<style>body{font:14px Georgia,serif;margin:24px auto;padding:0 16px;max-width:760px}h1{font-size:22px;margin:0 0 4px}
h2{font-size:15px;margin:18px 0 4px}p{margin:4px 0}table{border-collapse:collapse;width:100%;margin-top:8px}
td,th{border:1px solid #000;padding:6px;text-align:left;vertical-align:top}.sig{width:170px;height:44px}
.note{color:#555;font:12px Arial,sans-serif;border:1px solid #999;padding:8px;margin-top:24px}
form{font:15px Arial,sans-serif;border:2px solid #000;padding:12px;margin-top:24px}input{font:inherit;padding:6px;width:100%;box-sizing:border-box;margin:6px 0}
button{font:inherit;padding:8px 16px}@media print{form{display:none}}</style>`;
  const b = t.bmi || {};
  const body =
    kind === 'bmi'
      ? `${head('Split sheet')}<h1>Split sheet</h1><p><b>Song:</b> ${e(t.title)}${b.altTitle ? ` (${e(b.altTitle)})` : ''}</p>
${b.artist ? `<p><b>Artist:</b> ${e(b.artist)}</p>` : ''}${b.duration ? `<p><b>Duration:</b> ${e(b.duration)}</p>` : ''}
${b.isrc ? `<p><b>ISRC:</b> ${e(b.isrc)}</p>` : ''}${b.iswc ? `<p><b>ISWC:</b> ${e(b.iswc)}</p>` : ''}
<table><tr><th>Writer</th><th>PRO</th><th>IPI/CAE</th><th>Share</th><th>Publisher</th><th>Signature</th></tr>${SHEETS.bmi(t)
          .map(
            (w) =>
              `<tr><td>${e(w.name)}</td><td>${e(w.pro)}</td><td>${e(w.ipi)}</td><td>${w.share}%</td><td>${e(w.publisher || '-')}${
                w.publisherIpi ? `<br><small>IPI ${e(w.publisherIpi)}</small>` : ''
              }</td><td class="sig">${sig(w)}</td></tr>`,
          )
          .join('')}
<tr><th colspan="3">Total</th><th>${shareSum(SHEETS.bmi(t))}%</th><th colspan="2"></th></tr></table>
${b.samples ? `<p style="margin-top:12px"><b>Samples / interpolations:</b> ${e(b.samples)}</p>` : ''}
<p style="margin-top:24px;color:#555">Everyone signing agrees to these writer shares of the composition.</p>`
      : `${head('Master agreement')}<h1>Master Recording &amp; Net Profit Agreement</h1>
<p><b>Recording:</b> "${e(t.title)}"${r.artist ? ` by ${e(r.artist)}` : ''}${r.title ? ` (from ${e(r.title)})` : ''}</p>
<h2>1. Ownership of the master</h2>
<p>${e(
          t.master.splits
            .filter((x) => x.role === 'Label')
            .map((x) => x.name)
            .join(' and ') || 'Sanktuary',
        )} ("the Owner") owns the master recording above and keeps all rights in it, including the copyright in the sound
recording. The other parties do not own the master; they share in its net profits as set out below.</p>
<h2>2. Net profit shares</h2>
<p>Net profits from the recording are paid to the parties in these shares:</p>
<table><tr><th>Name</th><th>Role</th><th>Share of net profits</th><th>Signature</th></tr>${t.master.splits
          .map((x) => `<tr><td>${e(x.name)}</td><td>${e(x.role)}</td><td>${x.share}%</td><td class="sig">${sig(x)}</td></tr>`)
          .join('')}</table>
<h2>3. What "net profits" means</h2>
<p>All money actually received for the recording (streaming, downloads, physical, sync and licensing), less the documented
costs of making and releasing it that the parties agreed to in writing (recording, mixing, mastering, artwork, video,
marketing and distribution). Costs are recovered once, from the recording's income only; nobody owes money out of pocket.</p>
<h2>4. Statements and payment</h2>
<p>The Owner sends every party a statement of income, costs and shares at least every six months, and pays each share within
30 days of the statement. Any party may ask to see the records behind a statement.</p>
<h2>5. Credit</h2>
<p>Each party is credited for their role, as listed above, wherever credits for the recording appear.</p>
<h2>6. Songwriting is separate</h2>
<p>This agreement covers the sound recording only. Songwriting and publishing shares are on the song's split sheet.</p>
<p class="note">Template only, not legal advice. Before relying on it, have a music lawyer review it for your situation
(term, territory, advances, sync approvals and what happens if the recording is sold).</p>`;
  if (!signer) return body;
  const done = signatureOf(t, kind, signer);
  return `${body}<form method="post">${
    done
      ? `<b>Signed.</b> ${e(done.name || signer.name)} signed this on ${e(new Date(done.at).toLocaleString('en-US', { timeZoneName: 'short' }))}. You can print or save this page for your records.`
      : `<b>${e(signer.name)}</b>, type your full legal name to sign. Signing records your name, the time and the shares above.
<input aria-label="Full legal name" name="name" required maxlength="80" autocomplete="name" placeholder="Full name"><button>I agree and sign</button>`
  }</form>`;
}
const SIGN_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'";

/** /sign/<track>/<bmi|master>/<token>: the sheet with a sign form for the one person the link was made for. No account needed. */
async function signPage(req, res, url) {
  res.setHeader('x-robots-tag', 'noindex, nofollow');
  res.setHeader('referrer-policy', 'no-referrer'); // the token is in the URL
  const [, , id, kind, token] = url.pathname.split('/');
  const [cfg, db] = await Promise.all([loadConfig(), loadTracks()]);
  const t = own(db.tracks, id);
  const r = t && !t.deleted && own(db.releases, t.release);
  const row = r && !r.deleted && Object.hasOwn(SHEETS, kind) && SHEETS[kind](t).find((x) => signToken(t, kind, x.name) === token);
  if (!row) fail(410, 'This sign link is out of date: the shares changed since it was made, or the song was removed. Ask for a new link.');
  if (req.method === 'POST') {
    const name = String(new URLSearchParams(await body(req)).get('name') || '')
      .trim()
      .slice(0, 80);
    if (!name) fail(400, 'Type your name to sign');
    if (!signatureOf(t, kind, row)) {
      const at = new Date().toISOString();
      const sheet = kind === 'master' ? t.master : t.bmi;
      sheet.signoffs = [
        ...(sheet.signoffs || []).filter((s) => s.party !== row.name),
        { party: row.name, name, at, hash: sheetHash(t, kind) },
      ];
      const what = kind === 'master' ? 'the master agreement' : 'the split sheet';
      t.history = [{ at, user: name, action: `signed ${what} by link` }, ...t.history].slice(0, 100);
      saveTracks();
      emit('tracks', { release: r.id }, (u) => canSeeRelease({ username: u.username, admin: cfg.admins.includes(u.username) }, r));
    }
    return res.writeHead(303, { location: url.pathname }).end();
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': SIGN_CSP });
  res.end(agreementPage(t, r, kind, row));
}

/** Everything a release needs before it goes to the distributor, and the registrations to do once it's out. */
async function releaseReadiness(db, r) {
  const checks = [];
  // step: which part of the release it belongs to (Studio's guided strip); track: the song to open
  const add = (ok, text, step, t = null, later = false) =>
    checks.push({ ok: !!ok, text, step, song: t && `${t.n}. ${t.title}`, track: t?.id || null, later });
  add(r.artist, 'Artist name', 'artist');
  add(r.date, 'Release date', 'artist');
  add(r.upc, 'UPC (your distributor gives you one)', 'artwork');
  const cover = await releaseFile(r.cover);
  const m =
    cover &&
    (await sharp(cover)
      .metadata()
      .catch(() => null));
  add(
    m && m.width >= 3000 && m.width === m.height,
    !r.cover
      ? 'Cover art, 3000 × 3000 px'
      : m
        ? `Cover art 3000 × 3000 square (this one is ${m.width} × ${m.height})`
        : 'Cover art that can be read',
    'artwork',
  );
  const tracks = Object.values(db.tracks)
    .filter((t) => t.release === r.id && !t.deleted)
    .sort((a, b) => a.n - b.n);
  add(tracks.length, 'At least one song', 'songs');
  const out = !!r.date && r.date <= new Date().toISOString().slice(0, 10);
  for (const t of tracks) {
    const isrc = t.bmi?.isrc;
    const clash = isrc && Object.values(db.tracks).find((o) => o !== t && !o.deleted && o.bmi?.isrc === isrc);
    add(t.bounce, 'Master audio chosen', 'songs', t);
    add(isrc && !clash, clash ? `ISRC ${isrc} is also on "${clash.title}": each recording needs its own` : 'ISRC', 'credits', t);
    add(t.explicit !== undefined && t.explicit !== null, 'Explicit or clean marked', 'credits', t);
    add(t.bmi?.writers?.length && shareSum(t.bmi.writers) === 100, 'Songwriter splits add up to 100% (BMI sheet)', 'splits', t);
    add(t.master?.splits?.length && shareSum(t.master.splits) === 100, 'Master splits add up to 100%', 'splits', t);
    const waiting = unsigned(t);
    add(
      t.master?.splits?.length && !waiting.length,
      waiting.length ? `Master split sign-off from ${waiting.map((x) => x.name).join(', ')}` : 'Master splits signed off',
      'splits',
      t,
    );
    // Once it's out: the registrations that collect money DSP payouts don't include
    add(t.bmi?.workId || t.bmi?.registered, 'Registered with BMI', 'register', t, true);
    add(t.regs?.mlc, 'Registered with The MLC (mechanicals)', 'register', t, true);
    add(t.regs?.soundexchange, 'Registered with SoundExchange (digital radio)', 'register', t, true);
    add(t.regs?.contentId, 'YouTube Content ID set up (through your distributor)', 'register', t, true);
  }
  const now = checks.filter((c) => !c.later);
  return { checks, ready: now.filter((c) => c.ok).length, of: now.length, out };
}

const TRACK_TEXT = { title: 80, bpm: 10, key: 20, credits: 2000, notes: 4000 };
// Work-in-progress links, then where the finished song streams (filled by "Find streaming links", shown publicly)
const TRACK_LINKS = [
  'bandlab',
  'untitled',
  'soundcloud',
  'other',
  'spotify',
  'appleMusic',
  'youtubeMusic',
  'tidal',
  'amazonMusic',
  'deezer',
  'audiomack',
];

// "Find streaming links": one link to the album or single on any platform -> the release's links everywhere, and
// each song's. song.link (Odesli) maps a link across platforms; Spotify's album page lists the songs in order.
// Without a key Odesli allows about 10 lookups a minute, so songs are looked up one at a time in the background
// and whoever asked is told when it's done. Links already typed in are kept when a platform isn't found. The
// member the release is by also gets their artist pages added to their profile, where it has none yet.
const ODESLI = process.env.ODESLI_API_URL || 'https://api.song.link/v1-alpha.1/links';
const ODESLI_PLATFORMS = ['spotify', 'appleMusic', 'youtubeMusic', 'tidal', 'amazonMusic', 'deezer', 'soundcloud', 'audiomack'];
async function odesli(link) {
  const r = await fetch(`${ODESLI}?url=${encodeURIComponent(link)}&userCountry=US`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(r.status === 400 || r.status === 404 ? "song.link doesn't know that link" : `song.link answered ${r.status}`);
  const d = await r.json();
  const links = Object.fromEntries(
    ODESLI_PLATFORMS.map((k) => [k, d.linksByPlatform?.[k]?.url]).filter(([, v]) => /^https:\/\/[^\s"<>]{3,500}$/.test(v || '')),
  );
  const entity = d.entitiesByUniqueId?.[d.entityUniqueId] || {};
  return { links, title: String(entity.title || ''), artist: String(entity.artistName || ''), type: entity.type };
}
const pageText = (u) =>
  fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (Sanktuary)' }, signal: AbortSignal.timeout(15_000) })
    .then((r) => (r.ok ? r.text() : ''))
    .catch(() => '');
/** The songs on a Spotify album, in order, and the artist's page, from the page's music:song / music:musician tags. */
async function spotifyPage(url) {
  const html = await pageText(url);
  return {
    songs: [...new Set([...html.matchAll(/music:song"\s+content="(https:\/\/open\.spotify\.com\/track\/\w+)"/g)].map((m) => m[1]))].slice(
      0,
      40,
    ),
    artist: html.match(/music:musician"\s+content="(https:\/\/open\.spotify\.com\/artist\/\w+)"/)?.[1] || null,
  };
}
/** The main artist's page on the platforms member profiles have: Spotify, Apple Music, SoundCloud, Audiomack. */
async function artistPages(links, spotifyArtist) {
  const pages = { spotify: spotifyArtist };
  pages.soundcloud = links.soundcloud?.match(/^https:\/\/soundcloud\.com\/[\w-]+/)?.[0];
  pages.audiomack = links.audiomack?.match(/^https:\/\/audiomack\.com\/[\w-]+(?=\/(song|album))/)?.[0];
  if (links.appleMusic)
    pages.appleMusic = (await pageText(links.appleMusic)).match(/https:\/\/music\.apple\.com\/\w{2}\/artist\/[\w%.-]+\/\d+/)?.[0];
  return Object.fromEntries(Object.entries(pages).filter(([, v]) => v));
}
/** The member a release is by: its artist (or song.link's) name, first credited, matched to a name or username. */
async function releaseMember(name) {
  const want = slugify(String(name || '').split(/\s*(?:,|&|\+|\bx\b|\band\b|\bfeat\.?|\bft\.?|\bwith\b)\s*/i)[0]);
  if (!want) return null;
  for (const username of await currentMembers()) {
    const p = await readJson(`profiles/${username}.json`, {});
    if (slugify(username) === want || slugify(p.displayName) === want) return username;
  }
  return null;
}
/** Fills the member's empty profile links (Spotify, Apple Music, ...) with their artist pages; their own stay. */
async function linkArtistProfile(r, found, spotifyArtist) {
  const username = await releaseMember(r.artist || found.artist);
  if (!username) return null;
  const pages = await artistPages(found.links, spotifyArtist);
  const profile = await readJson(`profiles/${username}.json`, {});
  const added = Object.keys(pages).filter((k) => !profile[k]);
  if (!added.length) return null;
  for (const k of added) profile[k] = pages[k];
  profile.updated = new Date().toISOString();
  await mkdir(join(DATA, 'profiles'), { recursive: true });
  await saveJson(`profiles/${username}.json`, profile);
  emit('profile', { username, ...profile });
  return { username, added };
}
async function findStreamingLinks(db, r, link, done) {
  const found = await odesli(link);
  r.stores = { ...found.links, ...Object.fromEntries(Object.entries(r.stores || {}).filter(([k]) => k === 'presave' || !found.links[k])) };
  const tracks = Object.values(db.tracks)
    .filter((t) => t.release === r.id && !t.deleted)
    .sort((a, b) => a.n - b.n);
  const setLinks = (t, links) => (t.links = { ...t.links, ...links });
  const page = found.links.spotify ? await spotifyPage(found.links.spotify) : { songs: [], artist: null };
  const profile = await linkArtistProfile(r, found, page.artist).catch(() => null);
  if (found.type === 'song') {
    if (tracks.length === 1) setLinks(tracks[0], found.links);
    return { songs: tracks.length === 1 ? 1 : 0, profile, later: Promise.resolve() };
  }
  const songs = page.songs;
  const later = (async () => {
    let matched = 0;
    for (const [i, url] of songs.entries()) {
      await new Promise((ok) => setTimeout(ok, i ? 7000 : 0)); // stay under song.link's free limit
      const song = await odesli(url).catch(() => null);
      if (!song) continue;
      const name = slugify(song.title.replace(/\s*[([](feat|ft|with|prod)\.?[^)\]]*[)\]]/gi, ''));
      const t = tracks.find((x) => slugify(x.title) === name) || (songs.length === tracks.length ? tracks[i] : null);
      if (t) (setLinks(t, song.links), matched++);
    }
    await done(matched, songs.length);
  })();
  return { songs: songs.length, profile, later };
}
let tracksDb = null;
let tracksSaved = Promise.resolve();
const loadTracks = async () => {
  if (tracksDb) return tracksDb;
  tracksDb = await readJson('tracks.json', { releases: {}, tracks: {} });
  // Reels are Videos now (2026-11-19)
  for (const o of [...Object.values(tracksDb.releases), ...Object.values(tracksDb.tracks)])
    for (const c of o.content || []) if (c.kind === 'Reel') c.kind = 'Video';
  return tracksDb;
};
const saveTracks = () => (tracksSaved = tracksSaved.then(() => saveJson('tracks.json', tracksDb)).catch(console.error));
// A draft (calendar entry, spot, board) is its owner's sandbox: nobody else sees it, admins included, until it goes live
/** A project's owners: whoever made it plus its co-owners. Owners decide who sees it, who edits and who only listens. */
const isReleaseOwner = (user, r) => r.owner === user.username || !!r.owners?.includes(user.username);
const canSeeRelease = (user, r) =>
  !r.deleted &&
  !(r.draft && r.owner !== user.username) &&
  (!r.members || user.admin || isReleaseOwner(user, r) || r.members.includes(user.username));
/** A private project's folder is as private as the project: the project (if any) this member can't see whose folder
 * holds `abs`. With around, also one inside `abs`, since zipping, moving or sharing that folder would take it along. */
function sealedFor(user, space, abs, around = false) {
  if (!user || user.admin || !tracksDb) return null;
  // Old versions, the bin and check-in uploads keep a copy of the path they came from: they're as private as it is
  const k = ownerKey(space, abs).replace(/(^|[|/])\.sk-(?:versions|trash\/[^/]+|checkin-[^/]+)(?:\/|$)/g, '$1');
  const below = k.endsWith('|') ? k : k + '/';
  return (
    Object.values(tracksDb.releases).find(
      (r) =>
        r.members &&
        !r.deleted &&
        r.folderKey &&
        !canSeeRelease(user, r) &&
        (k === r.folderKey || k.startsWith(r.folderKey + '/') || (around && r.folderKey.startsWith(below))),
    ) || null
  );
}
const assertUnsealed = (user, space, abs, around = false) => {
  const r = sealedFor(user, space, abs, around);
  if (r && !sealedFor(user, space, abs)) fail(403, 'A folder in here is private to other people. Open the folders inside it instead.');
  if (r) fail(404, 'Not found');
};
// Who may change a project: admins, its owners and its `editors`. Everyone else who sees it can listen, comment and
// follow. Projects from before 2026-11 have no `everyone: 'listen'`: there, everyone not in `listeners` can edit.
const canEditRelease = (user, r) =>
  user.admin ||
  isReleaseOwner(user, r) ||
  !!r.editors?.includes(user.username) ||
  (r.everyone !== 'listen' && !r.listeners?.includes(user.username));
const editRelease = (user, r) => canEditRelease(user, r) || fail(403, `You can listen to "${r.title}" but not change it`);
const userList = (list) => [...new Set(list.map(String).filter((u) => /^[\w.-]{1,64}$/.test(u)))];
const fileRef = (v) =>
  v === null
    ? null
    : v && typeof v.space === 'string' && typeof v.path === 'string' && !v.path.split('/').includes('..')
      ? { space: v.space.slice(0, 64), path: v.path.slice(0, 500) }
      : fail(400, 'Bad file link');
/** Today as YYYY-MM-DD in the server's own time zone (the home PC's), not UTC, so evening dates don't jump a day. */
const localDate = (d = new Date()) => d.toLocaleDateString('en-CA');
const dateOrNull = (v) => (v === null || v === '' ? null : /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : fail(400, 'Dates look like 2027-06-01'));
// Shot content (clips, reels, videos, photos) for a song or a whole project, each with where it's at and its file in a space
const CONTENT_KINDS = ['Clip', 'Video', 'Visualizer', 'BTS', 'Photos', 'Other']; // 'Reel' is folded into Video
const CONTENT_STEPS = ['To shoot', 'Shot', 'Edited', 'Approved', 'Posted']; // Approved: a project owner's OK
/** A finished render inside a project's folder, made from one of its clips: new Edited footage beside the clip's
 * own item (a new version, never in place of it), on the same song or project as the clip. */
async function attachRender(space, path, from) {
  const db = await loadTracks();
  const r = Object.values(db.releases).find((x) => x.folder?.space === space && path.startsWith(x.folder.path + '/'));
  if (!r) return;
  const songs = Object.values(db.tracks).filter((t) => t.release === r.id);
  const file = { space, path };
  const home =
    [r, ...songs].find((o) => (o.content || []).some((c) => c.file?.space === from.space && c.file?.path === from.path)) ||
    (songs.length === 1 ? songs[0] : r); // footage lives on the song when there's just one
  const list = (home.content ||= []);
  const at = list.findIndex((c) => c.file?.space === from.space && c.file?.path === from.path);
  const item = {
    id: randomUUID().slice(0, 8),
    kind: 'Video',
    title: basename(path, extname(path)).slice(0, 120),
    status: 'Edited',
    file,
    edit: file,
    link: '',
    okBy: null,
    due: null,
  };
  list.splice(at < 0 ? list.length : at + 1, 0, item); // right after the clip it was made from
  saveTracks();
}
const cleanContent = (list) =>
  (Array.isArray(list) ? list : []).slice(0, 200).map((x) => ({
    id: /^[\w-]{1,20}$/.test(x?.id || '') ? x.id : randomUUID().slice(0, 8),
    kind: x?.kind === 'Reel' ? 'Video' : CONTENT_KINDS.includes(x?.kind) ? x.kind : 'Clip',
    title: String(x?.title ?? '')
      .trim()
      .slice(0, 120),
    status: CONTENT_STEPS.includes(x?.status) ? x.status : 'To shoot',
    file: x?.file ? fileRef(x.file) : null,
    edit: x?.edit ? fileRef(x.edit) : null, // the edited cut (required to mark it Edited in the app)
    link: /^https:\/\/\S+$/.test(String(x?.link || '').trim()) ? String(x.link).trim().slice(0, 300) : '', // where it was posted
    okBy: null, // filled in by footageSteps from who gave the OK
    due: x?.due ? dateOrNull(x.due) : null,
  }));

/** Footage moving along: only a project owner (or an admin) gives the OK (Approved), and nothing is posted before it. */
function footageSteps(prev, next, user, r) {
  const owner = user.admin || isReleaseOwner(user, r);
  const was = new Map((prev || []).map((x) => [x.id, x]));
  for (const n of next) {
    const p = was.get(n.id);
    const from = p?.status || 'To shoot';
    if (n.status === 'Approved' && from !== 'Approved' && !owner) fail(403, `Only ${r.title}'s owners can give the OK`);
    if (n.status === 'Posted' && !['Approved', 'Posted'].includes(from) && !owner)
      fail(403, `${n.title || n.kind} needs an owner's OK before it's posted`);
    n.okBy =
      n.status === 'Approved' && from !== 'Approved' ? user.username : ['Approved', 'Posted'].includes(n.status) ? p?.okBy || null : null;
  }
  return next;
}

/** A project's fixed footage folders (Shoots, Edits, Posted), made the first time footage is saved on it. */
async function footageFolders(r, user, cfg) {
  if (!r.folder) return;
  try {
    const space = await releaseSpace(r.folder.space, user, cfg, 'upload');
    const { abs } = locateIn(space, r.folder.path);
    for (const n of FOOTAGE_SUBFOLDERS) {
      const d = join(abs, n);
      if (!existsSync(d)) {
        await mkdir(d, { recursive: true });
        await setOwner(space, d, user);
      }
    }
  } catch {} // no upload rights or the drive is offline: the pickers just open at the project folder
}

async function tracksApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const db = await loadTracks();
  const [, , , what, id] = url.pathname.split('/'); // /api/tracks/<release|track>/<id>
  const me = user.username;
  const changed = (release) => {
    saveTracks();
    emit('tracks', { release: release.id }, (u) =>
      canSeeRelease({ username: u.username, admin: cfg.admins.includes(u.username) }, release),
    );
  };

  // Console songs use the track store without a release folder or release-wide edit rights.
  if (what === 'songs') {
    res.setHeader('Cache-Control', 'private, no-store');
    const song = (t) => t && !t.deleted && t.release === null && Array.isArray(t.credits);
    const matches = (name) => name.replace(/^@/, '').toLowerCase() === me.toLowerCase();
    const edits = (t) => t.credits.some((c) => matches(c.name)) || t.mentions.some(matches);
    const view = (t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      credits: t.credits,
      mentions: t.mentions,
      editable: edits(t),
      publishedBounce: t.publishedBounce,
      assets: (t.assets || []).filter((a) => !a.removed),
      cover: t.cover,
    });
    if (req.method === 'GET' && !id) return json(res, Object.values(db.tracks).filter(song).map(view).reverse());
    const finished = (t) => song(t) && ['Mastered', 'Out'].includes(t.status);
    if (id === 'albums') {
      const albums = (db.albums ??= {});
      const list = () =>
        Object.values(albums).map((a) => ({
          ...a,
          editable: a.owner === me,
          items: a.items.filter((key) => finished(own(db.tracks, key))),
        }));
      if (req.method === 'GET') return json(res, list());
      if (req.method !== 'POST') fail(405, 'Use POST');
      const { id: key, title, items, cover } = await jsonBody(req);
      const old = own(albums, key);
      if (key && old?.owner !== me) fail(403, 'Only the album creator can edit it');
      if (typeof title !== 'string' || !title.trim() || title.length > 80) fail(400, 'Name the album');
      if (
        !Array.isArray(items) ||
        !items.length ||
        new Set(items).size !== items.length ||
        !items.every((k) => finished(own(db.tracks, k)))
      )
        fail(400, 'Choose distinct Mastered or Out songs');
      if (!items.some((k) => db.tracks[k].assets?.some((f) => !f.removed && f.kind === 'Art' && f.id === cover)))
        fail(400, 'Select cover art from an included song');
      const albumId = old?.id || randomUUID();
      albums[albumId] = { id: albumId, owner: me, title: title.trim(), items, cover };
      await saveTracks();
      return json(res, list());
    }
    if (url.pathname.split('/')[5] === 'assets') {
      const t = own(db.tracks, id);
      if (!song(t)) fail(404, 'Song not found');
      const q = url.searchParams;
      const root = join(DATA, 'song-files', id);
      const assets = (t.assets ??= []);
      const file = assets.find((a) => a.id === q.get('file') && !a.removed);
      const result = () => ({ assets: assets.filter((a) => !a.removed), cover: t.cover || '' });
      if (req.method === 'PUT') {
        const name = q.get('name') || '';
        if (!name || name.length > 240 || /[\\/:\x00-\x1f]/.test(name)) fail(400, 'Invalid file name');
        const audio = MEDIA.audio.test(name) || /\.aiff?$/i.test(name);
        if (q.has('bounce') && !audio) fail(415, 'Choose an audio bounce');
        const kind = q.has('bounce')
          ? 'Versions'
          : audio
            ? 'Stems'
            : MEDIA.image.test(name)
              ? 'Art'
              : /\.(txt|md|lrc|rtf|docx?|pdf)$/i.test(name)
                ? 'Lyrics'
                : 'Sessions';
        const ext = extname(name).toLowerCase();
        const key = randomUUID() + (/^\.[a-z0-9]{1,12}$/.test(ext) ? ext : '');
        const target = join(root, key);
        q.delete('replace');
        await mkdir(root, { recursive: true });
        const scope = JSON.stringify([id, user.id, name, kind, q.get('size'), q.get('chunkSize'), q.get('upload')]);
        q.set('upload', createHash('sha256').update(scope).digest('hex').slice(0, 48));
        const finish = async () => {
          if ((await stat(target)).size !== Number(q.get('size'))) fail(400, 'Incomplete upload');
          if (kind === 'Art')
            await sharp(target)
              .metadata()
              .catch(() => fail(415, 'Invalid image'));
          assets.unshift({ id: key, name, kind, by: me, notes: [] });
          await saveTracks();
          return json(res, result());
        };
        return upload(req, res, q, { root, target, finish, status: { drives: [] }, space: {}, need: () => {}, user, staged: true });
      }
      if (!file) fail(404, 'No such file');
      if (req.method === 'GET') {
        q.set('name', file.name);
        if (!['Versions', 'Art'].includes(file.kind)) q.set('download', '');
        return stream(req, res, q, join(root, file.id));
      }
      const input = req.method === 'PATCH' ? await jsonBody(req) : {};
      if (!edits(t)) fail(403, 'Only credited or mentioned members can edit');
      if (file.removed) fail(404, 'File removed');
      if (req.method === 'DELETE') {
        file.removed = true;
        if (t.cover === file.id) t.cover = '';
      } else if (req.method !== 'PATCH') fail(405, 'Use PATCH or DELETE');
      else if (file.kind === 'Art') t.cover = file.id;
      else if (file.kind === 'Versions') {
        const { seconds, text } = input;
        if (!Number.isSafeInteger(seconds) || seconds < 0 || typeof text !== 'string' || !text.trim() || text.length > 1000)
          fail(400, 'Check the time and note');
        const entry = { id: input.noteId || randomUUID(), seconds, text: text.trim(), by: me };
        if (input.noteId) Object.assign(file.notes.find((n) => n.id === input.noteId) || fail(404, 'Note not found'), entry);
        else file.notes.push(entry);
        file.notes.sort((a, b) => a.seconds - b.seconds);
      } else fail(400, 'Select artwork or a version');
      await saveTracks();
      return json(res, result());
    }
    const create = req.method === 'POST' && !id;
    if (!create && !(req.method === 'PATCH' && id)) fail(405, 'Use POST to create or PATCH to edit');
    const input = await jsonBody(req);
    const old = own(db.tracks, id);
    if (!create && !song(old)) fail(404, 'Song not found');
    if (!create && !edits(old)) fail(403, 'Only credited or mentioned members can edit');
    const text = (s) => typeof s === 'string' && s.trim() && s.length <= 80 && !/[\r\n]/.test(s);
    if (!text(input?.title) || !['Idea', 'Recording', 'Mixing', 'Mastered', 'Out'].includes(input.status))
      fail(400, 'Check title and status');
    if (!Array.isArray(input.credits) || !input.credits.length || input.credits.some((c) => !text(c?.name) || !text(c.role)))
      fail(400, 'Each credit needs a name and role');
    if (!Array.isArray(input.mentions) || input.mentions.some((v) => typeof v !== 'string' || !/^@[\w.-]{1,64}$/.test(v)))
      fail(400, 'Use @nicknames for mentions');
    const credits = input.credits.map((c) => ({ name: c.name.trim(), role: c.role.trim() }));
    const mentions = [...new Set(input.mentions)];
    if (create && !edits({ credits, mentions })) fail(400, 'Include your nickname in credits or mentions');
    const t = create ? newTrack(db, { id: null }, input.title, me, 'created the song') : old;
    if (input.status !== 'Out') t.publishedBounce = null;
    else if (t.status !== 'Out' || input.publishLatest) {
      const latest = t.assets?.find((a) => !a.removed && a.kind === 'Versions')?.id || null;
      if (!create && input.publishLatest !== undefined && input.publishLatest !== latest)
        fail(409, 'Versions changed. Reopen the song before publishing.');
      t.publishedBounce = latest;
    }
    Object.assign(t, {
      title: input.title.trim(),
      status: input.status,
      credits,
      mentions,
      updated: new Date().toISOString(),
      updatedBy: me,
    });
    await saveTracks();
    return json(res, view(t));
  }

  if (req.method === 'GET' && !what) {
    const releases = Object.values(db.releases)
      .filter((r) => canSeeRelease(user, r))
      .map(({ folderKey, ...r }) => r); // folderKey: internal (drive id + path)
    const ids = new Set(releases.map((r) => r.id));
    const tracks = Object.values(db.tracks)
      .filter((t) => !t.deleted && ids.has(t.release))
      .map((t) => ({ ...t, following: t.followers.includes(me), followers: t.followers.length }));
    return json(res, { releases, tracks, statuses: TRACK_STATUSES, kinds: RELEASE_KINDS });
  }

  // GET /api/tracks/splits: the Ledger. Every master split you're on (by your account), with your share and whether
  // you've signed off on the split as it is now. Shown even where the release is private to others: it's your share.
  if (req.method === 'GET' && what === 'splits') {
    const rows = Object.values(db.tracks)
      .filter((t) => !t.deleted && db.releases[t.release] && !db.releases[t.release].deleted)
      .flatMap((t) =>
        (t.master?.splits || [])
          .filter((x) => x.member === me)
          .map((x) => ({
            track: t.id,
            title: t.title,
            release: db.releases[t.release].title,
            role: x.role,
            share: x.share,
            total: shareSum(t.master.splits),
            signed: !!signatureOf(t, 'master', x),
            open: canSeeRelease(user, db.releases[t.release]),
          })),
      );
    return json(res, { splits: rows });
  }

  if (what === 'release') {
    if (req.method === 'POST' && !id) {
      const input = await jsonBody(req);
      const title =
        String(input.title || '')
          .trim()
          .slice(0, 80) || fail(400, 'Give the release a title');
      const r = {
        id: randomUUID().slice(0, 10),
        title,
        kind: RELEASE_KINDS.includes(input.kind) ? input.kind : 'Album',
        date: dateOrNull(input.date ?? null),
        // Asked first when a release is made; every song's BMI sheet starts from these
        artist: String(input.artist ?? '')
          .trim()
          .slice(0, 120),
        writers: releaseWriters(input.writers),
        cover: null,
        members: null,
        everyone: 'listen', // the team can listen; the owner hands out "Can edit"
        editors: [],
        owner: me,
        created: new Date().toISOString(),
      };
      // Optional folder: an existing one to read from, or (setup) a new one with Bounces / Stems / Projects / Artwork
      if (input.folder) await linkReleaseFolder(r, input.folder, user, cfg, !!input.setup);
      db.releases[r.id] = r;
      const found = r.folder ? await scanRelease(r, me) : null;
      changed(r);
      return json(res, { ...r, folderKey: undefined, found });
    }
    const r = (own(db.releases, id) && canSeeRelease(user, db.releases[id]) && db.releases[id]) || fail(404, 'No such release');
    if (req.method === 'GET' && url.searchParams.has('ready')) return json(res, await releaseReadiness(db, r));
    if (req.method === 'GET' && url.searchParams.has('campaign')) return json(res, await releaseCampaign(r, user));
    if (req.method !== 'GET') editRelease(user, r);
    if (req.method === 'POST' && url.searchParams.has('scan')) {
      if (!r.folder) fail(400, 'Link the release to a folder first');
      await releaseSpace(r.folder.space, user, cfg); // still allowed to see that folder?
      const found = await scanRelease(r, me);
      changed(r);
      return json(res, found);
    }
    if (req.method === 'POST' && url.searchParams.has('links')) {
      const link = String((await jsonBody(req)).url || '').trim();
      if (!/^https:\/\/[^\s"<>]{3,500}$/.test(link)) fail(400, 'Paste the https:// link to the album or single on any platform');
      const { songs, profile, later } = await findStreamingLinks(db, r, link, async (matched, total) => {
        changed(r);
        await notify(me, `Streaming links found for ${matched} of ${total} songs on "${r.title}"`, {});
      }).catch((e) => fail(400, e.message));
      later.catch(console.error);
      changed(r);
      return json(res, { stores: r.stores, songs, profile });
    }
    if (req.method === 'PATCH') {
      const input = await jsonBody(req);
      if (input.folder !== undefined) {
        if (!isReleaseOwner(user, r) && !user.admin) fail(403, "Only the project's owners or an admin can change its folder");
        if (input.folder === null) r.folder = r.folderKey = null;
        else await linkReleaseFolder(r, input.folder, user, cfg, !!input.setup);
      }
      if (input.title !== undefined) r.title = String(input.title).trim().slice(0, 80) || r.title;
      if (input.kind !== undefined) {
        if (!RELEASE_KINDS.includes(input.kind)) fail(400, 'Bad kind');
        if ((input.kind === 'Playlist') !== (r.kind === 'Playlist')) fail(400, "A playlist can't become a project, or the other way round");
        r.kind = input.kind;
      }
      if (input.items !== undefined)
        r.items = [
          ...new Set((Array.isArray(input.items) ? input.items : []).filter((i) => own(db.tracks, i) && !db.tracks[i].deleted)),
        ].slice(0, 500);
      const wasDate = r.date;
      if (input.date !== undefined) r.date = dateOrNull(input.date);
      if (r.date !== wasDate) await releaseMoved(r, wasDate, me);
      if (input.cover !== undefined) r.cover = fileRef(input.cover);
      if (input.public !== undefined) r.public = !!input.public; // announced on the public Welcome window (title, kind, date)
      if (r.public) giveSlug(db, r);
      if (input.blurb !== undefined) r.blurb = String(input.blurb ?? '').slice(0, 3000);
      if (input.artist !== undefined)
        r.artist = String(input.artist ?? '')
          .trim()
          .slice(0, 120);
      if (input.writers !== undefined) r.writers = releaseWriters(input.writers);
      if (input.content !== undefined) {
        r.content = footageSteps(r.content, cleanContent(input.content), user, r); // shot for the whole project, not one song
        await footageFolders(r, user, cfg);
      }
      if (input.upc !== undefined) r.upc = upcOrEmpty(input.upc);
      if (input.stores !== undefined) {
        const stores = {};
        for (const k of RELEASE_STORES) {
          const v = String(input.stores?.[k] ?? '').trim();
          if (!v) continue;
          if (!/^https:\/\/[^\s"<>]{3,500}$/.test(v)) fail(400, 'Store links must be full https:// links');
          stores[k] = v;
        }
        r.stores = stores;
      }
      if (input.pageUntil !== undefined) r.pageUntil = dateOrNull(input.pageUntil);
      if (input.video !== undefined)
        r.videoId = input.video
          ? youtubeId(input.video) || fail(400, 'Paste a YouTube link (youtube.com/watch?v=... or youtu.be/...)')
          : null;
      if (input.story !== undefined) r.story = input.story ? String(input.story).slice(0, 80) : null; // a Story as its visual world
      if (input.members !== undefined) {
        if (!isReleaseOwner(user, r) && !user.admin) fail(403, "Only the project's owners or an admin can change who sees it");
        r.members = Array.isArray(input.members) ? userList(input.members) : null;
      }
      if (input.owners !== undefined) {
        if (!isReleaseOwner(user, r) && !user.admin) fail(403, "Only the project's owners or an admin can add owners");
        r.owners = Array.isArray(input.owners)
          ? userList(input.owners)
              .filter((u) => u !== r.owner)
              .slice(0, 20)
          : [];
        r.listeners = (r.listeners || []).filter((u) => !r.owners.includes(u));
      }
      if (input.listeners !== undefined) {
        if (!isReleaseOwner(user, r) && !user.admin) fail(403, "Only the project's owners or an admin can change who can edit it");
        r.listeners = Array.isArray(input.listeners)
          ? userList(input.listeners).filter((u) => u !== r.owner && !r.owners?.includes(u))
          : [];
      }
      if (input.editors !== undefined) {
        if (!isReleaseOwner(user, r) && !user.admin) fail(403, "Only the project's owners or an admin can change who can edit it");
        r.editors = Array.isArray(input.editors) ? userList(input.editors).filter((u) => u !== r.owner && !r.owners?.includes(u)) : [];
      }
      const found = input.folder ? await scanRelease(r, me) : null;
      changed(r);
      return json(res, { ...r, folderKey: undefined, found });
    }
    if (req.method === 'DELETE') {
      if (!isReleaseOwner(user, r) && !user.admin) fail(403, "Only the project's owners or an admin can delete it");
      r.deleted = new Date().toISOString(); // kept in the file, just hidden: recoverable
      changed(r);
      return json(res, { ok: true });
    }
  }

  if (what === 'track') {
    if (req.method === 'POST' && !id) {
      const input = await jsonBody(req);
      const r =
        (own(db.releases, input.release) && canSeeRelease(user, db.releases[input.release]) && db.releases[input.release]) ||
        fail(404, 'No such release');
      editRelease(user, r);
      if (r.kind === 'Playlist') fail(400, 'Add songs to a playlist from their own project');
      const t = newTrack(db, r, input.title, me, 'added the track');
      changed(r);
      return json(res, t);
    }
    const t = own(db.tracks, id);
    const r =
      (t && !t.deleted && own(db.releases, t.release) && canSeeRelease(user, db.releases[t.release]) && db.releases[t.release]) ||
      fail(404, 'No such track');
    const sheet = url.searchParams.get('sheet') || url.searchParams.get('signlinks');
    if (req.method === 'GET' && Object.hasOwn(SHEETS, sheet)) {
      if (!SHEETS[sheet](t).length) fail(400, sheet === 'master' ? 'Add the master splits first' : 'Add the songwriters first');
      if (url.searchParams.has('signlinks')) return json(res, signLinks(t, sheet, siteOrigin(req)));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': SIGN_CSP });
      return res.end(agreementPage(t, r, sheet));
    }
    if (req.method === 'POST' && url.searchParams.has('signoff')) {
      // "I agree to these master splits": only the members on the split, only for splits that add up
      if (!t.master?.splits?.some((x) => x.member === me)) fail(403, "You're not on this song's master split");
      if (shareSum(t.master.splits) !== 100) fail(400, 'The master splits need to add up to 100% first');
      const at = new Date().toISOString();
      t.master.signoffs = [...(t.master.signoffs || []).filter((x) => x.user !== me), { user: me, at, hash: t.master.hash }];
      t.history = [{ at, user: me, action: 'signed off on the master splits' }, ...t.history].slice(0, 100);
      changed(r);
      return json(res, { ...t, following: t.followers.includes(me), followers: t.followers.length });
    }
    if (req.method === 'PATCH') {
      const input = await jsonBody(req);
      if (Object.keys(input).some((k) => k !== 'follow')) editRelease(user, r); // listeners can still follow
      const log = (action) => (t.history = [{ at: new Date().toISOString(), user: me, action }, ...t.history].slice(0, 100));
      const news = [];
      for (const [k, max] of Object.entries(TRACK_TEXT)) if (input[k] !== undefined) t[k] = String(input[k] ?? '').slice(0, max);
      if (input.bmi !== undefined) {
        const b = cleanBmi(input.bmi);
        t.bmi = b && { ...b, signoffs: t.bmi?.signoffs || [] }; // like the master's: kept, out of date once the writers change
        log('updated the BMI sheet');
      }
      if (input.content !== undefined) {
        t.content = footageSteps(t.content, cleanContent(input.content), user, r);
        await footageFolders(r, user, cfg);
      }
      if (input.explicit !== undefined) t.explicit = input.explicit === null ? null : !!input.explicit;
      if (input.regs !== undefined)
        t.regs = Object.fromEntries(REGISTRATIONS.map((k) => [k, input.regs?.[k] ? dateOrNull(input.regs[k]) : null]).filter(([, v]) => v));
      if (input.master !== undefined) {
        const next = cleanMaster(input.master);
        if (next.hash !== t.master?.hash) {
          t.master = { ...next, signoffs: t.master?.signoffs || [] }; // old sign-offs stay, marked out of date by the hash
          log('changed the master splits');
        }
      }
      if (input.onPage !== undefined) t.onPage = !!input.onPage; // shown on the release's public page (title, credits, links)
      if (input.previewAt !== undefined)
        // 30 seconds of the bounce from here are public on that page (null: no preview); never the whole bounce
        t.previewAt = input.previewAt === null ? null : Math.max(0, Math.min(3600, Math.round(Number(input.previewAt)) || 0));
      if (input.n !== undefined) t.n = Math.max(1, Math.min(99, Number(input.n) || t.n));
      if (input.deadline !== undefined) {
        t.deadline = dateOrNull(input.deadline);
        t.alerted = null;
        log(t.deadline ? `set the deadline to ${t.deadline}` : 'cleared the deadline');
      }
      if (input.release !== undefined && input.release !== t.release) {
        // Move it to another project (a song starts in New songs and finds its album later); its files stay put
        const to =
          (own(db.releases, input.release) &&
            !db.releases[input.release].deleted &&
            canSeeRelease(user, db.releases[input.release]) &&
            db.releases[input.release]) ||
          fail(404, 'No such project');
        editRelease(user, to);
        if (to.kind === 'Playlist') fail(400, 'Add songs to a playlist with Add to playlist');
        t.release = to.id;
        t.n = Object.values(db.tracks).reduce((m, x) => (x.release === to.id && !x.deleted && x !== t ? Math.max(m, x.n) : m), 0) + 1;
        log(`moved it from ${r.title} to ${to.title}`);
        changed(to);
      }
      if (input.status !== undefined && input.status !== t.status) {
        t.status = TRACK_STATUSES.includes(input.status) ? input.status : fail(400, 'Bad status');
        log(`moved it to ${t.status}`);
        news.push(`${t.title} is now "${t.status}" (${me}).`);
      }
      for (const k of ['bounce', 'project', 'stems'])
        if (input[k] !== undefined) {
          if (k === 'bounce') keepEarlier(t, t.bounce, input[k], me);
          t[k] = fileRef(input[k]);
          log(t[k] ? `set the ${k} to ${t[k].path}` : `removed the ${k}`);
          if (k === 'bounce' && t[k]) news.push(`New bounce of ${t.title}: ${t[k].path.split('/').pop()} (${me}).`);
        }
      if (input.links !== undefined) {
        for (const k of TRACK_LINKS) {
          const v = String(input.links?.[k] ?? '').trim();
          if (v && !/^https:\/\//i.test(v)) fail(400, 'Links must start with https://');
          if (v) t.links[k] = v.slice(0, 300);
          else delete t.links[k];
        }
      }
      if (input.follow !== undefined) t.followers = t.followers.filter((u) => u !== me).concat(input.follow ? [me] : []);
      t.updated = new Date().toISOString();
      t.updatedBy = me;
      changed(r);
      const bounced = input.bounce !== undefined && t.bounce; // a new version goes to everyone on the project
      const told = bounced ? await peopleOn(r, t) : t.followers;
      for (const text of news) for (const u of told) if (u !== me) await notify(u, text, { track: t.id });
      if (input.deadline) await trackDeadlines(); // a deadline set 1-3 days out warns right away
      return json(res, { ...t, following: t.followers.includes(me), followers: t.followers.length });
    }
    if (req.method === 'DELETE') {
      if (!isReleaseOwner(user, r) && !user.admin) fail(403, "Only the project's owners or an admin can remove tracks");
      t.deleted = new Date().toISOString();
      changed(r);
      return json(res, { ok: true });
    }
  }
  fail(404, 'Unknown tracks action');
}

/** Everyone on a project (its owners and members, or every member when it's open to the team) plus the song's
 * followers: who hears about a new version, so the group chat gets the news without anyone posting it. */
async function peopleOn(r, t) {
  const team = r.members
    ? [r.owner, ...(r.owners || []), ...r.members]
    : (await readdir(join(DATA, 'profiles')).catch(() => [])).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5));
  return [...new Set([...team, ...(t?.followers || [])].filter(Boolean))];
}

/** A replaced bounce stays on the song as an earlier take or mix (newest first), so trying versions never loses one
 * and a rescan of the folder doesn't turn old takes back into songs. */
function keepEarlier(t, prev, next, by) {
  if (!prev?.path || (next?.space === prev.space && next?.path === prev.path)) return;
  const rest = (t.earlier || []).filter(
    (e) => !(e.space === prev.space && e.path === prev.path) && !(e.space === next?.space && e.path === next?.path),
  );
  t.earlier = [{ space: prev.space, path: prev.path, at: new Date().toISOString(), by }, ...rest].slice(0, 30);
}

function newTrack(db, r, title, by, action, key = randomUUID().slice(0, 10)) {
  const live = Object.values(db.tracks).filter((t) => t.release === r.id && !t.deleted);
  const n = live.reduce((m, t) => Math.max(m, t.n), 0) + 1;
  const now = new Date().toISOString();
  const t = {
    id: key,
    release: r.id,
    n,
    title:
      String(title || '')
        .trim()
        .slice(0, 80) || `Track ${n}`,
    status: 'Idea',
    bpm: '',
    key: '',
    credits: '',
    notes: '',
    deadline: null,
    bounce: null,
    project: null,
    stems: null,
    links: {},
    followers: [by],
    history: [{ at: now, user: by, action }],
    updated: now,
    updatedBy: by,
  };
  db.tracks[t.id] = t;
  return t;
}

// ── Release folders: the files fill Tracks in ──
// A release can point at a folder in a team space. Scanning it (when it's linked, on "Scan folder", and a few
// seconds after anyone uploads, moves or renames something into it) turns audio files into tracks
// ("03 Summer I Missed You v4.wav" -> track 3 "Summer I Missed You", that file as the current bounce; a v5 later
// becomes the new current bounce and followers hear about it), links project folders and stems whose names match a
// song, reads the BPM from Ableton sets, and uses an image in Artwork as the cover. A scan only fills what's empty
// or what an earlier scan set from inside the folder, so nothing picked by hand is replaced. Personal spaces can't
// be used: "me" is a different folder for every member.
const FOOTAGE_SUBFOLDERS = ['Shoots', 'Edits', 'Posted']; // raw from shoots, edited cuts, what went out
const RELEASE_SUBFOLDERS = ['Bounces', 'Stems', 'Projects', 'Artwork', ...FOOTAGE_SUBFOLDERS];
const BOUNCE_EXT = new Set(['.wav', '.aif', '.aiff', '.flac', '.mp3', '.m4a', '.ogg']);
const LOSSLESS_EXT = new Set(['.wav', '.aif', '.aiff', '.flac']);
const ART_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff', '.psd', '.ai']);
const SONG_NOISE = new Set(
  'master mastered mix mixed mixdown bounce bounced final rough demo wip ref reference project stems stem version v redo redone revised revision fixed updated'.split(
    ' ',
  ),
);
const SONG_VARIANT = /\b(?:instrumental|inst|a ?capp?ella|acc?apella|clean|tv track|radio edit|sped up|slowed)\b/gi;
const SCAN_LIMIT = 4000; // entries walked per scan
const WINDOWS_NAME = /^[^<>:"|?*\\/\x00-\x1f]+$/;

/** "03 - Summer I Missed You (v4) master.wav" -> { key: "summer i missed you", title, n: 3, version: 4, variant } */
function songName(name, isFile = true) {
  let base = isFile ? name.slice(0, name.length - extname(name).length) : name;
  const n = Number(base.match(/^(\d{1,2})(?=[\s._)-])/)?.[1]) || null;
  base = base.replace(/^\d{1,2}[\s._)-]+/, '');
  // "Keep Going master (2).wav" is the server's name for a second upload under the same name: a redo, not a song
  const clash = Number(base.match(/\s\((\d{1,2})\)$/)?.[1]) || 0;
  if (clash) base = base.replace(/\s\(\d{1,2}\)$/, '');
  const spaced = base.replace(/_/g, ' ');
  // "Keep Going take 2" / "mix 3" / "master 2 redo" are versions of Keep Going (but a song called "Take 5" stays
  // itself). Stages run take < mix < master, so any master outranks any mix; within a stage the higher number
  // wins, and a redo beats the one it redoes ("mix 2 redo" over "mix 2").
  const numbered = (re) => Number(spaced.match(re)?.[1]) || 0;
  const v = numbered(/(?:^|[^a-z])v(?:ersion)?[\s._]*(\d{1,3})(?!\d)/i);
  const n2 = (re) => numbered(re) || v;
  const stage = /\bmaster(?:ed)?\b/i.test(spaced)
    ? 3
    : /\b(?:mix(?:ed|down)?|bounce)\b/i.test(spaced)
      ? 2
      : /\b(?:take|alt|attempt)[\s#.-]*\d/i.test(spaced)
        ? 1
        : 0;
  const num =
    [
      0,
      n2(/\b(?:take|alt|attempt)[\s#.-]*(\d{1,3})\b/i),
      n2(/\b(?:mix|bounce)[\s#.-]*(\d{1,3})\b/i),
      n2(/\bmaster(?:ed)?[\s#.-]*(\d{1,3})\b/i),
    ][stage] || v;
  const redo = /\b(?:redo(?:ne)?|revised|revision|fixed|updated)\b/i.test(spaced) ? 0.5 : 0;
  const version = stage * 1000 + num + redo + clash / 100;
  const untaken = spaced.replace(/\b(?:take|alt|attempt|mix|bounce|master(?:ed)?)[\s#.-]*\d{1,3}\b/gi, ' ');
  const plain = /\p{L}/u.test(untaken) ? untaken : spaced;
  const variant = new RegExp(SONG_VARIANT.source, 'i').test(plain);
  const words = plain
    .replace(SONG_VARIANT, ' ')
    .split(/[^\p{L}\p{N}']+/u)
    .filter(Boolean);
  const kept = words.filter((w, i) => {
    const l = w.toLowerCase();
    if (SONG_NOISE.has(l) || /^v\d{1,3}$/.test(l) || /^\d{6,8}$/.test(l)) return false; // noise, v4, 20260924
    return !(/^\d{1,3}$/.test(l) && /^(v|version)$/i.test(words[i - 1] || '')); // the 4 of "version 4"
  });
  return { key: kept.join(' ').toLowerCase(), title: kept.join(' ').slice(0, 80), n, version, variant };
}

/** The BPM an Ableton set was saved at ("" if it can't be read). */
async function alsTempo(file) {
  try {
    if ((await stat(file)).size > 50 * 1024 ** 2) return '';
    const raw = await readFile(file);
    const xml = (raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw, { maxOutputLength: 512 * 1024 ** 2 }) : raw).toString('utf8');
    const v = Number(xml.match(/<Tempo>[\s\S]{0,2000}?<Manual Value="([\d.]+)"/)?.[1]);
    return v > 20 && v < 999 ? String(Math.round(v * 100) / 100) : '';
  } catch {
    return '';
  }
}

/** The member's view of a team space for a release folder: needs `level` rights there. */
async function releaseSpace(spaceId, user, cfg, level = 'view') {
  if (spaceId === 'me') fail(400, 'Use a team space for a release folder (My Space looks different to everyone else)');
  const space = spacesFor(user, cfg, await loadStatus()).find((s) => s.id === spaceId) || fail(404, 'No such space');
  if (!space.online) fail(503, 'Drive offline');
  if (RANK[space.rights] < RANK[level]) fail(403, `You need ${level} rights in ${space.name}`);
  return space;
}

async function linkReleaseFolder(r, ref, user, cfg, setup) {
  const f = fileRef(ref) || fail(400, 'Pick a folder');
  const space = await releaseSpace(f.space, user, cfg, setup ? 'upload' : 'view');
  const { root, abs } = locateIn(space, f.path);
  if (setup) {
    if (abs === root) fail(400, 'Pick a folder inside the space');
    if (f.path.split('/').some((p) => p && (!WINDOWS_NAME.test(p) || /[. ]$/.test(p))))
      fail(400, 'Folder names can\'t use < > : " | ? * or end in a dot');
    await assertUnlocked(space, abs, user.username);
    for (const d of [abs, ...RELEASE_SUBFOLDERS.map((n) => join(abs, n))])
      if (!existsSync(d)) {
        await mkdir(d, { recursive: true });
        await setOwner(space, d, user);
      }
    forgetSizes();
  } else if (!(await stat(abs).catch(() => null))?.isDirectory()) fail(404, 'No such folder');
  r.folder = { space: f.space, path: relative(root, abs).split(sep).join('/') };
  r.folderKey = ownerKey(space, abs);
}

const scanning = new Map(); // release id -> running scan (one at a time per release)
function scanRelease(r, by) {
  const run = (scanning.get(r.id) || Promise.resolve()).then(() => scanReleaseNow(r, by));
  const tail = run.catch(() => {});
  scanning.set(r.id, tail);
  tail.then(() => scanning.get(r.id) === tail && scanning.delete(r.id));
  return run;
}

async function scanReleaseNow(r, by) {
  const found = { added: [], bounces: [], projects: 0, stems: 0, bpm: 0, cover: false, skipped: 0 };
  const cfg = await loadConfig();
  // The folder is read as the server (not as whoever triggered the scan); what members then open from a track
  // still goes through their own space rights.
  const space = spacesFor({ username: '', admin: true }, cfg, await loadStatus()).find((s) => s.id === r.folder?.space);
  if (!space?.online || space.id === 'me') return { ...found, offline: true };
  const { abs: dir } = locateIn(space, r.folder.path);

  const bounces = []; // { rel, name, mtime }
  const projects = []; // { rel, keys: Set, als: [abs] }
  const stems = []; // { rel, key }
  const art = []; // rel
  let walked = 0;
  const walk = async (d, rel, depth, zone) => {
    for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (++walked > SCAN_LIMIT) return;
      if (HIDDEN.test(e.name)) continue;
      const abs = join(d, e.name);
      const r2 = rel ? `${rel}/${e.name}` : e.name;
      const ext = extname(e.name).toLowerCase();
      if (e.isDirectory()) {
        if (/^(samples|backup|ableton project info|shoots|edits|posted|shows|events)$/i.test(e.name)) continue; // footage, show and event folders hold no songs
        const kind = await projectKind(abs, true);
        if (kind) {
          const inner = (await readdir(abs).catch(() => [])).filter((n) => PROJECT_FILES[extname(n).toLowerCase()]);
          const keys = new Set([songName(e.name, false).key, ...inner.map((n) => songName(n).key)].filter(Boolean));
          projects.push({ rel: r2, keys, als: inner.filter((n) => /\.als$/i.test(n)).map((n) => join(abs, n)) });
          continue;
        }
        const isStems = /\bstems?\b/i.test(e.name);
        if (zone === 'stems-list' || (isStems && songName(e.name, false).key)) {
          stems.push({ rel: r2, key: songName(e.name, false).key }); // "Stems/Summer" or "Summer Stems"
          continue;
        }
        const next = isStems
          ? 'stems-list'
          : /^projects?$/i.test(e.name)
            ? 'projects'
            : /^(artwork|art|covers?|visuals?|photos?)$/i.test(e.name)
              ? 'art'
              : zone;
        if (depth < 4) await walk(abs, r2, depth + 1, next);
        continue;
      }
      if (zone === 'stems-list' && ext === '.zip') stems.push({ rel: r2, key: songName(e.name).key });
      else if (zone === 'art' && ART_EXT.has(ext)) art.push(r2);
      else if (zone === 'bounces' && BOUNCE_EXT.has(ext)) {
        const s = await stat(abs).catch(() => null);
        if (s) bounces.push({ rel: r2, name: e.name, mtime: s.mtimeMs });
      }
    }
  };
  await walk(dir, '', 0, 'bounces');
  if (walked > SCAN_LIMIT) found.skipped = walked - SCAN_LIMIT;

  const ref = (rel) => ({ space: r.folder.space, path: [r.folder.path, rel].filter(Boolean).join('/') });
  const fromFolder = (x) => !!x && x.space === r.folder.space && (!r.folder.path || x.path.startsWith(r.folder.path + '/'));
  const songs = new Map(); // key -> { title, n, files }
  for (const b of bounces) {
    const s = songName(b.name);
    if (!s.key) continue;
    const g = songs.get(s.key) || { title: s.title, n: s.n, files: [] };
    g.n ??= s.n;
    g.files.push({ ...b, ...s });
    songs.set(s.key, g);
  }

  const db = await loadTracks();
  const live = () => Object.values(db.tracks).filter((t) => t.release === r.id && !t.deleted);
  const byKey = new Map(live().map((t) => [songName(t.title, false).key, t]));
  // Any song's bounce, whichever project it's in now: a song moved out of New songs keeps its file there, and a
  // rescan must not bring it back as a new track (its newer versions still find it)
  const byBounce = new Map(
    Object.values(db.tracks).flatMap((t) =>
      t.deleted ? [] : [t.bounce, ...(t.earlier || [])].filter(Boolean).map((b) => [`${b.space}|${b.path}`, t]),
    ),
  );
  const now = new Date().toISOString();
  const log = (t, action) => {
    t.history = [{ at: now, user: by, action }, ...t.history].slice(0, 100);
    t.updated = now;
    t.updatedBy = by;
  };
  const news = [];
  const ordered = [...songs.entries()].sort(([, a], [, b]) => (a.n ?? 99) - (b.n ?? 99) || a.title.localeCompare(b.title));
  for (const [key, g] of ordered) {
    // A track whose bounce is one of these files owns the song, whatever its title ("sn_final3.wav" picked for
    // "Summer Nights" keeps getting its newer versions instead of becoming a track called "sn").
    let t = g.files.map((f) => byBounce.get(`${r.folder.space}|${ref(f.rel).path}`)).find(Boolean) || byKey.get(key);
    if (!t) {
      t = newTrack(db, r, g.title, by, 'added it from the release folder');
      if (g.n && !live().some((x) => x !== t && x.n === g.n)) t.n = g.n;
      byKey.set(key, t);
      found.added.push(t.title);
    }
    // Each upload is the song's latest: a file new since the last scan wins over the ones already on the song
    // (unless it's only an instrumental / acapella of it); in a batch of new files the names decide
    const known = (x) => [t.bounce, ...(t.earlier || [])].some((e) => e && e.space === x.space && e.path === x.path);
    const fresh = g.files.filter((f) => !known(ref(f.rel)) && !f.variant);
    const best = (t.bounce && fresh.length ? fresh : g.files).sort(
      (a, b) =>
        a.variant - b.variant ||
        b.version - a.version ||
        b.mtime - a.mtime ||
        LOSSLESS_EXT.has(extname(b.name).toLowerCase()) - LOSSLESS_EXT.has(extname(a.name).toLowerCase()),
    )[0];
    const next = ref(best.rel);
    // The rest of the batch (take 1 when take 3 and mix 2 came in together) stays on the song as earlier takes and
    // mixes, instead of sitting unlinked in the folder
    for (const f of [...g.files].reverse()) {
      const x = ref(f.rel);
      if (known(x) || x.path === next.path) continue;
      t.earlier = [{ space: x.space, path: x.path, at: new Date(f.mtime).toISOString(), by }, ...(t.earlier || [])].slice(0, 30);
    }
    const earlier = (t.earlier || []).some((e) => e.space === next.space && e.path === next.path);
    if ((!t.bounce || fromFolder(t.bounce)) && t.bounce?.path !== next.path && !earlier) {
      const first = !t.bounce;
      keepEarlier(t, t.bounce, next, by);
      t.bounce = next;
      log(t, `set the bounce to ${next.path} (from the release folder)`);
      found.bounces.push(best.name);
      if (!first) news.push([t, `New bounce of ${t.title}: ${best.name} (${by}).`]);
    }
  }
  for (const t of live()) {
    const key = songName(t.title, false).key;
    if (!key) continue;
    const p = projects.find((x) => x.keys.has(key));
    if (p && !t.project) {
      t.project = ref(p.rel);
      log(t, `linked the project ${p.rel.split('/').pop()}`);
      found.projects++;
    }
    if (p && !t.bpm && p.als.length) {
      const set = p.als.find((f) => songName(basename(f)).key === key) || p.als[0];
      const bpm = await alsTempo(set);
      if (bpm) {
        t.bpm = bpm;
        log(t, `read ${bpm} BPM from ${basename(set)}`);
        found.bpm++;
      }
    }
    const s = stems.find((x) => x.key === key);
    if (s && !t.stems) {
      t.stems = ref(s.rel);
      log(t, `linked the stems ${s.rel.split('/').pop()}`);
      found.stems++;
    }
  }
  if (!r.cover && art.length) {
    r.cover = ref(art.find((a) => /cover|front|final/i.test(a.split('/').pop())) || art[0]);
    found.cover = true;
  }
  const any = found.added.length || found.bounces.length || found.projects || found.stems || found.bpm || found.cover;
  if (any) {
    saveTracks();
    emit('tracks', { release: r.id }, (u) => canSeeRelease({ username: u.username, admin: cfg.admins.includes(u.username) }, r));
  }
  for (const [t, text] of news) for (const u of await peopleOn(r, t)) if (u !== by) await notify(u, text, { track: t.id });
  return found;
}

/** After an upload / move / rename: if it landed in a release's folder, rescan that release (debounced, so a
 * folder of 40 files is one scan). Runs in the background; the upload has already answered. */
const autoScans = new Map(); // release id -> timer
async function autoScan(space, abs, by) {
  if (space.id === 'me') return;
  const k = ownerKey(space, abs);
  for (const r of Object.values((await loadTracks()).releases)) {
    if (r.deleted || !r.folderKey || !(k + '/').startsWith(r.folderKey + '/')) continue;
    clearTimeout(autoScans.get(r.id));
    autoScans.set(
      r.id,
      setTimeout(() => {
        autoScans.delete(r.id);
        scanRelease(r, by).catch(console.error);
      }, AUTO_SCAN_MS).unref(),
    );
  }
}
const AUTO_SCAN_MS = Number(process.env.AUTO_SCAN_MS || 3000);

// ── /api/opportunities: grants, calls, gigs and jobs posted for the team — data/opportunities.json ──
// Most Wanted asks live here too (wanted: true): a member posts something they need from the team (a 35mm shoot, a
// mix check, a garment graphic, a 15-second reel) with a deadline and what they give back. One person claims it
// (first come), hands in a file through Team Files, and the poster accepts it. Every accepted job counts on the
// claimer's track record. What they give back is plain text (credit, a trade, a fee): nothing goes to the Ledger.
// Any member posts one (link, deadline, amount, who it's for, what it asks for); everyone is told. Each member
// marks their own status (interested / applying / applied / not for me) and sees who else is going for it.
// Interested and applying members are reminded 7 days and 1 day before the deadline; deadlines show on the calendar.
const OPP_FIELDS = ['Music', 'Visual art', 'Film & video', 'Photography', 'Writing', 'Design & fashion', 'Tech', 'Any'];
const OPP_KINDS = ['Grant', 'Residency', 'Open call', 'Competition', 'Gig', 'Job', 'Other'];
const OPP_STATUSES = ['interested', 'applying', 'applied', 'no'];
const OPP_TEXT = { title: 120, org: 120, amount: 60, notes: 4000 };
const MN_STARTER = [
  [
    'Minnesota State Arts Board',
    'State of Minnesota',
    'https://www.arts.state.mn.us',
    ['Any'],
    'State grants for individual artists and arts projects across Minnesota.',
  ],
  [
    'Metropolitan Regional Arts Council',
    'MRAC (Twin Cities metro)',
    'https://mrac.org',
    ['Any'],
    'Grants for artists and community arts in the seven-county Twin Cities metro.',
  ],
  [
    'McKnight Artist Fellowships',
    'The McKnight Foundation',
    'https://www.mcknight.org',
    ['Music', 'Visual art', 'Writing', 'Photography'],
    'Fellowships for mid-career Minnesota artists, including musicians and visual artists.',
  ],
  [
    'Jerome Foundation',
    'Jerome Foundation',
    'https://www.jeromefdn.org',
    ['Any'],
    'Support for early-career artists in Minnesota and New York City.',
  ],
  [
    'Springboard for the Arts',
    'Springboard for the Arts',
    'https://springboardforthearts.org',
    ['Any'],
    'Artist resources, workshops, and emergency relief funds for Minnesota artists.',
  ],
  [
    'Forecast Public Art',
    'Forecast Public Art',
    'https://forecastpublicart.org',
    ['Visual art', 'Design & fashion'],
    'Grants and support for public art and artists working in public space.',
  ],
];
const GRANT_OUTLINE = [
  'Application checklist:',
  '- Artist statement: what you make and why (the portfolio page has it)',
  '- Project: what you will do, why now, who it is for, what changes because of it',
  '- Timeline: start, milestones, finish (the Timeline can hold them)',
  '- Budget: fees, studio, gear rental, marketing; match what the grant allows',
  '- Work samples: sanktuary.studio/portfolio (Copy portfolio link)',
  '- Bio: short and long versions',
].join('\n');
let oppsDb = null;
let oppsSaved = Promise.resolve();
const loadOpps = async () => (oppsDb ??= await readJson('opportunities.json', { items: {} }));
const saveOpps = () => (oppsSaved = oppsSaved.then(() => saveJson('opportunities.json', oppsDb)).catch(console.error));

async function opportunitiesApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const me = user.username;
  const db = await loadOpps();
  const id = url.pathname.split('/')[3];
  const view = (o) => ({ ...o, mine: o.people[me] || null });
  // Track record: accepted Most Wanted jobs per member (taken-down asks still count once they were accepted)
  const record = () => {
    const n = {};
    for (const o of Object.values(db.items)) if (o.wanted && o.doneAt && o.claimedBy) n[o.claimedBy] = (n[o.claimedBy] || 0) + 1;
    return n;
  };
  const changed = () => {
    saveOpps();
    emit('opportunities', {}, () => true);
  };
  const apply = (o, input) => {
    for (const [k, max] of Object.entries(OPP_TEXT))
      if (input[k] !== undefined)
        o[k] = String(input[k] ?? '')
          .trim()
          .slice(0, max);
    if (input.link !== undefined) {
      const v = String(input.link || '').trim();
      o.link = !v ? '' : /^https:\/\/\S+$/i.test(v) && v.length <= 500 ? v : fail(400, 'The link must start with https://');
    }
    if (input.deadline !== undefined) {
      o.deadline = dateOrNull(input.deadline);
      o.reminded = {};
    }
    if (input.kind !== undefined && !o.wanted) o.kind = OPP_KINDS.includes(input.kind) ? input.kind : fail(400, 'Bad kind');
    if (input.fields !== undefined)
      o.fields = [...new Set((Array.isArray(input.fields) ? input.fields : []).filter((f) => OPP_FIELDS.includes(f)))];
  };

  if (req.method === 'GET' && !id)
    return json(res, {
      items: Object.values(db.items)
        .filter((o) => !o.archived)
        .map(view),
      fields: OPP_FIELDS,
      kinds: OPP_KINDS,
      record: record(),
    });

  if (req.method === 'POST' && !id && url.searchParams.has('starter')) {
    // Admins: the Minnesota funders worth knowing, once each (no deadlines: they change every year)
    if (!user.admin) fail(403, 'Administrators only');
    const have = new Set(Object.values(db.items).map((o) => o.link)); // taken-down ones too: they stay down
    let added = 0;
    for (const [title, org, link, fields, what] of MN_STARTER) {
      if (have.has(link)) continue;
      const o = {
        id: randomUUID().slice(0, 10),
        title,
        org,
        amount: '',
        link,
        deadline: null,
        kind: 'Grant',
        fields,
        people: {},
        by: me,
        created: new Date().toISOString(),
      };
      o.notes = `${what}\nCheck their site for this year's programs and deadlines, then set the deadline here so the team gets reminders.\n\n${GRANT_OUTLINE}`;
      db.items[o.id] = o;
      added++;
    }
    if (added) changed();
    return json(res, { added });
  }
  if (req.method === 'POST' && !id) {
    const input = await jsonBody(req);
    const o = {
      id: randomUUID().slice(0, 10),
      title: '',
      org: '',
      amount: '',
      notes: '',
      link: '',
      deadline: null,
      kind: 'Grant',
      fields: [],
      people: {},
      by: me,
      created: new Date().toISOString(),
    };
    if (input.wanted === true)
      Object.assign(o, { wanted: true, kind: 'Most Wanted', claimedBy: null, claimedAt: null, handIn: null, handInNote: '', doneAt: null });
    apply(o, input);
    if (!o.title) fail(400, o.wanted ? 'Say what you need' : 'Give it a name');
    db.items[o.id] = o;
    changed();
    // Tell the team (everyone but whoever posted it)
    const text = o.wanted
      ? `Most Wanted: ${me} needs ${o.title}${o.deadline ? ` by ${o.deadline}` : ''}${o.amount ? ` (in return: ${o.amount})` : ''}. Claim it in Operations > Most Wanted.`
      : `New ${o.kind.toLowerCase()}: ${o.title}${o.org ? ` (${o.org})` : ''}${o.deadline ? `, due ${o.deadline}` : ''}. Posted by ${me}.`;
    for (const u of await currentMembers()) if (u !== me) await notify(u, text, { opportunity: o.id });
    return json(res, view(o));
  }

  const o = (own(db.items, id) && !db.items[id].archived && db.items[id]) || fail(404, 'No such opportunity');
  if (req.method === 'PATCH') {
    const input = await jsonBody(req);
    const poster = o.by === me || user.admin;
    if (o.wanted && ['claim', 'unclaim', 'handIn', 'accept', 'sendBack'].some((k) => input[k] !== undefined)) {
      if (o.doneAt) fail(409, 'That job is finished');
      if (input.claim) {
        // First come, first served; you can't claim your own ask
        if (o.by === me) fail(400, "That's your own ask");
        if (o.claimedBy && o.claimedBy !== me) fail(409, `${o.claimedBy} already claimed it`);
        if (!o.claimedBy) {
          Object.assign(o, { claimedBy: me, claimedAt: new Date().toISOString(), reminded: {} });
          await notify(o.by, `${me} claimed your Most Wanted ask: ${o.title}.`, { opportunity: o.id });
        }
      } else if (input.unclaim) {
        if (o.claimedBy !== me && !poster) fail(403, 'Only whoever claimed it (or the poster) can open it again');
        const was = o.claimedBy;
        Object.assign(o, { claimedBy: null, claimedAt: null, handIn: null, handInNote: '' });
        if (was && was !== me) await notify(was, `${me} opened "${o.title}" up again.`, { opportunity: o.id });
        if (was === me && o.by !== me) await notify(o.by, `${me} let go of "${o.title}". It's open again.`, { opportunity: o.id });
      } else if (input.handIn !== undefined) {
        if (o.claimedBy !== me) fail(403, 'Claim it first, then hand in');
        o.handIn = fileRef(input.handIn) || fail(400, 'Add the file you made');
        o.handInNote = String(input.note ?? '')
          .trim()
          .slice(0, 1000);
        await notify(o.by, `${me} handed in "${o.title}". Check it and accept it.`, { opportunity: o.id });
      } else if (input.accept) {
        if (!poster) fail(403, 'Only whoever posted it can accept the work');
        if (!o.handIn) fail(400, 'Nothing has been handed in yet');
        o.doneAt = new Date().toISOString();
        await notify(o.claimedBy, `${me} accepted your work on "${o.title}". It's on your track record.`, { opportunity: o.id });
      } else if (input.sendBack !== undefined) {
        if (!poster) fail(403, 'Only whoever posted it can send it back');
        if (!o.handIn) fail(400, 'Nothing has been handed in yet');
        const why = String(input.sendBack || '')
          .trim()
          .slice(0, 1000);
        Object.assign(o, { handIn: null, handInNote: '' });
        await notify(o.claimedBy, `${me} sent "${o.title}" back${why ? `: ${why}` : '.'}`, { opportunity: o.id });
      }
      changed();
      return json(res, view(o));
    }
    if (o.wanted && input.status !== undefined) fail(400, 'Claim a Most Wanted ask instead');
    // Anyone sets their own status; only whoever posted it (or an admin) edits the details
    if (input.status !== undefined) {
      if (input.status === null) delete o.people[me];
      else o.people[me] = OPP_STATUSES.includes(input.status) ? input.status : fail(400, 'Bad status');
    }
    const edits = Object.keys(input).filter((k) => k !== 'status');
    if (edits.length) {
      if (o.by !== me && !user.admin) fail(403, 'Only whoever posted it or an admin can change the details');
      apply(o, input);
      if (!o.title) fail(400, 'Give it a name');
    }
    changed();
    await opportunityDeadlines(); // marked interested inside the last week: the reminder comes now
    return json(res, view(o));
  }
  if (req.method === 'DELETE') {
    if (o.by !== me && !user.admin) fail(403, 'Only whoever posted it or an admin can take it down');
    o.archived = new Date().toISOString(); // kept in the file, just hidden
    changed();
    return json(res, { ok: true });
  }
  fail(404, 'Unknown opportunities action');
}

// ── /api/verses: Open verses — songs posted with an open slot for another artist to hop on — data/verses.json ──
// Moves the artists' group chat in: a member posts a song (the beat, BPM/key, how long the verse is, a deadline) with
// one or more open slots, and everyone is told. "Hop on" claims a slot so two people don't record the same verse;
// whoever claimed it uploads their take, and the poster picks one, which becomes a song in the Music tracker.
// Nothing here writes splits or the Ledger: that happens later, when the song is published.
const VERSE_TEXT = { title: 80, bpm: 10, key: 20, length: 40, notes: 2000 };
let versesDb = null;
let versesSaved = Promise.resolve();
const loadVerses = async () => (versesDb ??= await readJson('verses.json', { items: {} }));
const saveVerses = () => (versesSaved = versesSaved.then(() => saveJson('verses.json', versesDb)).catch(console.error));

const attempts = new Map();
const boardRoot = join(DATA, 'verse-board');
async function boardApi(req, res, url, posts, id) {
  res.setHeader('cache-control', 'no-store');
  const post = id && own(posts, id);
  if (id && (!post || post.archived)) fail(404, 'Post unavailable');
  if (req.method === 'GET') {
    if (!id)
      return json(res, {
        items: Object.values(posts)
          .filter((p) => !p.archived)
          .reverse()
          .map(({ id, title, by, bpm, key, beat, slots, picked }) => ({ id, title, by, bpm, key, beat, slots, picked })),
      });
    const file = url.pathname.split('/')[5];
    if (!file || (file !== post.beat.path && !post.slots.some((s) => s.take.path === file))) fail(404, 'Audio unavailable');
    return stream(req, res, new URLSearchParams(), join(boardRoot, file));
  }
  if (req.method !== 'POST') fail(405, 'Use POST');
  if (post?.picked) fail(409, 'A take was already picked');
  let data;
  try {
    data = JSON.parse(decodeURIComponent(req.headers['x-verse'] || ''));
  } catch {
    fail(400, 'Missing upload details');
  }
  const field = (key, max = 80) => {
    const s = data?.[key] ?? '';
    if (typeof s !== 'string' || s.length > max || /[\x00-\x1f]/.test(s)) fail(400, 'Check ' + key);
    return s.trim();
  };
  const by = field('by'),
    title = field('title'),
    bpm = field('bpm', 5),
    key = field('key', 20);
  if (!by || (!post && !title) || (bpm && (!/^\d{1,3}(\.\d)?$/.test(bpm) || +bpm <= 0))) fail(400, 'Check name, title and BPM');
  const ext = field('ext', 6);
  const format = own({ '.wav': 'wav', '.flac': 'flac', '.mp3': 'mp3', '.m4a': 'mov', '.aac': 'aac' }, ext);
  if (!format) fail(415, 'Choose an audio file');
  const limit = 25_000_000;
  if (+req.headers['content-length'] > limit) {
    for await (const chunk of req) void chunk;
    fail(413, '25 MB maximum');
  }
  const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
  const now = Date.now(),
    cutoff = now - 3600000;
  for (const [k, t] of attempts) if (t.at(-1) <= cutoff) attempts.delete(k);
  const recent = (attempts.get(ip) || []).filter((t) => t > cutoff);
  if (recent.length >= 5) fail(429, 'Five uploads per hour. Try again later.');
  attempts.set(ip, [...recent, now]);
  const bytes = await body(req, limit, true);
  if (!bytes.length) fail(400, 'Empty audio');
  await mkdir(boardRoot, { recursive: true });
  const path = randomUUID() + ext,
    file = join(boardRoot, path);
  await writeFile(file, bytes);
  try {
    const valid = await new Promise((resolve) => {
      const ff = spawn(
        ffmpegPath,
        ['-nostdin', '-protocol_whitelist', 'file', '-f', format, '-i', file, '-map', '0:a:0', '-t', '1', '-f', 's16le', 'pipe:1'],
        { windowsHide: true, timeout: 15000 },
      );
      let audio = false,
        log = '';
      ff.stdout.on('data', () => (audio = true));
      ff.stderr.on('data', (b) => (log += b));
      ff.on('error', () => resolve(false));
      ff.on('close', (code) => resolve(code === 0 && audio && !/Video:(?!.*attached pic)/.test(log)));
    });
    if (!valid) fail(415, 'Choose playable audio without video');
    if (post?.archived || post?.picked) fail(409, 'Post closed');
    const uid = randomUUID();
    if (post) post.slots.push({ id: uid, by, take: { path } });
    else posts[uid] = { id: uid, title, by, bpm, key, beat: { path }, slots: [], picked: null };
    await saveVerses();
    return json(res, { id: uid });
  } catch (e) {
    await rm(file, { force: true });
    throw e;
  }
}

async function versesApi(req, res, url) {
  const db = await loadVerses();
  const parts = url.pathname.split('/');
  const board = parts[3] === 'board',
    id = parts[board ? 4 : 3];
  const posts = board ? (db.board ??= {}) : db.items;
  if (board && ['GET', 'POST'].includes(req.method)) return boardApi(req, res, url, posts, id);
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const me = user.username;
  if (board && (!id || !['PATCH', 'DELETE'].includes(req.method))) fail(405, 'Invalid action');
  const changed = () => {
    saveVerses();
    emit('verses', {}, () => true);
  };
  const apply = (v, input) => {
    for (const [k, max] of Object.entries(VERSE_TEXT))
      if (input[k] !== undefined)
        v[k] = String(input[k] ?? '')
          .trim()
          .slice(0, max);
    if (input.deadline !== undefined) v.deadline = dateOrNull(input.deadline);
    if (!v.title) fail(400, 'Give the song a name');
  };

  if (req.method === 'GET' && !id)
    return json(res, {
      items: Object.values(db.items)
        .filter((v) => !v.archived)
        .sort((a, b) => b.created.localeCompare(a.created))
        .map((v) => ({ ...v, canPick: v.by === me || user.admin })),
    });

  if (req.method === 'POST' && !id) {
    const input = await jsonBody(req);
    const labels = (Array.isArray(input.slots) && input.slots.length ? input.slots : ['Verse'])
      .map((s) => String(s).trim().slice(0, 40))
      .filter(Boolean)
      .slice(0, 8);
    const v = {
      id: randomUUID().slice(0, 10),
      title: '',
      bpm: '',
      key: '',
      length: '',
      notes: '',
      deadline: null,
      beat: fileRef(input.beat) || fail(400, 'Add the song (the beat or the rough) first'),
      slots: labels.map((label, i) => ({ id: String(i + 1), label, by: null, at: null, take: null })),
      picked: null,
      track: null,
      by: me,
      created: new Date().toISOString(),
    };
    apply(v, input);
    db.items[v.id] = v;
    changed();
    const open = v.slots.map((s) => s.label).join(', ');
    const text = `${me} posted "${v.title}" with an open ${open.toLowerCase()}${v.deadline ? `, due ${v.deadline}` : ''}. Hop on in Music > Open verses.`;
    for (const u of await currentMembers()) if (u !== me) await notify(u, text, { verse: v.id });
    return json(res, v);
  }

  const v = (own(posts, id) && !posts[id].archived && posts[id]) || fail(404, 'No such open verse');
  const mine = board || v.by === me || user.admin;
  if (req.method === 'PATCH') {
    const input = await jsonBody(req);
    if (board && input.promote === undefined) fail(400, 'Choose a take');
    const slotOf = (sid) => v.slots.find((s) => s.id === String(sid)) || fail(404, 'No such slot');
    if (input.promote !== undefined) {
      if (!mine) fail(403, 'Only the poster or an admin can pick a take');
      const slot = slotOf(input.promote);
      if (!slot.take || !slot.by) fail(400, 'No take to pick');
      const tracks = await loadTracks();
      if (v.picked || Object.values(tracks.tracks).some((t) => t.verseId === v.id)) fail(409, 'Already picked');
      const take = slot.take,
        beat = v.beat,
        artist = slot.by;
      const source = async (ref, by, kind) => {
        if (board) {
          const ext = extname(ref.path);
          return { abs: join(boardRoot, ref.path), asset: { id: randomUUID() + ext, name: kind + ext, by, kind, notes: [] } };
        }
        if (!MEDIA.audio.test(ref.path)) fail(415, 'Choose audio');
        const space = await releaseSpace(ref.space, user, cfg);
        const { abs } = locateIn(space, ref.path);
        const submitter = { username: by, admin: cfg.admins.includes(by) };
        if (locateIn(await releaseSpace(ref.space, submitter, cfg), ref.path).abs !== abs) fail(403, 'Use a shared track');
        if (!(await stat(abs).catch(() => null))?.isFile()) fail(404, 'Source audio is missing');
        return { abs, asset: { id: randomUUID() + extname(abs).toLowerCase(), name: basename(abs), by, kind, notes: [] } };
      };
      const files = [await source(take, artist, 'Versions'), await source(beat, v.by, 'Stems')];
      const key = randomUUID().slice(0, 10);
      const dir = join(DATA, 'song-files', key);
      await mkdir(dir, { recursive: true });
      for (const f of files) await cp(f.abs, join(dir, f.asset.id));
      if (v.picked || v.archived || slot.take !== take || v.beat !== beat) fail(409, 'Verse changed. Refresh and try again.');
      const t = newTrack(tracks, { id: null }, v.title, me, 'picked a take', key);
      t.verseId = v.id;
      t.credits = [
        { name: v.by, role: 'Original' },
        { name: artist, role: 'Verse' },
      ];
      t.mentions = board ? ['@' + me] : [];
      t.assets = files.map((f) => f.asset);
      v.picked = slot.id;
      v.track = t.id;
      await saveTracks();
      await saveVerses();
      return json(res, { id: t.id });
    }
    if (input.hop !== undefined) {
      // Claiming is first come, first served: a slot someone already has stays theirs
      const s = slotOf(input.hop);
      if (v.picked) fail(409, 'A take was already picked for this song');
      if (s.by && s.by !== me) fail(409, `${s.by} already hopped on the ${s.label.toLowerCase()}`);
      if (!s.by) {
        Object.assign(s, { by: me, at: new Date().toISOString() });
        if (v.by !== me) await notify(v.by, `${me} hopped on the ${s.label.toLowerCase()} of "${v.title}".`, { verse: v.id });
      }
    } else if (input.drop !== undefined) {
      const s = slotOf(input.drop);
      if (s.by !== me && !mine) fail(403, 'Only whoever hopped on (or the poster) can open the slot again');
      if (v.picked === s.id) fail(409, 'That take was picked');
      Object.assign(s, { by: null, at: null, take: null });
    } else if (input.take !== undefined) {
      const s = slotOf(input.slot);
      if (s.by !== me) fail(403, 'Hop on the slot first, then upload your take');
      s.take = fileRef(input.take);
      if (s.take && v.by !== me) await notify(v.by, `${me} sent a take for the ${s.label.toLowerCase()} of "${v.title}".`, { verse: v.id });
    } else if (input.pick !== undefined) {
      if (v.picked) fail(409, 'Already picked');
      // The poster picks the take that makes the song; the song tracker gets it (the client makes the song first)
      if (!mine) fail(403, 'Only whoever posted it can pick a take');
      const s = slotOf(input.pick);
      if (!s.take) fail(400, 'That slot has no take yet');
      v.picked = s.id;
      v.track = typeof input.track === 'string' ? input.track.slice(0, 40) : null;
      if (s.by !== me) await notify(s.by, `${me} picked your ${s.label.toLowerCase()} for "${v.title}".`, { verse: v.id });
    } else {
      if (!mine) fail(403, 'Only whoever posted it or an admin can change the details');
      apply(v, input);
    }
    changed();
    return json(res, v);
  }
  if (req.method === 'DELETE') {
    if (!mine) fail(403, 'Only whoever posted it or an admin can take it down');
    v.archived = new Date().toISOString(); // kept in the file, just hidden
    changed();
    return json(res, { ok: true });
  }
  fail(404, 'Unknown open verses action');
}

// ── /api/outreach: who we pitch (radio, playlists, press, distribution, pressing, sync, venues, brands) — data/outreach.json ──
// Shared by the team so two people never pitch the same curator twice. Marking one "Pitched" starts a clock: after
// 7 days with no reply, whoever pitched is reminded to follow up.
const OUT_KINDS = [
  'Radio',
  'Playlist',
  'Blog / press',
  'Distribution',
  'Manufacturing',
  'Sync / placement',
  'Venue',
  'Brand / sponsor',
  'Other',
];
const OUT_STATUSES = ['To pitch', 'Pitched', 'Replied', 'Yes', 'No'];
const OUT_TEXT = { name: 100, outlet: 120, email: 200, notes: 2000 };
let outDb = null;
let outSaved = Promise.resolve();
const loadOutreach = async () => (outDb ??= await readJson('outreach.json', { items: {} }));
const saveOutreach = () => (outSaved = outSaved.then(() => saveJson('outreach.json', outDb)).catch(console.error));

async function outreachApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const me = user.username;
  const db = await loadOutreach();
  const id = url.pathname.split('/')[3];
  const changed = () => {
    saveOutreach();
    emit('outreach', {}, () => true);
  };
  const apply = (o, input) => {
    for (const [k, max] of Object.entries(OUT_TEXT))
      if (input[k] !== undefined)
        o[k] = String(input[k] ?? '')
          .trim()
          .slice(0, max);
    if (o.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email)) fail(400, 'That email address looks wrong');
    if (input.link !== undefined) {
      const v = String(input.link || '').trim();
      o.link = !v ? '' : /^https:\/\/\S+$/i.test(v) && v.length <= 500 ? v : fail(400, 'The link must start with https://');
    }
    if (input.kind !== undefined) o.kind = OUT_KINDS.includes(input.kind) ? input.kind : fail(400, 'Bad kind');
    if (input.status !== undefined && input.status !== o.status) {
      o.status = OUT_STATUSES.includes(input.status) ? input.status : fail(400, 'Bad status');
      if (o.status === 'Pitched') Object.assign(o, { pitchedAt: localDate(), pitchedBy: me, reminded: null });
    }
    if (input.pitchedAt !== undefined && o.status === 'Pitched') {
      // logging a pitch sent earlier: the follow-up clock starts from that day
      const d = dateOrNull(input.pitchedAt);
      if (!d || d > localDate()) fail(400, 'Pick the day it was pitched (not in the future)');
      if (d !== o.pitchedAt) Object.assign(o, { pitchedAt: d, reminded: null });
    }
  };

  if (req.method === 'GET' && !id)
    return json(res, { items: Object.values(db.items).filter((o) => !o.deleted), kinds: OUT_KINDS, statuses: OUT_STATUSES });
  if (req.method === 'POST' && !id) {
    const input = await jsonBody(req);
    const o = {
      id: randomUUID().slice(0, 10),
      name: '',
      outlet: '',
      email: '',
      link: '',
      notes: '',
      kind: 'Playlist',
      status: 'To pitch',
      pitchedAt: null,
      pitchedBy: null,
      by: me,
      created: new Date().toISOString(),
    };
    apply(o, input);
    if (!o.name && !o.outlet) fail(400, 'Give it a name or an outlet');
    db.items[o.id] = o;
    changed();
    return json(res, o);
  }
  const o = (own(db.items, id) && !db.items[id].deleted && db.items[id]) || fail(404, 'No such contact');
  if (req.method === 'PATCH') {
    const next = { ...o }; // a refused change leaves the contact as it was
    apply(next, await jsonBody(req));
    if (!next.name && !next.outlet) fail(400, 'Give it a name or an outlet');
    Object.assign(o, next, { updated: new Date().toISOString() });
    changed();
    await outreachFollowUps(); // logged a pitch from over a week ago: the reminder comes now
    return json(res, o);
  }
  if (req.method === 'DELETE') {
    if (o.by !== me && !user.admin) fail(403, 'Only whoever added it or an admin can remove it');
    o.deleted = new Date().toISOString(); // kept in the file, just hidden
    changed();
    return json(res, { ok: true });
  }
  fail(404, 'Unknown outreach action');
}

/** A pitch with no answer after 7 days: whoever sent it is reminded once to follow up. */
async function outreachFollowUps() {
  const db = await loadOutreach();
  const today = localDate();
  for (const o of Object.values(db.items)) {
    if (o.deleted || o.status !== 'Pitched' || !o.pitchedAt || o.reminded === o.pitchedAt || !o.pitchedBy) continue;
    if ((Date.parse(today) - Date.parse(o.pitchedAt)) / 864e5 < 7) continue;
    o.reminded = o.pitchedAt;
    saveOutreach();
    await notify(
      o.pitchedBy,
      `Follow up with ${o.name || o.outlet}${o.outlet && o.name ? ` (${o.outlet})` : ''}: you pitched on ${o.pitchedAt} and there's no reply yet.`,
      {},
    );
  }
}
setInterval(() => outreachFollowUps().catch(console.error), 3.6e6).unref();

/** Deadline reminders: 7 days and 1 day before, to each person interested or applying (not once they've applied).
 * Kept per person, so someone who marks it later still gets the reminder that's due. */
async function opportunityDeadlines() {
  const db = await loadOpps();
  const today = localDate();
  for (const o of Object.values(db.items)) {
    if (o.archived || !o.deadline || o.doneAt) continue;
    const days = Math.round((Date.parse(o.deadline) - Date.parse(today)) / 864e5);
    const stage = days < 0 ? null : days <= 1 ? 'd1' : days <= 7 ? 'd7' : null;
    if (!stage) continue;
    o.reminded ??= {};
    const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
    // A Most Wanted job: whoever claimed it, until they hand it in
    const people = o.wanted ? (o.claimedBy && !o.handIn ? { [o.claimedBy]: 'claimed' } : {}) : o.people;
    for (const [u, st] of Object.entries(people)) {
      const done = o.reminded[u];
      if (
        !['interested', 'applying', 'claimed'].includes(st) ||
        done === `${stage}:${o.deadline}` ||
        (stage === 'd7' && done === `d1:${o.deadline}`)
      )
        continue;
      o.reminded[u] = `${stage}:${o.deadline}`;
      saveOpps();
      const text = o.wanted
        ? `${o.by}'s Most Wanted ask "${o.title}" is due ${when} (${o.deadline}). You claimed it.`
        : `${o.title} is due ${when} (${o.deadline}). You marked it "${st}".`;
      await notify(u, text, { opportunity: o.id });
    }
  }
}
setInterval(() => opportunityDeadlines().catch(console.error), 3.6e6).unref();

/** Deadline reminders: 3 days before and on the day before, to everyone following the track. */
async function trackDeadlines() {
  const db = await loadTracks();
  const today = localDate();
  for (const t of Object.values(db.tracks)) {
    if (t.deleted || !t.deadline || t.status === 'Done' || !db.releases[t.release] || db.releases[t.release].deleted) continue;
    const days = Math.round((Date.parse(t.deadline) - Date.parse(today)) / 864e5);
    const stage = days <= 1 ? 'd1' : days <= 3 ? 'd3' : null;
    if (!stage || t.alerted === `${stage}:${t.deadline}` || (stage === 'd3' && t.alerted === `d1:${t.deadline}`) || days < 0) continue;
    t.alerted = `${stage}:${t.deadline}`;
    const when = days <= 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
    for (const u of t.followers) await notify(u, `${t.title} is due ${when} (${t.deadline}). Status: ${t.status}.`, { track: t.id });
    saveTracks();
  }
}
setInterval(() => trackDeadlines().catch(console.error), 3.6e6).unref();

/** Everything tied to a release (the campaign): its calendar entries, spots and boards, as this member may see them. */
async function releaseCampaign(r, user) {
  const entries = Object.values((await loadTimeline()).items).filter((i) => i.release === r.id && canSeeRelease(user, i));
  const places = new Set(entries.map((i) => i.place).filter(Boolean));
  const spots = Object.values((await loadLocations()).items).filter(
    (l) => (l.release === r.id || places.has(l.id)) && canSeeRelease(user, l),
  );
  const boardIds = new Set(spots.flatMap((l) => l.boards));
  await mkdir(join(DATA, 'boards'), { recursive: true });
  const boards = [];
  for (const e of await readdir(join(DATA, 'boards'), { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const meta = (openBoards.get(e.name) || (await readJson(`boards/${e.name}/board.json`, null)))?.meta;
    if (meta && (meta.release === r.id || boardIds.has(meta.id)) && canSeeBoard(user, meta))
      boards.push({ id: meta.id, name: meta.name, kind: meta.kind || 'canvas', draft: !!meta.draft });
  }
  return {
    entries: entries
      .map((i) => ({ id: i.id, title: i.title, kind: i.kind, start: i.start, status: i.status, place: i.place || null, draft: !!i.draft }))
      .sort((a, b) => a.start.localeCompare(b.start)),
    spots: spots.map((l) => ({ id: l.id, name: l.name, photo: l.photos[0]?.file || null, draft: !!l.draft })),
    boards,
  };
}

/** A release date moved: one notice to everyone on its live calendar entries and following them (not the mover). */
async function releaseMoved(r, was, me) {
  const entries = Object.values((await loadTimeline()).items).filter((i) => i.release === r.id && !i.draft);
  const told = new Set(entries.flatMap((i) => [...i.people, ...i.followers]));
  told.delete(me);
  const { admins } = await loadConfig();
  const when = r.date ? `moved to ${r.date}` : 'has no date now';
  for (const u of told)
    if (canSeeRelease({ username: u, admin: admins.includes(u) }, r))
      await notify(
        u,
        `"${r.title}" ${when}${was ? ` (was ${was})` : ''}, ${me}. Check its shoots and events: ${entries.length} on the calendar.`,
        {
          release: r.id,
        },
      );
}

// ── /api/library: books we recommend, music classics, and our own archive (old and scrapped projects) — data/library.json ──
// Anyone on the team adds an entry with a blurb on why it matters; others co-sign it. Whoever added it or an admin edits or
// removes it. Radio and archive entries can carry one of our own tracks (data/library/<id>.<ext>), played in place.
const LIB_KINDS = ['Book', 'Classic', 'Archive'];
const LIB_AUDIO = new Set(['.mp3', '.m4a', '.wav', '.ogg']); // what browsers play
const LIB_DIR = () => join(DATA, 'library');
const libAudio = (o) => join(LIB_DIR(), o.id + o.audio);
const LIB_TEXT = { title: 120, by: 120, year: 20, blurb: 2000, station: 40 }; // station: the radio's vibe, e.g. Late night
let libDb = null;
let libSaved = Promise.resolve();
const loadLibrary = async () => (libDb ??= await readJson('library.json', { items: {} }));
const saveLibrary = () => (libSaved = libSaved.then(() => saveJson('library.json', libDb)).catch(console.error));

async function libraryApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const me = user.username;
  const db = await loadLibrary();
  const id = url.pathname.split('/')[3];
  const changed = () => {
    saveLibrary();
    emit('library', {}, () => true);
  };
  const apply = (o, input) => {
    for (const [k, max] of Object.entries(LIB_TEXT))
      if (input[k] !== undefined)
        o[k] = String(input[k] ?? '')
          .trim()
          .slice(0, max);
    if (input.link !== undefined) {
      const v = String(input.link || '').trim();
      o.link = !v ? '' : /^https:\/\/\S+$/i.test(v) && v.length <= 500 ? v : fail(400, 'The link must start with https://');
    }
    if (input.kind !== undefined) o.kind = LIB_KINDS.includes(input.kind) ? input.kind : fail(400, 'Bad kind');
    if (!o.title) fail(400, 'Give it a title');
  };

  if (req.method === 'GET' && !id) return json(res, { items: Object.values(db.items).filter((o) => !o.deleted), kinds: LIB_KINDS });
  if (req.method === 'POST' && !id) {
    const o = { id: randomUUID().slice(0, 10), kind: 'Book', title: '', by: '', year: '', blurb: '', link: '', cosigns: [] };
    apply(o, await jsonBody(req));
    Object.assign(o, { addedBy: me, created: new Date().toISOString() });
    db.items[o.id] = o;
    changed();
    return json(res, o);
  }
  const o = (own(db.items, id) && !db.items[id].deleted && db.items[id]) || fail(404, 'No such entry');
  const sub = url.pathname.split('/')[4];
  if (sub === 'audio' && req.method === 'GET') return o.audio ? stream(req, res, url.searchParams, libAudio(o)) : fail(404, 'No track');
  if (sub === 'audio' && req.method === 'PUT') {
    if (o.addedBy !== me && !user.admin) fail(403, 'Only whoever added it or an admin can change its track');
    if (o.kind === 'Book') fail(400, 'Books take a link, not a track');
    const ext = extname(String(url.searchParams.get('name') || '')).toLowerCase();
    if (!LIB_AUDIO.has(ext)) fail(400, 'Upload an MP3, M4A, WAV or OGG');
    await mkdir(LIB_DIR(), { recursive: true });
    const part = join(LIB_DIR(), `${o.id}.part`);
    await pipeline(req, createWriteStream(part, BIG_BUFFER));
    await rename(part, join(LIB_DIR(), o.id + ext)); // a failed upload leaves the old track playing
    Object.assign(o, { audio: ext, audioName: safeName(url.searchParams.get('name')), updated: new Date().toISOString() });
    changed();
    return json(res, o);
  }
  if (req.method === 'PATCH') {
    const input = await jsonBody(req);
    if (input.cosign !== undefined) o.cosigns = o.cosigns.filter((u) => u !== me).concat(input.cosign && o.addedBy !== me ? [me] : []);
    const { cosign, ...edit } = input;
    if (Object.keys(edit).length) {
      if (o.addedBy !== me && !user.admin) fail(403, 'Only whoever added it or an admin can edit it');
      const next = { ...o }; // a refused change leaves the entry as it was
      apply(next, edit);
      Object.assign(o, next, { updated: new Date().toISOString() });
    }
    changed();
    return json(res, o);
  }
  if (req.method === 'DELETE') {
    if (o.addedBy !== me && !user.admin) fail(403, 'Only whoever added it or an admin can remove it');
    o.deleted = new Date().toISOString(); // kept in the file, just hidden
    changed();
    return json(res, { ok: true });
  }
  fail(404, 'Unknown library action');
}

// ── /api/timeline: visual projects and events on one calendar — data/timeline.json ──
// Shoots, artwork, videos, shows, drops... with dates, people, status and a linked folder. Release dates and
// track deadlines from Tracks are merged in (read-only) so there is one timeline for everything.
// Entries are open to every member unless `members` lists who may see them (owner + admins always can).
// A play is any entry with a checklist (`shots`): a shoot's shot list, a show setup, a session recipe, release day...
const TIMELINE_KINDS = ['Shoot', 'Show', 'Session', 'Artwork', 'Video', 'Event', 'Drop', 'Other'];
const TIMELINE_STATUSES = ['Planned', 'In progress', 'Done', 'Cancelled'];
const TIMELINE_TEXT = { title: 100, location: 200, notes: 4000, recap: 1000 }; // recap: how it went, shown to visitors once it's over
let timelineDb = null;
let timelineSaved = Promise.resolve();
const loadTimeline = async () => (timelineDb ??= await readJson('timeline.json', { items: {} }));
const saveTimeline = () => (timelineSaved = timelineSaved.then(() => saveJson('timeline.json', timelineDb)).catch(console.error));
const usernameList = (v) => [...new Set((Array.isArray(v) ? v : []).map(String).filter((u) => /^[\w.-]{1,64}$/.test(u)))].slice(0, 30);

async function timelineApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const db = await loadTimeline();
  const me = user.username;
  const id = url.pathname.split('/')[3];
  const view = (i) => ({ ...i, following: i.followers.includes(me) });
  // An entry can only be tied to a release you can see; a private release's entries get its people (else null)
  // ponytail: copied when tied; people added to the release later don't see older entries until someone re-ties them
  const releasePrivacy = async (id) => {
    const r = own((await loadTracks()).releases, String(id));
    if (!r || r.deleted || !canSeeRelease(user, r)) fail(404, 'No such release');
    return r.members ? usernameList([...r.members, r.owner]) : null;
  };
  const changed = (i) => {
    saveTimeline();
    emit('timeline', { id: i.id }, (u) => canSeeRelease({ username: u.username, admin: cfg.admins.includes(u.username) }, i));
  };

  // Saved plays: a checklist anyone can start a new play from (no dates or people, just the steps)
  if (id === 'templates') {
    db.templates ??= {};
    const tid = url.pathname.split('/')[4];
    if (req.method === 'GET') return json(res, { templates: Object.values(db.templates) });
    if (req.method === 'POST' && !tid) {
      const input = await jsonBody(req);
      const t = {
        id: randomUUID().slice(0, 10),
        name:
          String(input.name ?? '')
            .trim()
            .slice(0, 80) || fail(400, 'Give the template a name'),
        kind: TIMELINE_KINDS.includes(input.kind) ? input.kind : 'Other',
        steps: (Array.isArray(input.steps) ? input.steps : [])
          .map((x) =>
            String(x ?? '')
              .trim()
              .slice(0, 200),
          )
          .filter(Boolean)
          .slice(0, 100),
        by: me,
        created: new Date().toISOString(),
      };
      if (!t.steps.length) fail(400, 'A template needs at least one step');
      db.templates[t.id] = t;
      saveTimeline();
      return json(res, t);
    }
    const t = own(db.templates, String(tid)) || fail(404, 'No such template');
    if (req.method === 'DELETE') {
      if (t.by !== me && !user.admin) fail(403, 'Only who saved it or an admin can remove it');
      delete db.templates[t.id];
      saveTimeline();
      return json(res, { ok: true });
    }
    fail(405, 'Method not allowed');
  }

  if (req.method === 'GET' && !id) {
    const items = Object.values(db.items)
      .filter((i) => canSeeRelease(user, i))
      .map(view);
    // Dates from Tracks: release days and track deadlines, for the releases this member can see
    const tdb = await loadTracks();
    const fromTracks = [];
    for (const r of Object.values(tdb.releases))
      if (canSeeRelease(user, r) && r.date)
        fromTracks.push({
          id: `release-${r.id}`,
          source: 'tracks',
          kind: 'Release',
          title: `${r.title} (${r.kind}) out`,
          start: r.date,
          release: r.id,
        });
    for (const t of Object.values(tdb.tracks)) {
      const r = tdb.releases[t.release];
      if (!t.deleted && t.deadline && r && canSeeRelease(user, r))
        fromTracks.push({
          id: `track-${t.id}`,
          source: 'tracks',
          kind: 'Track due',
          title: `${t.title} due (${t.status})`,
          start: t.deadline,
          release: r.id,
          track: t.id,
          done: t.status === 'Done',
        });
    }
    // Footage due dates (shot content on songs and whole projects) and open-verse deadlines, so the calendar has them too
    for (const r of Object.values(tdb.releases)) {
      if (!canSeeRelease(user, r)) continue;
      const songs = Object.values(tdb.tracks).filter((t) => !t.deleted && t.release === r.id);
      for (const [owner, list] of [[null, r.content], ...songs.map((t) => [t, t.content])])
        for (const c of list || [])
          if (c.due && c.status !== 'Posted')
            fromTracks.push({
              id: `content-${owner?.id || r.id}-${c.id}`,
              source: 'tracks',
              kind: 'Footage due',
              title: `${c.kind}${c.title ? `: ${c.title}` : ''} for ${owner?.title || r.title} (${c.status.toLowerCase()})`,
              start: c.due,
              release: r.id,
              ...(owner ? { track: owner.id } : {}),
            });
    }
    for (const v of Object.values((await loadVerses()).items))
      if (!v.archived && !v.picked && v.deadline)
        fromTracks.push({
          id: `verse-${v.id}`,
          source: 'verses',
          kind: 'Verse due',
          title: `Open verse: ${v.title}`,
          start: v.deadline,
        });
    // Planner cards with a due date (not in a Done column): the task, who it's on, and the release its plan is for
    for (const t of await plannerTasks(user)) fromTracks.push(t);
    // Opportunity deadlines too (read-only here)
    for (const o of Object.values((await loadOpps()).items))
      if (!o.archived && o.deadline)
        fromTracks.push({
          id: `opp-${o.id}`,
          source: 'opportunities',
          kind: 'Deadline',
          title: `${o.title} due (${o.kind})`,
          start: o.deadline,
          done: o.wanted ? !!o.doneAt : o.people[me] === 'applied',
        });
    return json(res, { items: [...items, ...fromTracks], kinds: TIMELINE_KINDS, statuses: TIMELINE_STATUSES });
  }

  const apply = (i, input) => {
    for (const [k, max] of Object.entries(TIMELINE_TEXT)) if (input[k] !== undefined) i[k] = String(input[k] ?? '').slice(0, max);
    if (input.kind !== undefined) i.kind = TIMELINE_KINDS.includes(input.kind) ? input.kind : fail(400, 'Bad kind');
    if (input.status !== undefined) i.status = TIMELINE_STATUSES.includes(input.status) ? input.status : fail(400, 'Bad status');
    if (input.start !== undefined) {
      i.start = dateOrNull(input.start) || fail(400, 'An entry needs a date');
      i.alerted = null;
    }
    if (input.end !== undefined) i.end = dateOrNull(input.end);
    if (input.time !== undefined)
      i.time = !input.time ? '' : /^([01]\d|2[0-3]):[0-5]\d$/.test(input.time) ? input.time : fail(400, 'Times look like 20:00');
    if (i.end && i.end < i.start) fail(400, "The end date can't be before the start");
    if (input.people !== undefined) i.people = usernameList(input.people);
    if (input.folder !== undefined) i.folder = fileRef(input.folder);
    if (input.release !== undefined) i.release = input.release ? String(input.release).slice(0, 20) : null;
    if (input.place !== undefined) i.place = input.place ? String(input.place).slice(0, 20) : null; // a spot in the location library
    // The shot list: each planned shot, ticked when it's captured, with a note (take, card, what to redo)
    if (input.shots !== undefined)
      i.shots = (Array.isArray(input.shots) ? input.shots : []).slice(0, 100).map((x) => ({
        id: /^[\w-]{1,20}$/.test(x?.id || '') ? x.id : randomUUID().slice(0, 8),
        text: String(x?.text ?? '').slice(0, 200),
        got: !!x?.got,
        note: String(x?.note ?? '').slice(0, 300),
        for: /^[\w-]{1,20}$/.test(x?.for || '') ? x.for : null, // the song in the project it's for (null: the whole project)
      }));
    if (input.public !== undefined) i.public = !!input.public; // shown on the public Welcome window
    if (input.draft !== undefined) i.draft = !!input.draft; // only its owner sees it, nobody is told, until it goes live
    if (i.draft) i.public = false;
    if (input.link !== undefined) {
      const v = String(input.link || '').trim();
      if (v && !/^https:\/\//i.test(v)) fail(400, 'Links must start with https://');
      i.link = v.slice(0, 300);
    }
  };

  if (req.method === 'POST' && !id) {
    const input = await jsonBody(req);
    const i = {
      id: randomUUID().slice(0, 10),
      title: '',
      kind: 'Other',
      status: 'Planned',
      start: null,
      end: null,
      time: '',
      people: [me],
      location: '',
      notes: '',
      link: '',
      folder: null,
      release: null,
      place: null,
      members: null,
      owner: me,
      followers: [me],
      created: new Date().toISOString(),
    };
    apply(i, input);
    i.title = i.title.trim() || fail(400, 'Give it a title');
    if (!i.start) fail(400, 'An entry needs a date');
    const m = i.release && (await releasePrivacy(i.release));
    if (m) i.members = m.filter((u) => u !== me);
    db.items[i.id] = i;
    changed(i);
    if (!i.draft)
      for (const u of i.people) if (u !== me) await notify(u, `${me} put you on "${i.title}" (${i.kind}, ${i.start}).`, { timeline: i.id });
    await timelineAlerts();
    return json(res, view(i));
  }

  const i = (own(db.items, id) && canSeeRelease(user, db.items[id]) && db.items[id]) || fail(404, 'No such entry');
  if (req.method === 'PATCH') {
    const input = await jsonBody(req);
    const before = { status: i.status, start: i.start, people: [...i.people], draft: !!i.draft };
    if (input.draft !== undefined && i.owner !== me) fail(403, 'Only whoever made it can keep it as a draft');
    if (input.members !== undefined) {
      if (i.owner !== me && !user.admin) fail(403, 'Only whoever made it or an admin can change who sees it');
      i.members = Array.isArray(input.members) ? usernameList(input.members) : null;
    }
    if (input.follow !== undefined) i.followers = i.followers.filter((u) => u !== me).concat(input.follow ? [me] : []);
    const m = input.release && (await releasePrivacy(input.release)); // checked before anything changes
    apply(i, input);
    if (m) Object.assign(i, { members: m.filter((u) => u !== i.owner), public: false }); // moved onto a private release
    changed(i);
    if (before.draft) before.people = i.draft ? i.people : []; // a draft told nobody: going live tells everyone on it
    const told = new Set(i.draft || before.draft ? [] : [...i.people, ...i.followers].filter((u) => u !== me));
    const news = [];
    if (i.status !== before.status) news.push(`"${i.title}" is now ${i.status} (${me}).`);
    if (i.start !== before.start) news.push(`"${i.title}" moved to ${i.start}${i.end ? ` – ${i.end}` : ''} (${me}).`);
    for (const text of news) for (const u of told) await notify(u, text, { timeline: i.id });
    for (const u of i.people)
      if (!before.people.includes(u) && u !== me && !i.draft)
        await notify(u, `${me} put you on "${i.title}" (${i.kind}, ${i.start}).`, { timeline: i.id });
    await timelineAlerts();
    return json(res, view(i));
  }
  if (req.method === 'DELETE') {
    if (i.owner !== me && !user.admin) fail(403, 'Only whoever made it or an admin can delete it');
    delete db.items[id];
    changed(i);
    return json(res, { ok: true });
  }
  fail(405, 'Not allowed');
}

/** Reminders 3 days before, the day before and on the day, to the people on it and its followers. */
async function timelineAlerts() {
  const db = await loadTimeline();
  const today = localDate();
  for (const i of Object.values(db.items)) {
    if (!i.start || i.draft || ['Done', 'Cancelled'].includes(i.status)) continue;
    const days = Math.round((Date.parse(i.start) - Date.parse(today)) / 864e5);
    const stage = days === 0 ? 'd0' : days === 1 ? 'd1' : days <= 3 && days > 0 ? 'd3' : null;
    if (!stage || i.alerted === `${stage}:${i.start}`) continue;
    if (stage === 'd3' && i.alerted?.endsWith(`:${i.start}`)) continue; // already warned closer in
    i.alerted = `${stage}:${i.start}`;
    const when = days === 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
    for (const u of new Set([...i.people, ...i.followers]))
      await notify(u, `${i.kind}: "${i.title}" is ${when} (${i.start})${i.location ? ` at ${i.location}` : ''}.`, { timeline: i.id });
    saveTimeline();
  }
}
setInterval(() => timelineAlerts().catch(console.error), 3.6e6).unref();

// ── /api/locations: the shoot location library — data/locations.json + data/locations/photos/ ──
// Spots worth shooting at: a pin on the map, why it's interesting, scouting photos (their GPS places the pin),
// and links to the moodboards/plans for it and the calendar shoots booked there (timeline entries with `place`).
// A dropped photo with GPS joins the spot it was taken at (within 150 m) or starts a new one.
// Open to every member unless `members` lists who may see it (owner + admins always can), like boards and entries.
const LOCATION_TEXT = { name: 80, why: 2000, address: 200 };
const NEAR_M = 150;
let locationsDb = null;
let locationsSaved = Promise.resolve();
const loadLocations = async () => (locationsDb ??= await readJson('locations.json', { items: {} }));
const saveLocations = () => (locationsSaved = locationsSaved.then(() => saveJson('locations.json', locationsDb)).catch(console.error));
const LOCATION_PHOTOS = () => join(DATA, 'locations', 'photos');
const metres = (a, b) => {
  const r = Math.PI / 180;
  const x = (b.lng - a.lng) * r * Math.cos(((a.lat + b.lat) / 2) * r);
  return Math.hypot(x, (b.lat - a.lat) * r) * 6371e3;
};
const coord = (v, max) => (v === null || v === '' ? null : Number.isFinite(+v) && Math.abs(+v) <= max ? +v : fail(400, 'Bad coordinates'));

/** GPS position and capture time from a photo's EXIF (a TIFF block, with or without its "Exif\0\0" prefix), or null. */
function exifInfo(buf) {
  if (!buf?.length) return null;
  const t = buf.indexOf('Exif\0\0') === 0 ? 6 : 0;
  try {
    const le = buf.toString('latin1', t, t + 2) === 'II';
    if (!le && buf.toString('latin1', t, t + 2) !== 'MM') return null;
    const u16 = (o) => (le ? buf.readUInt16LE(t + o) : buf.readUInt16BE(t + o));
    const u32 = (o) => (le ? buf.readUInt32LE(t + o) : buf.readUInt32BE(t + o));
    const tags = (ifd) => Object.fromEntries(Array.from({ length: u16(ifd) }, (_, i) => [u16(ifd + 2 + i * 12), ifd + 2 + i * 12]));
    const ifd0 = tags(u32(4));
    const ascii = (e, n) =>
      buf.toString('latin1', t + (n > 4 ? u32(e + 8) : e + 8), t + (n > 4 ? u32(e + 8) : e + 8) + n).replace(/\0.*$/s, '');
    const exif = ifd0[0x8769] && tags(u32(ifd0[0x8769] + 8));
    const when = exif?.[0x9003] && ascii(exif[0x9003], 20).match(/^(\d{4}):(\d\d):(\d\d) (\d\d:\d\d)/);
    const out = { taken: when ? `${when[1]}-${when[2]}-${when[3]}T${when[4]}` : null };
    const gps = ifd0[0x8825] && tags(u32(ifd0[0x8825] + 8));
    if (gps?.[2] && gps[4]) {
      const dms = (e) => [0, 1, 2].reduce((v, k) => v + u32(u32(e + 8) + k * 8) / u32(u32(e + 8) + k * 8 + 4) / 60 ** k, 0);
      const lat = dms(gps[2]) * (gps[1] && ascii(gps[1], 2) === 'S' ? -1 : 1);
      const lng = dms(gps[4]) * (gps[3] && ascii(gps[3], 2) === 'W' ? -1 : 1);
      if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (lat || lng))
        Object.assign(out, { lat: +lat.toFixed(6), lng: +lng.toFixed(6) });
    }
    return out;
  } catch {
    return null; // a truncated or odd EXIF block: treat the photo as having none
  }
}

// ── /api/tiles/<z>/<x>/<y>.png: map tiles for Locations, fetched once from OpenStreetMap and kept on disk ──
// OSM blocks browsers that load its tiles without a Referer (our pages send none cross-origin), and its usage
// policy asks heavy users to identify themselves and cache. So the server fetches with a proper User-Agent,
// keeps each tile for a month and serves the team from that copy. Signed-in members only, so it isn't an open proxy.
const TILE_SOURCE = process.env.TILE_SOURCE || 'https://tile.openstreetmap.org';
const TILE_AGENT = 'SanktuaryOS/1.0 (private team map; https://github.com/brahimaann/sanktuary-OS)';
const TILE_DAYS = 30;
const tileFetches = new Map(); // "z/x/y" -> pending fetch, so a busy map asks OSM once per tile
async function tilesApi(req, res, url) {
  const m = url.pathname.match(/^\/api\/tiles\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})\.png$/);
  const [z, x, y] = m ? m.slice(1).map(Number) : [];
  if (!m || z > 19 || x >= 2 ** z || y >= 2 ** z) throw new HttpError(400, 'Bad tile');
  await currentUser(req, url, await loadConfig());
  const key = `${z}/${x}/${y}`;
  const file = join(DATA, 'tiles', `${z}`, `${x}`, `${y}.png`);
  const fresh = await stat(file).then(
    (s) => Date.now() - s.mtimeMs < TILE_DAYS * 864e5,
    () => false,
  );
  if (!fresh) {
    if (!tileFetches.has(key))
      tileFetches.set(
        key,
        (async () => {
          const r = await fetch(`${TILE_SOURCE}/${key}.png`, {
            headers: { 'user-agent': TILE_AGENT },
            signal: AbortSignal.timeout(15_000),
          });
          if (!r.ok) throw new HttpError(502, `Map tile unavailable (${r.status})`);
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file + '.part', Buffer.from(await r.arrayBuffer()));
          await rename(file + '.part', file);
        })().finally(() => tileFetches.delete(key)),
      );
    // A stale copy beats a broken square if OSM can't be reached right now
    await tileFetches.get(key).catch((err) => {
      if (!existsSync(file)) throw err.status ? err : new HttpError(502, 'Map tile unavailable');
    });
  }
  res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'private, max-age=604800' });
  createReadStream(file).pipe(res);
}

async function locationsApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const db = await loadLocations();
  const me = user.username;
  const [, , , id, sub, file] = url.pathname.split('/'); // /api/locations/<id>[/photos/<photo>] or /api/locations/photos/<file>
  const see = (u) => (l) => canSeeRelease(u, l);
  const changed = (l) => {
    l.updated = new Date().toISOString();
    l.updatedBy = me;
    saveLocations();
    emit('locations', { id: l.id }, (u) => see({ username: u.username, admin: cfg.admins.includes(u.username) })(l));
  };
  const blank = (input = {}) => {
    const l = {
      id: randomUUID().slice(0, 10),
      name: '',
      lat: null,
      lng: null,
      why: '',
      address: '',
      photos: [],
      boards: [],
      owner: me,
      members: null,
      created: new Date().toISOString(),
    };
    apply(l, input);
    l.name = l.name.trim() || `Spot ${Object.keys(db.items).length + 1}`;
    db.items[l.id] = l;
    return l;
  };
  const apply = (l, input) => {
    for (const [k, max] of Object.entries(LOCATION_TEXT)) if (input[k] !== undefined) l[k] = String(input[k] ?? '').slice(0, max);
    if (input.lat !== undefined || input.lng !== undefined) {
      l.lat = coord(input.lat ?? l.lat, 90);
      l.lng = coord(input.lng ?? l.lng, 180);
      if ((l.lat === null) !== (l.lng === null)) fail(400, 'A pin needs both latitude and longitude');
    }
    if (input.draft !== undefined) l.draft = !!input.draft;
    if (input.boards !== undefined)
      l.boards = [...new Set((Array.isArray(input.boards) ? input.boards : []).map(String).filter((b) => /^[\w-]{1,60}$/.test(b)))].slice(
        0,
        30,
      );
  };

  // Photos: anyone who can see a spot can see its photos
  if (id === 'photos' && req.method === 'GET') {
    const name = safeName(sub);
    const l = Object.values(db.items).find((l) => l.photos.some((p) => p.file === name || p.original === name));
    if (!l || !canSeeRelease(user, l)) fail(404, 'No such photo');
    return stream(req, res, url.searchParams, join(LOCATION_PHOTOS(), name));
  }
  // Upload a photo (raw body). ?to=<spot> adds it there; otherwise its GPS finds or starts the spot.
  if (id === 'photos' && req.method === 'PUT') {
    const name = safeName(url.searchParams.get('name'));
    const ext = extname(name).toLowerCase();
    const pid = randomUUID().slice(0, 12);
    await mkdir(LOCATION_PHOTOS(), { recursive: true });
    const original = join(LOCATION_PHOTOS(), `${pid}-original${ext}`);
    await pipeline(req, createWriteStream(original, BIG_BUFFER));
    let info = null;
    let view = null;
    try {
      const img = sharp(original, { animated: false });
      info = exifInfo((await img.metadata()).exif);
      await img
        .rotate()
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toFile(join(LOCATION_PHOTOS(), `${pid}.webp`));
      view = `${pid}.webp`;
    } catch {
      // sharp can't read it (HEIC, RAW...): look for the EXIF block in the file itself and keep the original as the view
      const raw = await readFile(original);
      const at = raw.indexOf('Exif\0\0');
      info = at >= 0 ? exifInfo(raw.subarray(at)) : null;
    }
    const to = url.searchParams.get('to');
    let l = to ? own(db.items, to) : null;
    if (to && (!l || !canSeeRelease(user, l))) fail(404, 'No such spot');
    const gps = info?.lat !== undefined ? { lat: info.lat, lng: info.lng } : null;
    if (!l && gps) l = Object.values(db.items).find((x) => x.lat !== null && canSeeRelease(user, x) && metres(x, gps) <= NEAR_M);
    const made = !l;
    if (!l) l = blank(gps || {});
    else if (gps && l.lat === null) Object.assign(l, gps);
    const photo = {
      id: pid,
      file: view || basename(original),
      original: basename(original),
      name,
      by: me,
      at: new Date().toISOString(),
      taken: info?.taken || null,
      ...gps,
    };
    l.photos.push(photo);
    changed(l);
    if (made) logActivity(user, 'scouted a new spot', { location: l.id, title: l.name });
    return json(res, { location: l.id, made, gps: !!gps, photo });
  }

  if (req.method === 'GET' && !id) {
    const tl = Object.values((await loadTimeline()).items).filter((i) => i.place && canSeeRelease(user, i));
    const boardName = async (b) => {
      const meta = (openBoards.get(b) || (await readJson(`boards/${b}/board.json`, null).catch(() => null)))?.meta;
      return meta && canSeeBoard(user, meta) ? { id: b, name: meta.name, kind: meta.kind || 'canvas' } : null;
    };
    const items = [];
    for (const l of Object.values(db.items).filter(see(user)))
      items.push({
        ...l,
        boards: (await Promise.all(l.boards.map(boardName))).filter(Boolean),
        shoots: tl
          .filter((i) => i.place === l.id)
          .map((i) => ({ id: i.id, title: i.title, kind: i.kind, start: i.start, status: i.status }))
          .sort((a, b) => a.start.localeCompare(b.start)),
      });
    return json(res, { items: items.sort((a, b) => b.updated.localeCompare(a.updated)) });
  }
  if (req.method === 'POST' && !id) {
    const l = blank(await jsonBody(req));
    changed(l);
    logActivity(user, 'scouted a new spot', { location: l.id, title: l.name });
    return json(res, l);
  }

  const l = (own(db.items, id) && canSeeRelease(user, db.items[id]) && db.items[id]) || fail(404, 'No such spot');
  const canManage = l.owner === me || user.admin;
  if (sub === 'photos' && req.method === 'DELETE') {
    const p = l.photos.find((p) => p.id === file) || fail(404, 'No such photo');
    if (p.by !== me && !canManage) fail(403, 'Only whoever added it, the spot’s owner or an admin can remove it');
    l.photos = l.photos.filter((x) => x !== p);
    for (const f of new Set([p.file, p.original])) await rm(join(LOCATION_PHOTOS(), safeName(f)), { force: true });
    changed(l);
    return json(res, { ok: true });
  }
  if (req.method === 'PATCH' && !sub) {
    const input = await jsonBody(req);
    if (input.members !== undefined) {
      if (!canManage) fail(403, 'Only whoever added it or an admin can change who sees it');
      l.members = Array.isArray(input.members) ? usernameList(input.members).filter((u) => u !== l.owner) : null;
    }
    if (input.draft !== undefined && l.owner !== me) fail(403, 'Only whoever added it can keep it as a draft');
    if (input.release !== undefined) {
      const r = input.release && own((await loadTracks()).releases, String(input.release));
      if (input.release && (!r || !canSeeRelease(user, r))) fail(404, 'No such release');
      l.release = r ? r.id : null;
    }
    apply(l, input);
    if (input.name !== undefined && !l.name.trim()) fail(400, 'Give the spot a name');
    changed(l);
    return json(res, l);
  }
  if (req.method === 'DELETE' && !sub) {
    if (!canManage) fail(403, 'Only whoever added it or an admin can delete it');
    for (const p of l.photos)
      for (const f of new Set([p.file, p.original])) await rm(join(LOCATION_PHOTOS(), safeName(f)), { force: true });
    delete db.items[id];
    changed(l);
    return json(res, { ok: true });
  }
  fail(405, 'Not allowed');
}

// ── /api/business: the private business portal — data/business/ ──
// Clients, jobs, invoices and documents, for admins only, and only with:
//   • a real Clerk session token in the Authorization header (the long-lived site cookie isn't enough),
//   • two-step verification switched on for the account (and not skipped this session, when Clerk says so).
// Every request is written to data/business/audit.jsonl. Documents marked "vault" only open when the request
// did not come through the public Cloudflare tunnel (i.e. over Tailscale, or on the PC itself).
const BIZ = () => join(DATA, 'business');
const BIZ_KINDS = {
  clients: { text: { name: 100, company: 100, email: 200, phone: 50, notes: 4000 }, status: ['Lead', 'Active', 'Past'] },
  jobs: { text: { title: 150, notes: 4000 }, status: ['Quote', 'In progress', 'Delivered', 'Paid', 'Cancelled'] },
  invoices: { text: { notes: 2000, billTo: 500, title: 150 }, status: ['Draft', 'Sent', 'Paid', 'Void'] },
  templates: { text: { name: 100, notes: 2000, title: 150 }, status: ['Active'] },
};
// What an invoice is for; each kind has a starter template (below) with its usual lines, brand and terms
const INVOICE_TYPES = ['Talent hosting', 'Music work', 'Event', 'Shop order', 'Photo/video shoot', 'Other'];
// Who an invoice is from: name, logo, colour, contact, how to pay and the small print, per brand
const BRAND_TEXT = { name: 100, address: 500, email: 200, payment: 1000, terms: 1000, logo: 500, color: 7 };
const blankBrand = (id, name) => ({ id, name, address: '', email: '', payment: '', terms: '', logo: '', color: '#000080', cards: true });
const starter = (id, name, type, brand, lines, notes, dueDays = 14) => ({
  id,
  name,
  type,
  brand,
  title: '',
  items: lines.map((desc) => ({ desc, qty: 1, rate: 0 })),
  tax: 0,
  discount: 0,
  dueDays,
  notes,
  status: 'Active',
  client: null,
  created: new Date().toISOString(),
  createdBy: 'sanktuary',
});
const STARTER_TEMPLATES = [
  starter(
    't-hosting',
    'Talent hosting',
    'Talent hosting',
    'mrnd',
    ['Artist hosting / booking fee', 'Travel and lodging'],
    'Thank you for booking with MRND.',
  ),
  starter(
    't-music',
    'Music work',
    'Music work',
    'mrnd',
    ['Production (per beat)', 'Mixing (per song)', 'Mastering (per song)', 'Studio time (per hour)'],
    'Files are delivered once this invoice is paid.',
  ),
  starter(
    't-event',
    'Event',
    'Event',
    'mhotc',
    ['Event hosting and curation', 'Sound and setup', 'Performer fees'],
    'A 50% deposit holds the date; the rest is due on the day.',
    7,
  ),
  starter('t-shop', 'Shop order', 'Shop order', 'main', ['Item', 'Shipping'], 'Ships once paid.', 7),
  starter(
    't-shoot',
    'Photo/video shoot',
    'Photo/video shoot',
    'main',
    ['Shoot (per hour)', 'Editing and retouching (per image)', 'Usage licence'],
    'A 50% deposit books the shoot; the rest is due on delivery.',
  ),
];
/** Subtotal, less the discount, plus tax (a percentage). */
const invoiceTotal = (i) => {
  const net = Math.max(0, i.items.reduce((n, it) => n + it.qty * it.rate, 0) - (i.discount || 0));
  return Math.round(net * (1 + (i.tax || 0) / 100) * 100) / 100;
};
const usd = (n) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const twoStep = new Map(); // clerk user id -> { on, at }
let bizDb = null;
let bizSaved = Promise.resolve();
const loadBiz = async () => {
  bizDb ??= await readJson('business/business.json', { clients: {}, jobs: {}, invoices: {}, docs: {}, nextInvoice: {} });
  // The old single "your details" become the main brand, next to MRND and MHOTC
  bizDb.brands ??= {
    main: { ...blankBrand('main', 'Sanktuary'), ...bizDb.settings, id: 'main' },
    mrnd: blankBrand('mrnd', 'MRND'),
    mhotc: blankBrand('mhotc', 'MHOTC'),
  };
  bizDb.templates ??= Object.fromEntries(STARTER_TEMPLATES.map((t) => [t.id, t]));
  return bizDb;
};
const brandOf = (db, id) => (own(db.brands, id) && !db.brands[id].deleted && db.brands[id]) || db.brands.main;

/** The invoice as a page: printed by admins, and what the client opens from the emailed link. */
function invoiceHtml(i, brand, c, { admin = false, pay = false, thanks = false } = {}) {
  const e = mailEsc;
  const br = (t) => e(t).replace(/\n/g, '<br>');
  const color = /^#[0-9a-f]{6}$/i.test(brand.color) ? brand.color : '#000080';
  const sub = i.items.reduce((n, it) => n + it.qty * it.rate, 0);
  const net = Math.max(0, sub - (i.discount || 0));
  const line = (label, v) => `<div>${label} <span>${v}</span></div>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${e(brand.name)} ${e(i.number)}</title><style>
  body{font:14px/1.45 Georgia,serif;color:#111;max-width:720px;margin:40px auto;padding:0 24px}
  h1{font:700 26px Arial,sans-serif;margin:0;color:${color}} .muted{color:#555} table{width:100%;border-collapse:collapse;margin:24px 0}
  th{border-bottom:2px solid ${color}} th,td{text-align:left;padding:6px 4px} td{border-bottom:1px solid #ccc} td.n,th.n{text-align:right}
  .sums{text-align:right;font-family:Arial,sans-serif} .sums span{display:inline-block;min-width:110px}
  .tot{font:700 18px Arial,sans-serif} .row{display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap}
  .logo{max-height:64px;max-width:200px;display:block;margin-bottom:8px} .pay{margin:20px 0;padding:14px;border:2px solid ${color}}
  .pay button{font:700 15px Arial,sans-serif;background:${color};color:#fff;border:0;padding:10px 18px;cursor:pointer}
  @media print{button,.pay form{display:none}}</style></head><body>
  ${admin ? '<button onclick="print()">Print / Save as PDF</button>' : ''}
  <div class="row"><div>${/^https:\/\//.test(brand.logo) ? `<img class="logo" src="${e(brand.logo)}" alt="">` : ''}<h1>${e(brand.name || 'Invoice')}</h1><div class="muted">${br(brand.address)}${brand.email ? `<br>${e(brand.email)}` : ''}</div></div>
  <div style="text-align:right"><h1>INVOICE</h1><div>${e(i.number)}</div>${i.type && i.type !== 'Other' ? `<div>${e(i.type)}</div>` : ''}<div class="muted">Issued ${e(i.issued || '')}${i.due ? `<br>Due ${e(i.due)}` : ''}</div></div></div>
  <p><b>Bill to</b><br>${br(i.billTo || [c?.name, c?.company, c?.email].filter(Boolean).join('\n'))}</p>
  ${i.title ? `<p><b>For</b><br>${e(i.title)}</p>` : ''}
  <table><tr><th>Description</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Amount</th></tr>
  ${i.items.map((it) => `<tr><td>${e(it.desc)}</td><td class="n">${it.qty}</td><td class="n">${usd(it.rate)}</td><td class="n">${usd(it.qty * it.rate)}</td></tr>`).join('')}
  </table><div class="sums">${i.discount || i.tax ? line('Subtotal', usd(sub)) : ''}${i.discount ? line('Discount', `−${usd(i.discount)}`) : ''}${i.tax ? line(`Tax ${i.tax}%`, usd(net * (i.tax / 100))) : ''}
  <div class="tot">Total <span>${usd(invoiceTotal(i))}</span></div>${i.status === 'Paid' ? `<div class="tot" style="color:#006000">PAID ${e(i.paidOn || '')}</div>` : ''}</div>
  ${thanks && i.status !== 'Paid' ? '<p class="pay">Thank you. Your payment is going through; this page shows PAID once it lands.</p>' : ''}
  ${pay ? `<div class="pay"><form method="post" action="/invoice/${e(i.id)}/${e(i.link)}/pay"><button>Pay ${usd(invoiceTotal(i))} by card</button></form></div>` : ''}
  ${i.status !== 'Paid' && brand.payment ? `<p><b>How to pay</b><br>${br(brand.payment)}</p>` : ''}
  ${i.notes ? `<p class="muted">${br(i.notes)}</p>` : ''}${brand.terms ? `<p class="muted" style="font-size:12px">${br(brand.terms)}</p>` : ''}</body></html>`;
}
const invoiceLink = (req, i) => `${siteOrigin(req)}/invoice/${i.id}/${(i.link ||= randomUUID())}`;
const canPayByCard = (i, brand) => stripeReady() && brand.cards !== false && i.status === 'Sent' && invoiceTotal(i) >= 1;

/** /invoice/<id>/<link>: the client's copy, no account needed; with a card button when Stripe is set up. */
async function invoicePage(req, res, url) {
  res.setHeader('x-robots-tag', 'noindex, nofollow');
  res.setHeader('referrer-policy', 'no-referrer'); // the link is the key
  const [, , id, link, action] = url.pathname.split('/');
  const db = await loadBiz();
  const i = own(db.invoices, id) && db.invoices[id];
  if (!i || i.deleted || !i.link || i.link !== link || i.status === 'Void' || i.status === 'Draft')
    fail(410, 'This invoice link no longer works. Ask the sender for a new one.');
  const brand = brandOf(db, i.brand);
  if (req.method === 'POST' && action === 'pay') {
    if (!canPayByCard(i, brand))
      fail(409, i.status === 'Paid' ? 'This invoice is already paid' : 'Card payment is not open for this invoice');
    const back = `${siteOrigin(req)}/invoice/${i.id}/${i.link}`;
    const session = await stripe('/checkout/sessions', {
      mode: 'payment',
      line_items: {
        0: {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: Math.round(invoiceTotal(i) * 100),
            product_data: { name: `${brand.name} invoice ${i.number}`.slice(0, 200) },
          },
        },
      },
      success_url: `${back}?paid=1`,
      cancel_url: back,
      metadata: { invoice: i.id },
    });
    return res.writeHead(303, { location: session.url }).end();
  }
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy':
      "default-src 'none'; style-src 'unsafe-inline'; img-src https:; form-action 'self' https://checkout.stripe.com; frame-ancestors 'none'",
  });
  res.end(
    invoiceHtml(i, brand, own(db.clients, i.client) && db.clients[i.client], {
      pay: canPayByCard(i, brand),
      thanks: url.searchParams.has('paid'),
    }),
  );
}

/** Called from the Stripe webhook when an invoice is paid by card. */
async function invoicePaid(s) {
  const db = await loadBiz();
  const i = own(db.invoices, s.metadata.invoice) && db.invoices[s.metadata.invoice];
  if (!i || i.status === 'Paid' || s.payment_status !== 'paid') return;
  Object.assign(i, { status: 'Paid', paidOn: localDate(), paidVia: 'card', updated: new Date().toISOString() });
  saveBiz();
  for (const a of (await loadConfig()).admins)
    await notify(a, `Invoice ${i.number} was paid by card: ${usd((s.amount_total || 0) / 100)}.`, {});
}
const saveBiz = () =>
  (bizSaved = bizSaved
    .then(() => mkdir(BIZ(), { recursive: true }).then(() => saveJson('business/business.json', bizDb)))
    .catch(console.error));
const viaTunnel = (req) => !!req.headers['cf-ray']; // Cloudflare adds this to everything it forwards
const money = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : fail(400, 'Amounts must be numbers'));

async function businessUser(req, url) {
  const cfg = await loadConfig();
  const token = req.headers.authorization?.replace(/^Bearer /, '') || fail(401, 'Sign in to open the business portal');
  let claims;
  try {
    claims = await verifyToken(token, clerkVerifyOptions());
  } catch {
    fail(401, 'Your sign-in expired. Sign in again.');
  }
  const username = await usernameOf(claims.sub);
  if (!cfg.admins.includes(username)) fail(403, 'The business portal is for admins only');
  let t = twoStep.get(claims.sub);
  if (!t || Date.now() - t.at > 5 * 60_000) {
    const r = await clerk(`/users/${claims.sub}`);
    t = { on: r.ok && !!(await r.json()).two_factor_enabled, at: Date.now() };
    twoStep.set(claims.sub, t);
  }
  if (!t.on)
    fail(428, 'Turn on two-step verification first: Account settings > Security > add an authenticator app. Then sign out and back in.');
  if (Array.isArray(claims.fva) && claims.fva[1] === -1)
    fail(428, 'Sign out and back in with your two-step code to open the business portal.');
  return { username, admin: true };
}

async function audit(req, user, action, what = '') {
  await mkdir(BIZ(), { recursive: true });
  const entry = {
    at: new Date().toISOString(),
    user: user.username,
    action,
    what,
    ip: req.headers['cf-connecting-ip'] || req.socket.remoteAddress,
    via: viaTunnel(req) ? 'internet' : 'tailscale/local',
  };
  await appendFile(join(BIZ(), 'audit.jsonl'), JSON.stringify(entry) + '\n');
}

async function businessApi(req, res, url) {
  const user = await businessUser(req, url);
  const db = await loadBiz();
  const [, , , kind, id, sub] = url.pathname.split('/'); // /api/business/<clients|jobs|invoices|docs|overview|audit>/<id>/<file>
  const me = user.username;

  if (req.method === 'GET' && kind === 'overview') {
    await audit(req, user, 'opened the portal');
    const inv = Object.values(db.invoices).filter((i) => !i.deleted);
    const total = invoiceTotal;
    const today = localDate();
    const year = today.slice(0, 4);
    return json(res, {
      owed: inv.filter((i) => i.status === 'Sent').reduce((n, i) => n + total(i), 0),
      overdue: inv
        .filter((i) => i.status === 'Sent' && i.due && i.due < today)
        .map((i) => ({ id: i.id, number: i.number, due: i.due, total: total(i), client: i.client })),
      paidThisYear: inv.filter((i) => i.status === 'Paid' && (i.paidOn || '').startsWith(year)).reduce((n, i) => n + total(i), 0),
      activeJobs: Object.values(db.jobs).filter((j) => !j.deleted && ['Quote', 'In progress', 'Delivered'].includes(j.status)).length,
      clients: Object.values(db.clients).filter((c) => !c.deleted && c.status !== 'Past').length,
      viaTunnel: viaTunnel(req),
    });
  }
  if (req.method === 'GET' && kind === 'audit') {
    const lines = (await readFile(join(BIZ(), 'audit.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    return json(
      res,
      lines
        .slice(-300)
        .map((l) => JSON.parse(l))
        .reverse(),
    );
  }

  if (kind === 'settings') return json(res, db.brands.main); // letterhead for proposals
  if (kind === 'brands') {
    if (req.method === 'GET')
      return json(
        res,
        Object.values(db.brands).filter((x) => !x.deleted),
      );
    const nid = randomUUID().slice(0, 8);
    const x =
      req.method === 'POST'
        ? (db.brands[nid] = blankBrand(nid, 'New brand'))
        : (own(db.brands, id) && !db.brands[id].deleted && db.brands[id]) || fail(404, 'No such brand');
    if (req.method === 'DELETE') {
      if (x.id === 'main') fail(400, 'The main brand stays');
      x.deleted = new Date().toISOString(); // its invoices fall back to the main brand
    } else {
      const input = await jsonBody(req);
      for (const [k, max] of Object.entries(BRAND_TEXT)) if (input[k] !== undefined) x[k] = String(input[k] ?? '').slice(0, max);
      if (input.logo && !/^https:\/\//.test(x.logo)) fail(400, 'The logo needs to be an https:// link to an image');
      if (input.cards !== undefined) x.cards = !!input.cards;
    }
    saveBiz();
    await audit(req, user, `${{ POST: 'added', DELETE: 'removed' }[req.method] || 'changed'} brand`, x.name);
    return json(res, x);
  }
  if (kind === 'docs') return businessDocs(req, res, url, user, db, id, sub);
  if (kind === 'revenue') return businessRevenue(req, res, url, user, db, id);
  if (kind === 'orders') {
    // Shop orders live here (not the Admin Panel) because they carry customers' names and addresses
    const shop = await loadShop();
    if (req.method === 'GET') {
      await audit(req, user, 'listed shop orders');
      return json(
        res,
        Object.values(shop.orders)
          .filter((o) => o.paid) // real money only: not open, abandoned or replaced checkouts
          .sort((a, b) => (b.paid || '').localeCompare(a.paid || '')),
      );
    }
    if (req.method === 'PATCH' && own(shop.orders, id)) {
      const { status, note } = await jsonBody(req);
      if (status !== undefined)
        shop.orders[id].status = (shop.orders[id].status === 'Oversold'
          ? ['Refunded']
          : ['Paid', 'Shipped', 'Delivered', 'Refunded']
        ).includes(status)
          ? status
          : fail(400, shop.orders[id].status === 'Oversold' ? 'An oversold order can only be marked Refunded' : 'Bad status');
      if (note !== undefined) shop.orders[id].note = String(note).slice(0, 500);
      saveShop();
      await audit(req, user, `set order ${id} to ${shop.orders[id].status}`);
      return json(res, shop.orders[id]);
    }
    fail(404, 'No such order');
  }

  const spec = own(BIZ_KINDS, kind) || fail(404, 'Unknown section');
  const coll = db[kind];
  if (req.method === 'GET' && !id) {
    await audit(req, user, `listed ${kind}`);
    return json(
      res,
      Object.values(coll).filter((x) => !x.deleted),
    );
  }
  const apply = (x, input) => {
    for (const [k, max] of Object.entries(spec.text)) if (input[k] !== undefined) x[k] = String(input[k] ?? '').slice(0, max);
    if (input.status !== undefined) x.status = spec.status.includes(input.status) ? input.status : fail(400, 'Bad status');
    if (input.client !== undefined)
      x.client = input.client && own(db.clients, input.client) ? input.client : input.client ? fail(400, 'No such client') : null;
    if (kind === 'jobs') {
      if (input.amount !== undefined) x.amount = money(input.amount || 0);
      if (input.due !== undefined) x.due = dateOrNull(input.due);
    }
    if (kind === 'invoices' || kind === 'templates') {
      if (input.type !== undefined) x.type = INVOICE_TYPES.includes(input.type) ? input.type : fail(400, 'Bad invoice type');
      if (input.brand !== undefined) x.brand = own(db.brands, input.brand) ? input.brand : fail(400, 'No such brand');
      if (input.tax !== undefined) x.tax = Math.min(100, Math.max(0, money(input.tax || 0)));
      if (input.discount !== undefined) x.discount = Math.max(0, money(input.discount || 0));
      if (input.items !== undefined)
        x.items = (Array.isArray(input.items) ? input.items : []).slice(0, 50).map((it) => ({
          desc: String(it?.desc || '').slice(0, 300),
          qty: money(it?.qty ?? 1),
          rate: money(it?.rate ?? 0),
        }));
    }
    if (kind === 'templates' && input.dueDays !== undefined) x.dueDays = Math.min(365, Math.max(0, Math.round(money(input.dueDays || 0))));
    if (kind === 'invoices') {
      if (input.job !== undefined) x.job = input.job && own(db.jobs, input.job) ? input.job : null;
      for (const k of ['issued', 'due', 'paidOn']) if (input[k] !== undefined) x[k] = dateOrNull(input[k]);
      if (x.status === 'Paid' && !x.paidOn) x.paidOn = localDate();
    }
  };

  if (req.method === 'POST' && !id) {
    const input = await jsonBody(req);
    const x = { id: randomUUID().slice(0, 10), status: spec.status[0], client: null, created: new Date().toISOString(), createdBy: me };
    for (const k of Object.keys(spec.text)) x[k] = '';
    if (kind === 'invoices') {
      // Numbered per year: INV-2026-001, INV-2026-002...
      const year = localDate().slice(0, 4);
      db.nextInvoice[year] = (db.nextInvoice[year] || 0) + 1;
      Object.assign(x, {
        number: `INV-${year}-${String(db.nextInvoice[year]).padStart(3, '0')}`,
        items: [],
        issued: localDate(),
        due: null,
        paidOn: null,
        job: null,
        brand: 'main',
        type: 'Other',
        tax: 0,
        discount: 0,
      });
      // Start from a template (its lines, brand, notes and due date) or copy another invoice
      const from = input.template
        ? own(db.templates, input.template) && db.templates[input.template]
        : input.copy && own(db.invoices, input.copy) && db.invoices[input.copy];
      if ((input.template || input.copy) && !from) fail(404, 'No such template');
      if (from) {
        for (const k of ['brand', 'type', 'title', 'notes', 'tax', 'discount']) x[k] = from[k] ?? x[k];
        x.items = from.items.map((it) => ({ ...it }));
        if (input.copy) Object.assign(x, { client: from.client, job: from.job, billTo: from.billTo });
        if (from.dueDays) x.due = localDate(new Date(Date.now() + from.dueDays * 864e5));
      }
    }
    if (kind === 'templates')
      Object.assign(x, { name: 'New template', items: [], brand: 'main', type: 'Other', tax: 0, discount: 0, dueDays: 14 });
    if (kind === 'jobs') Object.assign(x, { amount: 0, due: null });
    apply(x, input);
    if (kind === 'clients' && !x.name.trim()) fail(400, 'Give the client a name');
    if (kind === 'jobs' && !x.title.trim()) fail(400, 'Give the job a title');
    coll[x.id] = x;
    saveBiz();
    await audit(req, user, `added ${kind.slice(0, -1)}`, x.number || x.name || x.title);
    return json(res, x);
  }
  const x = (own(coll, id) && !coll[id].deleted && coll[id]) || fail(404, 'Not found');
  if (kind === 'invoices' && sub === 'page') {
    // The printable copy and the client's link (made the first time it's asked for)
    const link = invoiceLink(req, x);
    saveBiz();
    return json(res, {
      link,
      html: invoiceHtml(x, brandOf(db, x.brand), own(db.clients, x.client) && db.clients[x.client], { admin: true }),
    });
  }
  if (kind === 'invoices' && sub === 'send' && req.method === 'POST') {
    // Emails the client a link to their copy (with a card button when Stripe is on); a draft becomes Sent
    const input = await jsonBody(req);
    const to = String(input.to || (own(db.clients, x.client) && db.clients[x.client].email) || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) fail(400, 'Give an email address to send it to');
    if (x.status === 'Void' || x.status === 'Paid') fail(409, `This invoice is ${x.status.toLowerCase()}`);
    if (!mailReady()) fail(503, "Email isn't set up on the server yet (RESEND_API_KEY / MAIL_FROM). Copy the link and send it yourself.");
    if (x.status === 'Draft') x.status = 'Sent';
    const brand = brandOf(db, x.brand);
    const link = invoiceLink(req, x);
    const message =
      String(input.message || '').slice(0, 3000) ||
      `Hi {name},\n\nHere is invoice ${x.number}${x.title ? ` for ${x.title}` : ''}: ${usd(invoiceTotal(x))}${x.due ? `, due ${x.due}` : ''}.`;
    const name = (own(db.clients, x.client) && db.clients[x.client].name.split(' ')[0]) || '';
    await sendMail(
      { email: to, name, replyTo: brand.email || undefined },
      `${brand.name} invoice ${x.number}: ${usd(invoiceTotal(x))}`,
      `${message}\n\nView${canPayByCard(x, brand) ? ' and pay' : ''}: ${link}\n\n${brand.name}`,
      siteOrigin(req),
    );
    x.sent = [...(x.sent || []), { at: new Date().toISOString(), to, by: me }].slice(-20);
    saveBiz();
    await audit(req, user, 'sent invoice', `${x.number} to ${to}`);
    return json(res, x);
  }
  if (req.method === 'GET') {
    await audit(req, user, `opened ${kind.slice(0, -1)}`, x.number || x.name || x.title);
    return json(res, x);
  }
  if (req.method === 'PATCH') {
    apply(x, await jsonBody(req));
    x.updated = new Date().toISOString();
    saveBiz();
    await audit(req, user, `changed ${kind.slice(0, -1)}`, x.number || x.name || x.title);
    return json(res, x);
  }
  if (req.method === 'DELETE') {
    x.deleted = new Date().toISOString(); // kept in the file, hidden: nothing here is ever really deleted
    saveBiz();
    await audit(req, user, `removed ${kind.slice(0, -1)}`, x.number || x.name || x.title);
    return json(res, { ok: true });
  }
  fail(405, 'Not allowed');
}

// ── Revenue: money in and out, per release, and net-profit statements from the master splits ──
// Lines are typed in (tickets, sponsorships, costs...) or imported from a distributor's CSV (DistroKid and most
// others: a sale month, a store, a title/ISRC and an earnings column). Paid shop orders count by themselves.
// A release's statement: its income minus its costs. Each song's earnings are shared by that song's master splits,
// money for the release as a whole (tickets, sponsorship) by the average of its songs' splits; everyone's part of
// the income is then their part of the net profit. A loss is "still to recoup": costs come out of income first.
const REV_SOURCES = {
  income: ['Streaming', 'Tickets', 'Sponsorship', 'Sync & licensing', 'Performance fees', 'Grants', 'Other'], // Shop: automatic
  cost: ['Recording', 'Mixing & mastering', 'Artwork & video', 'Marketing', 'Distribution', 'Travel', 'Equipment', 'Other'],
};
const round2 = (n) => Math.round(n * 100) / 100;

/**
 * A CSV, semicolon or tab-separated file as rows of cells (quotes, "" escapes, newlines inside quotes, CRLF).
 * The separator is whichever of tab ; , the header row uses most (outside quotes). `rows.sep` says which.
 */
function parseCsv(text) {
  const first = text.split('\n', 1)[0].replace(/"[^"]*"/g, '');
  const count = (ch) => first.split(ch).length - 1;
  const sep = ['\t', ';', ','].reduce((best, ch) => (count(ch) > count(best) ? ch : best), ',');
  const rows = [];
  let row = [];
  let f = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c !== '"') f += c;
      else if (text[i + 1] === '"') ((f += '"'), i++);
      else q = false;
    } else if (c === '"') q = true;
    else if (c === sep) (row.push(f), (f = ''));
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      (row.push(f), rows.push(row), (row = []), (f = ''));
    } else f += c;
  }
  if (f || row.length) (row.push(f), rows.push(row));
  return Object.assign(
    rows.filter((r) => r.some((x) => x.trim())),
    { sep },
  );
}

/**
 * A money cell: "$1,234.56", "1.234,56", "3,50", "0,0041", "(1.50)" or "-1.50" (negative), "USD 2.00".
 * A cell with no digits ("", "-", "N/A") is 0; anything else unreadable is NaN.
 */
function parseMoney(v, decimalComma = false) {
  const n = readMoney(v, decimalComma);
  return Number.isFinite(n) && Math.abs(n) < 1e9 ? n : NaN; // "1e400" or a billion on one row is a broken file
}
function readMoney(v, decimalComma) {
  const s = String(v ?? '').trim();
  if (!/\d/.test(s)) return 0;
  if (/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s) && !decimalComma) return Number(s); // plain, or Excel's 4.1E-05
  // Scientific notation anywhere else ("4,1E-05" from Excel in Europe, "$4.1E-05"): read the number itself, never
  // strip the E; anything odd around it is refused rather than guessed
  const sci = s.match(/^\(?\s*([^\d\s(+-]*)\s*([-+]?)(\d+(?:[.,]\d+)?)e([-+]?\d+)\s*\)?$/i);
  if (sci) {
    if (sci[1] && !/^([a-z]{3}|[$€£¥])$/i.test(sci[1])) return NaN;
    const n = Number(`${sci[3].replace(',', '.')}e${sci[4]}`);
    return /^\(.*\)$/.test(s) || sci[2] === '-' ? -n : n;
  }
  if (/\de[-+]?\d/i.test(s)) return NaN;
  const neg = /^\(.*\)$/.test(s) || /^[^\d]*-/.test(s) || /-[^\d]*$/.test(s); // (1.50), -1.50, $-1.50, 1.50-
  let t = s.replace(/[^\d.,]/g, '');
  // thousands only in groups of three: "1,2,3" is a mistake, not 123
  if (!(decimalComma ? /^(\d{1,3}(\.\d{3})+|\d+)(,\d+)?$/ : /^(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/).test(t)) return NaN;
  t = decimalComma ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  const n = Number(t);
  return Number.isFinite(n) ? (neg ? -n : n) : NaN;
}
/**
 * Whether a file writes money with a decimal comma (1.234,56 / 3,50 / 0,0041), decided once for the whole file from
 * the cells that can only mean one thing: semicolon-separated files are European too. A file with nothing to go on
 * is read the US way (1,234.56).
 */
function decimalCommaFile(cells, sep) {
  if (sep === ';') return true;
  for (const c of cells) {
    if (/\d,\d+e[-+]?\d/i.test(c)) return true; // 4,1E-05
    if (/\de[-+]?\d/i.test(c)) continue; // 4.1E-05 says nothing about the others
    const t = String(c).replace(/[^\d.,]/g, '');
    if (/^0,\d/.test(t) || /,\d{1,2}$/.test(t) || /,\d{4,}$/.test(t) || /\.\d{3},\d/.test(t)) return true; // comma is the decimal
    if (/^0\.\d/.test(t) || /\.\d{1,2}$/.test(t) || /\.\d{4,}$/.test(t) || /,\d{3}\.\d/.test(t)) return false; // dot is the decimal
  }
  return false;
}

/** A sale month: "2026-07", "2026-07-15", "07/2026", US "7/15/2026", "Jul 2026", "July 2026". Else null. */
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function parseMonth(v) {
  const s = String(v ?? '')
    .trim()
    .toLowerCase();
  const ym = (y, m) => (+m >= 1 && +m <= 12 ? `${y}-${String(+m).padStart(2, '0')}` : null);
  let m;
  if ((m = s.match(/^(\d{4})[-/](\d{1,2})\b/))) return ym(m[1], m[2]);
  if ((m = s.match(/^(\d{1,2})\/(\d{4})\b/))) return ym(m[2], m[1]);
  if ((m = s.match(/^(\d{1,2})\/\d{1,2}\/(\d{4})\b/))) return ym(m[2], m[1]); // US distributors: month first
  if ((m = s.match(/^([a-z]{3})[a-z]*\.?[\s-]+(\d{4})\b/))) return MONTHS.includes(m[1]) ? ym(m[2], MONTHS.indexOf(m[1]) + 1) : null;
  return null;
}

/** One song's master splits if they add up to exactly 100%, else null. */
const songSplits = (t) => {
  const s = (t?.master?.splits || []).filter((x) => String(x.name || '').trim());
  const total = s.reduce((n, x) => n + (Number(x.share) || 0), 0);
  return s.length && Math.abs(total - 100) < 0.01 ? s.map((x) => ({ name: String(x.name).trim(), share: Number(x.share) || 0 })) : null;
};
/** A release's splits: the average of its songs' complete splits ([] if none have any). */
function releaseSplits(tdb, releaseId) {
  const all = Object.values(tdb.tracks)
    .filter((t) => t.release === releaseId && !t.deleted)
    .map(songSplits)
    .filter(Boolean);
  const by = new Map();
  for (const splits of all) for (const s of splits) by.set(s.name, (by.get(s.name) || 0) + s.share / all.length);
  return [...by].map(([name, share]) => ({ name, share }));
}
/** Shares out a sum in cents so the parts add up exactly (largest remainder). */
function allocate(cents, weights) {
  const exact = weights.map((w) => cents * w);
  const out = exact.map(Math.floor);
  let left = cents - out.reduce((a, b) => a + b, 0);
  for (const i of exact
    .map((e, i) => [e - out[i], i])
    .sort((a, b) => b[0] - a[0])
    .map(([, i]) => i)) {
    if (left <= 0) break;
    out[i]++;
    left--;
  }
  return out;
}

async function businessRevenue(req, res, url, user, db, id) {
  const q = url.searchParams;
  db.revenue ??= {};
  // ponytail: one ~50-byte entry per imported row, kept in business.json; move to its own file past ~100k rows
  db.revenueRows ??= {}; // every imported row, by a hash of its cells -> the line it went into
  const tdb = await loadTracks();
  if (req.method === 'POST' && q.has('import')) {
    // A distributor's CSV. Every row is remembered, so importing the full history again only adds rows that are
    // new (late earnings for an old month included); new rows become one line per song, month and store.
    const rows = parseCsv((await body(req, 20e6)).replace(/^﻿/, '')); // Excel starts files with a BOM
    const head = (rows.shift() || []).map((h) => h.trim().toLowerCase());
    const col = (...res) => {
      for (const re of res) {
        const i = head.findIndex((h) => re.test(h));
        if (i >= 0) return i;
      }
      return -1;
    };
    const cEarn = col(/earnings/, /net (revenue|amount|payable)/, /^(amount|revenue|royalties)\b/, /revenue/, /amount/);
    const cMonth = col(/sale month/, /sales? period/, /^month/, /period/, /month/, /date/);
    const cStore = col(/^store$/, /store|service|platform|retailer|dsp/);
    const cIsrc = col(/isrc/);
    const cTitle = col(/^title$/, /^(track|song)( title| name)?$/, /title/);
    if (cEarn < 0 || cMonth < 0) fail(400, "Couldn't find the earnings and month columns in that file (it needs a header row)");
    const comma = decimalCommaFile(
      rows.map((r) => r[cEarn] ?? ''),
      rows.sep,
    );
    // ISRCs (from the BMI sheets) and unique song titles point a line at its song and release
    const byIsrc = new Map();
    const byTitle = new Map();
    for (const t of Object.values(tdb.tracks)) {
      if (t.deleted) continue;
      const isrc = (t.bmi?.isrc || '').replace(/[^A-Z0-9]/gi, '').toUpperCase();
      if (isrc) byIsrc.set(isrc, t);
      const k = t.title.trim().toLowerCase();
      byTitle.set(k, byTitle.has(k) ? null : t); // two songs with one title: can't tell which
    }
    const seen = new Map(); // identical rows in one file are separate sales: count them
    const fresh = [];
    const bad = [];
    let already = 0;
    rows.forEach((r, i) => {
      const cells = r.map((x) => x.trim());
      const base = createHash('sha1').update(cells.join('\u0001')).digest('hex').slice(0, 24);
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      const key = `${base}.${n}`;
      const amount = parseMoney(cells[cEarn], comma);
      const month = parseMonth(cells[cMonth]);
      if (Number.isNaN(amount) || (amount && !month)) return bad.push(i + 2); // +2: the header, and counting from 1
      if (!amount) return;
      if (own(db.revenueRows, key)) return already++;
      fresh.push({ key, amount, month, cells });
    });
    if (bad.length)
      fail(
        400,
        `${bad.length} row(s) have an earnings amount or sale month that can't be read (first: row ${bad[0]}). Nothing was imported.`,
      );
    const batch = randomUUID().slice(0, 8);
    const sums = new Map();
    for (const f of fresh) {
      const isrc = cIsrc >= 0 ? f.cells[cIsrc].replace(/[^A-Z0-9]/gi, '').toUpperCase() : '';
      const title = cTitle >= 0 ? f.cells[cTitle].slice(0, 120) : '';
      const store = cStore >= 0 ? f.cells[cStore].slice(0, 60) : '';
      const k = `${isrc || title.toLowerCase()}|${f.month}|${store.toLowerCase()}`;
      // summed in millionths: distributors pay per stream in fractions of a cent, rounded once per line
      const s = sums.get(k) || { month: f.month, isrc, title, store, micro: 0, keys: [] };
      s.micro += Math.round(f.amount * 1e6);
      s.keys.push(f.key);
      sums.set(k, s);
    }
    let unmatched = 0;
    for (const s of sums.values()) {
      const t = byIsrc.get(s.isrc) || byTitle.get(s.title.toLowerCase()) || null;
      if (!t) unmatched++;
      const l = {
        id: randomUUID().slice(0, 10),
        batch,
        date: `${s.month}-01`,
        type: 'income',
        source: 'Streaming',
        amount: s.micro / 1e6, // kept to the millionth; totals are rounded to cents once
        release: t?.release || null,
        track: t?.id || null, // its song: shared by that song's splits
        note: [s.store, s.title, s.isrc].filter(Boolean).join(' · ').slice(0, 300),
        by: user.username,
      };
      db.revenue[l.id] = l;
      for (const key of s.keys) db.revenueRows[key] = l.id;
    }
    saveBiz();
    await audit(req, user, 'imported distributor earnings', `${fresh.length} new row(s), batch ${batch}`);
    return json(res, { added: sums.size, rows: fresh.length, skipped: already, unmatched, batch });
  }
  if (req.method === 'POST' && !id) {
    const input = await jsonBody(req);
    const type = input.type === 'cost' ? 'cost' : 'income';
    const l = {
      id: randomUUID().slice(0, 10),
      date: dateOrNull(input.date) || fail(400, 'Pick the date'),
      type,
      source: REV_SOURCES[type].includes(input.source) ? input.source : fail(400, 'Pick where it came from'),
      amount: money(input.amount),
      release: input.release ? (own(tdb.releases, String(input.release)) ? String(input.release) : fail(400, 'No such release')) : null,
      note: String(input.note ?? '').slice(0, 300),
      by: user.username,
    };
    if (!(l.amount > 0)) fail(400, 'The amount must be more than 0');
    db.revenue[l.id] = l;
    saveBiz();
    await audit(req, user, `added ${type}`, `${l.source} ${l.amount}`);
    return json(res, l);
  }
  if (req.method === 'DELETE') {
    // One line, or a whole import (?batch=) to undo it (its rows can then be imported again)
    const batch = q.get('batch');
    const gone = batch
      ? Object.values(db.revenue).filter((l) => l.batch && l.batch === batch)
      : [own(db.revenue, id) || fail(404, 'No such line')];
    for (const l of gone) delete db.revenue[l.id];
    const ids = new Set(gone.map((l) => l.id)); // their rows can be imported again
    for (const [k, lineId] of Object.entries(db.revenueRows)) if (ids.has(lineId)) delete db.revenueRows[k];
    saveBiz();
    await audit(req, user, 'removed revenue lines', String(gone.length));
    return json(res, { removed: gone.length });
  }
  if (req.method !== 'GET') fail(405, 'Not allowed');

  // The picture for a period (default: this year)
  const from = dateOrNull(q.get('from') || '') || `${localDate().slice(0, 4)}-01-01`;
  const to = dateOrNull(q.get('to') || '') || localDate();
  const inRange = (d) => d >= from && d <= to;
  const lines = Object.values(db.revenue).filter((l) => inRange(l.date));
  const shop = Object.values((await loadShop()).orders).filter(
    (o) => ['Paid', 'Shipped', 'Delivered'].includes(o.status) && o.paid && inRange(localDate(new Date(o.paid))), // paid is UTC; the period is in local days
  );
  const all = [...lines, ...shop.map((o) => ({ type: 'income', source: 'Shop', amount: o.amount, release: null }))];
  const cents = (xs) => Math.round(xs.reduce((n, l) => n + Math.round(l.amount * 1e6), 0) / 1e4); // summed exactly, rounded once
  const bySource = {};
  for (const l of all) bySource[`${l.type}:${l.source}`] = (bySource[`${l.type}:${l.source}`] || 0) + Math.round(l.amount * 1e6);
  for (const k in bySource) bySource[k] = Math.round(bySource[k] / 1e4) / 100; // summed exactly like the totals
  const releases = Object.values(tdb.releases)
    .filter((r) => !r.deleted && lines.some((l) => l.release === r.id))
    .map((r) => {
      const mine = lines.filter((l) => l.release === r.id);
      const inc = mine.filter((l) => l.type === 'income');
      const income = cents(inc);
      const net = income - cents(mine.filter((l) => l.type === 'cost'));
      const whole = releaseSplits(tdb, r.id);
      // Each person's part of the income (song lines by the song's splits, the rest by the release's), names
      // matched without case ("Hima" and "HIMA" are one person)
      const weight = new Map();
      const add = (name, w) => {
        const k = name.toLowerCase();
        const x = weight.get(k) || { name, w: 0 };
        x.w += w;
        weight.set(k, x);
      };
      for (const l of inc) for (const s of songSplits(own(tdb.tracks, l.track)) || whole) add(s.name, (l.amount * s.share) / 100);
      let parts = [...weight.values()].filter((p) => p.w > 0);
      const total = parts.reduce((n, p) => n + p.w, 0);
      if (!(total > 0)) parts = whole.map((s) => ({ name: s.name, w: s.share })); // no income yet: the plain splits
      const sumW = parts.reduce((n, p) => n + p.w, 0);
      const amounts = allocate(
        Math.max(0, net),
        parts.map((p) => p.w / sumW),
      );
      return {
        id: r.id,
        title: r.title,
        artist: r.artist || '',
        income: income / 100,
        costs: (income - net) / 100,
        net: net / 100,
        toRecoup: net < 0 ? -net / 100 : 0,
        parties: parts.map((p, i) => ({ name: p.name, share: round2((p.w / sumW) * 100), amount: amounts[i] / 100 })),
      };
    });
  await audit(req, user, 'opened revenue', `${from} to ${to}`);
  const tin = cents(all.filter((l) => l.type === 'income'));
  const tout = cents(all.filter((l) => l.type === 'cost'));
  return json(res, {
    from,
    to,
    income: tin / 100,
    costs: tout / 100,
    bySource,
    releases,
    lines: lines.sort((a, b) => b.date.localeCompare(a.date)),
    shopOrders: shop.length,
    sources: REV_SOURCES,
    allReleases: Object.values(tdb.releases)
      .filter((r) => !r.deleted)
      .map((r) => ({ id: r.id, title: r.title })),
  });
}

/** Contracts, briefs, receipts... stored on the PC itself (data/business/files), never on a USB space. */
async function businessDocs(req, res, url, user, db, id, sub) {
  const q = url.searchParams;
  if (req.method === 'GET' && !id) {
    await audit(req, user, 'listed documents');
    return json(
      res,
      Object.values(db.docs).filter((d) => !d.deleted),
    );
  }
  if (req.method === 'PUT' && !id) {
    // One request per file (contracts and receipts are small; Cloudflare's 100 MB cap applies)
    const name = safeName(q.get('name'));
    const d = {
      id: randomUUID().slice(0, 12),
      name,
      client: q.get('client') && own(db.clients, q.get('client')) ? q.get('client') : null,
      vault: q.get('vault') === '1',
      size: 0,
      added: new Date().toISOString(),
      addedBy: user.username,
    };
    await mkdir(join(BIZ(), 'files'), { recursive: true });
    const file = join(BIZ(), 'files', d.id + extname(name).toLowerCase());
    await pipeline(req, createWriteStream(file));
    d.size = (await stat(file)).size;
    db.docs[d.id] = d;
    saveBiz();
    await audit(req, user, `uploaded${d.vault ? ' to the vault' : ''}`, name);
    return json(res, d);
  }
  const d = (own(db.docs, id) && !db.docs[id].deleted && db.docs[id]) || fail(404, 'No such document');
  const file = join(BIZ(), 'files', d.id + extname(d.name).toLowerCase());
  if (req.method === 'GET' && sub === 'file') {
    if (d.vault && viaTunnel(req)) {
      await audit(req, user, 'was refused a vault document over the internet', d.name);
      fail(403, 'Vault documents only open over Tailscale. Turn Tailscale on and use the Tailscale address.');
    }
    await audit(req, user, 'opened document', d.name);
    return stream(req, res, q, file);
  }
  if (req.method === 'PATCH') {
    const input = await jsonBody(req);
    if (input.vault !== undefined) d.vault = !!input.vault;
    if (input.client !== undefined) d.client = input.client && own(db.clients, input.client) ? input.client : null;
    saveBiz();
    await audit(req, user, 'changed document', d.name);
    return json(res, d);
  }
  if (req.method === 'DELETE') {
    d.deleted = new Date().toISOString(); // file kept on disk
    saveBiz();
    await audit(req, user, 'removed document', d.name);
    return json(res, { ok: true });
  }
  fail(405, 'Not allowed');
}

// ── /api/blog: CITIES, the public journal — our own posts, Substack writers and YouTube channels — data/blog.json ──
// Anyone can read it (no account). Members write drafts on /write; admins publish them and manage the writers and
// channels from the Admin Panel. Our posts sit in one of three lines: Heart of the Cities (profiles, case
// studies, spotlights), Essays (with the Substack writers) and Field Notes (in-the-field capture).
// Substack posts show title, picture and opening lines and link out for the full piece, so no outside HTML
// ever runs on sanktuary.studio. Feeds refresh every 10 minutes.
let blogDb = null;
let blogSaved = Promise.resolve();
// Starts with Boroma's own Substack; more writers are added in the Admin Panel
const loadBlog = async () =>
  (blogDb ??= await readJson('blog.json', {
    feeds: [{ url: 'https://boroma.substack.com/feed', name: 'Boroma', added: '2026-09-23T00:00:00.000Z' }],
    posts: {},
  }));
const saveBlog = () => (blogSaved = blogSaved.then(() => saveJson('blog.json', blogDb)).catch(console.error));
const feedCache = new Map(); // feed url -> { at, items, error }
const BLOG_LINES = ['heart', 'essays', 'field-notes'];
const HEART_KINDS = ['profile', 'case-study', 'spotlight'];
// Section pages (/cities/heart ...) and the writing page: no post may take these addresses
const BLOG_RESERVED = ['notes', 'videos', 'moodboard', 'write', ...BLOG_LINES];
const FEED_MINUTES = 10;

/** "hima", "hima.substack.com" or any Substack / RSS URL -> the feed URL. */
function feedUrl(input) {
  const v = String(input || '').trim();
  if (/^[\w-]{1,60}$/.test(v)) return `https://${v}.substack.com/feed`;
  const u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
  const pub = u.hostname === 'open.substack.com' && u.pathname.match(/^\/pub\/([\w-]+)/)?.[1]; // open.substack.com/pub/<name>
  if (pub) return `https://${pub}.substack.com/feed`;
  if (u.protocol !== 'https:') fail(400, 'Feeds must be https');
  // Only public websites: never the PC itself, the home network or Tailscale addresses
  if (/^(localhost|[\d.]+|\[.*\]|.*\.(local|lan|internal|ts\.net))$/i.test(u.hostname)) fail(400, 'Feeds must be public websites');
  if (!/\/feed\/?$/.test(u.pathname) && !/\.(xml|rss)$/i.test(u.pathname)) u.pathname = u.pathname.replace(/\/?$/, '/feed');
  return u.href;
}

const plainText = (html = '') =>
  decodeXml(html.replace(/<!\[CDATA\[|\]\]>/g, ''))
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const slugify = (s) =>
  String(s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);

const tag = (xml, name) => xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i'))?.[1] ?? '';
const httpsOnly = (u) => (/^https:\/\//i.test(u || '') ? u : null);

async function readFeed(feed) {
  const hit = feedCache.get(feed.url);
  if (hit && Date.now() - hit.at < FEED_MINUTES * 60_000) return hit;
  try {
    const r = await fetch(feed.url, {
      headers: { 'user-agent': 'Sanktuary blog reader (sanktuary.studio)' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const xml = (await r.text()).slice(0, 5_000_000);
    const publication = plainText(tag(tag(xml, 'channel').split('<item')[0], 'title')) || feed.name;
    // On-site address: /cities/<publication>/<post slug>, e.g. /cities/boroma/what-does-change-look-like
    const pubSlug = slugify(new URL(feed.url).hostname.replace(/\.substack\.com$/i, '').replace(/^www\./, '')) || slugify(publication);
    const raw = [...xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)].slice(0, 20).map(([item]) => {
      const content = decodeXml(tag(item, 'content:encoded') || tag(item, 'description'));
      const link = httpsOnly(plainText(tag(item, 'link')));
      return {
        item,
        content,
        link,
        cover: httpsOnly(
          decodeXml(
            item.match(/<enclosure[^>]+url="([^"]+)"[^>]*type="image/i)?.[1] || item.match(/<media:content[^>]+url="([^"]+)"/i)?.[1] || '',
          ),
        ),
        firstImage: httpsOnly(decodeXml(content.match(/<img[^>]+src="([^"]+)"/i)?.[1] || '')),
      };
    });
    // Substack falls back to the writer's profile picture when a post has no header image; a "cover" shared
    // by several posts is that fallback, so those posts get no picture (the title takes the space instead)
    const seen = raw.reduce((m, r) => m.set(r.cover, (m.get(r.cover) || 0) + 1), new Map());
    const items = raw.map(({ item, content, link, cover, firstImage }) => {
      const slug =
        slugify(new URL(link || 'https://x/').pathname.replace(/^\/p\//, '')) || createHash('sha1').update(item).digest('hex').slice(0, 10);
      return {
        id: `ss-${pubSlug}-${slug}`,
        source: 'substack',
        title: plainText(tag(item, 'title')).slice(0, 200),
        excerpt: (plainText(tag(item, 'description')) || plainText(content)).slice(0, 400),
        image: (cover && seen.get(cover) === 1 ? cover : null) || firstImage || null,
        url: `/cities/${pubSlug}/${slug}`,
        line: 'essays',
        external: link,
        html: cleanHtml(content),
        author: plainText(tag(item, 'dc:creator')) || publication,
        publication,
        date: new Date(plainText(tag(item, 'pubDate')) || Date.now()).toISOString(),
      };
    });
    const fresh = { at: Date.now(), items: items.filter((i) => i.external && i.title), error: null };
    feedCache.set(feed.url, fresh);
    return fresh;
  } catch (err) {
    const stale = { at: Date.now(), items: hit?.items || [], error: err.message };
    feedCache.set(feed.url, stale);
    return stale;
  }
}

// Substack Notes (the short posts) aren't in RSS; they come from Substack's public profile feed, per writer.
// Not an official API, so it's read gently (cached like the feeds) and a failure just leaves the wall empty.
// Only plain text, pictures from Substack's own image hosts and links back to Substack are passed on.
const notesCache = new Map(); // substack user id -> { at, items }
const writerIds = new Map(); // feed url -> [user ids] (the publication's bylines)
const SUBSTACK_IMAGE = /^https:\/\/(substack-post-media\.s3\.amazonaws\.com|substackcdn\.com)\//;
const substackGet = (u) =>
  fetch(u, { headers: { 'user-agent': 'Sanktuary blog reader (sanktuary.studio)' }, signal: AbortSignal.timeout(10_000) }).then((r) =>
    r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)),
  );

async function readNotes(feed) {
  const host = new URL(feed.url).hostname;
  if (!host.endsWith('.substack.com')) return [];
  try {
    if (!writerIds.has(feed.url)) {
      const archive = await substackGet(`https://${host}/api/v1/archive?limit=5`);
      const ids = [...new Set(archive.flatMap((p) => (p.publishedBylines || []).map((b) => b.id)))].filter(Number.isInteger);
      writerIds.set(feed.url, ids.slice(0, 3));
    }
    const lists = await Promise.all(
      writerIds.get(feed.url).map(async (id) => {
        const hit = notesCache.get(id);
        if (hit && Date.now() - hit.at < FEED_MINUTES * 60_000) return hit.items;
        const items = await substackGet(`https://substack.com/api/v1/reader/feed/profile/${id}?types%5B%5D=note`)
          .then((d) =>
            (d.items || [])
              .map((it) => it.comment)
              .filter((c) => c && !c.ancestor_path && /^[\w-]{1,60}$/.test(c.handle || '') && Number.isInteger(c.id))
              .slice(0, 20)
              .map((c) => ({
                id: `note-${c.id}`,
                author: String(c.name || c.handle).slice(0, 80),
                publication: feed.name,
                avatar: SUBSTACK_IMAGE.test(c.photo_url || '') ? c.photo_url : null,
                body: String(c.body || '').slice(0, 5000),
                date: new Date(c.date || Date.now()).toISOString(),
                likes: Number(c.reaction_count) || 0,
                restacks: Number(c.restacks) || 0,
                images: (c.attachments || [])
                  .filter((a) => a.type === 'image' && SUBSTACK_IMAGE.test(a.imageUrl || ''))
                  .map((a) => a.imageUrl)
                  .slice(0, 4),
                post:
                  (c.attachments || [])
                    .filter((a) => a.type === 'post' && httpsOnly(a.post?.canonical_url))
                    .map((a) => ({ title: String(a.post.title || '').slice(0, 200), url: a.post.canonical_url }))[0] || null,
                external: `https://substack.com/@${c.handle}/note/c-${c.id}`,
              })),
          )
          .catch(() => hit?.items || []);
        notesCache.set(id, { at: Date.now(), items });
        return items;
      }),
    );
    return lists.flat();
  } catch {
    return [];
  }
}

// YouTube channels from Twin Cities creators: each channel's public feed (no API key), newest videos first.
// A channel is stored by its id (UC...), the only thing the feed accepts; links and @handles are looked up once.
async function youtubeChannelId(input) {
  const v = String(input || '').trim();
  const id = v.match(/\b(UC[\w-]{22})\b/)?.[1];
  if (id) return id;
  const handle = v.match(/youtube\.com\/@([\w.-]{3,40})/i)?.[1] || v.match(/^@?([\w.-]{3,40})$/)?.[1];
  if (!handle) fail(400, 'Paste a YouTube channel link or @handle');
  const html = await fetch(`https://www.youtube.com/@${handle}`, {
    headers: { 'user-agent': 'Mozilla/5.0 (Sanktuary CITIES reader)', 'accept-language': 'en' },
    signal: AbortSignal.timeout(10_000),
  })
    .then((r) => (r.ok ? r.text() : ''))
    .catch(() => '');
  return (
    html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)?.[1] ||
    html.match(/"externalId":"(UC[\w-]{22})"/)?.[1] ||
    fail(400, `Couldn't find the channel @${handle}`)
  );
}

async function readChannel(ch) {
  const u = `https://www.youtube.com/feeds/videos.xml?channel_id=${ch.id}`;
  const hit = feedCache.get(u);
  if (hit && Date.now() - hit.at < FEED_MINUTES * 60_000) return hit;
  try {
    const r = await fetch(u, {
      headers: { 'user-agent': 'Sanktuary CITIES reader (sanktuary.studio)' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const xml = (await r.text()).slice(0, 2_000_000);
    const items = [...xml.matchAll(/<entry>[\s\S]*?<\/entry>/gi)]
      .slice(0, 15)
      .map(([e]) => ({
        id: plainText(tag(e, 'yt:videoId')),
        title: plainText(tag(e, 'title')).slice(0, 200),
        channel: plainText(tag(e, 'name')) || ch.name,
        excerpt: plainText(tag(e, 'media:description')).slice(0, 300),
        date: new Date(plainText(tag(e, 'published')) || Date.now()).toISOString(),
        short: /youtube\.com\/shorts\//i.test(e), // the feed links a Short to /shorts/<id>, a long video to /watch?v=<id>
      }))
      .filter((v) => /^[\w-]{11}$/.test(v.id) && v.title); // the id goes into youtube-nocookie.com embed links
    const fresh = { at: Date.now(), items, error: null };
    feedCache.set(u, fresh);
    return fresh;
  } catch (err) {
    const stale = { at: Date.now(), items: hit?.items || [], error: err.message };
    feedCache.set(u, stale);
    return stale;
  }
}

// Channels Brahima asked for, added once on start (a handle that can't be looked up is tried again next start).
// Remembered in channelsSeeded so one removed in the Admin Panel stays removed.
const CHANNEL_SEED = ['@Bremmydontstop', '@OhHeyAdrian', '@ezeagwulaa'];
loadBlog().then(async (db) => {
  db.channelsSeeded ??= [];
  for (const handle of CHANNEL_SEED.filter((h) => !db.channelsSeeded.includes(h))) {
    try {
      const id = await youtubeChannelId(handle);
      db.channels ??= [];
      if (!db.channels.some((c) => c.id === id))
        db.channels.push({ id, name: (await readChannel({ id })).items[0]?.channel || handle.slice(1), added: new Date().toISOString() });
      db.channelsSeeded.push(handle);
      saveBlog();
    } catch (err) {
      console.error(`CITIES: couldn't add YouTube channel ${handle}:`, err.message);
    }
  }
});

const ownPostView = (p, full) => ({
  id: p.id,
  source: 'sanktuary',
  line: p.line || 'heart',
  kind: p.kind || null,
  title: p.title,
  preface: p.preface || '',
  excerpt: (p.preface || p.body.replace(/\s+/g, ' ')).slice(0, 400),
  image: p.image || null,
  url: `/cities/${p.slug || p.id}`,
  author: p.author,
  publication: 'CITIES',
  release: p.release || null,
  product: p.product || null,
  date: p.published || p.created,
  people: (p.people || [])
    .map((i) => blogDb.people?.[i])
    .filter((x) => x?.published && !x.deleted)
    .map((x) => personView(x)),
  ...(full ? { body: p.body } : {}),
});
// An interview subject's page under Heart of the Cities (/cities/heart/<slug>): not an account, just the person as
// CITIES met them, with portraits, a few lines of info, the interview or a note, and every story they're in
const personView = (x, full) => ({
  slug: x.slug,
  name: x.name,
  role: x.role || '',
  portrait: x.portraits?.[0] || null,
  url: `/cities/heart/${x.slug}`,
  ...(full ? { info: x.info || '', note: x.note || '', portraits: x.portraits || [], links: x.links || [] } : {}),
});

// The mood lanes of a monthly moodboard: a drop belongs to the lane whose title is nearest it across the board
const MOODS = [
  ['hype', 'HYPE'],
  ['cool', 'COOL'],
  ['sad', 'SAD'],
  ['beautiful', 'BEAUTIFUL'],
];
const MOOD_LANE = 1200; // px between lane titles on a new month's board
const moodTaps = new Map(); // ip -> { n, since }
const MEDIA = { video: /\.(mp4|webm|mov|m4v)$/i, audio: /\.(mp3|wav|m4a|aac|ogg|flac)$/i, image: /\.(png|jpe?g|gif|webp|avif)$/i };
const moodLanes = (items) =>
  items
    .filter((i) => i.type === 'text')
    .flatMap((i) => {
      const k = MOODS.find(([, title]) => (i.text || '').toUpperCase().includes(title)); // older boards' lane notes start with an emoji
      return k && (i.text || '').length < 40 ? [{ mood: k[0], title: k[1], id: i.id, x: i.x + i.w / 2, y: i.y }] : [];
    });
function moodDrops(b, m) {
  const items = [...b.items.values()].filter((i) => i.type !== 'edge');
  const lanes = moodLanes(items);
  const mid = (i) => i.x + i.w / 2;
  return items
    .filter((i) => !lanes.some((l) => l.id === i.id))
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((i) => {
      const lane = lanes.reduce((best, l) => (!best || Math.abs(l.x - mid(i)) < Math.abs(best.x - mid(i)) ? l : best), null);
      // Only the board's own uploads are public (through its link); team files stay inside Sanktuary
      const file = /^\/api\/boards\/[\w-]+\/assets\/([^?]+)/.exec(i.src || '')?.[1];
      const kind = file && Object.keys(MEDIA).find((k) => MEDIA[k].test(file));
      return {
        id: i.id,
        mood: lane?.mood || null,
        kind: kind || (i.url ? 'link' : i.type === 'note' || i.type === 'text' ? 'words' : 'file'),
        text: i.type === 'note' || i.type === 'text' ? i.text || '' : undefined,
        name: i.name || undefined,
        url: i.url && /^https?:\/\//i.test(i.url) ? i.url : undefined,
        src: kind ? `/b/${m.token}/asset/${file}${kind === 'image' && !/\.(gif|webp)$/i.test(file) ? '?view' : ''}` : undefined,
        color: i.type === 'note' ? i.color || '#fff59d' : undefined,
        reactions: m.reactions?.[i.id] || {},
      };
    })
    .filter((d) => d.kind !== 'file' && (d.kind !== 'words' || d.text.trim()));
}

async function blogApi(req, res, url) {
  const db = await loadBlog();
  const [, , , what, id] = url.pathname.split('/'); // /api/blog/<post|images|admin|feeds|posts>/<id>

  // Public reading
  if (req.method === 'GET' && !what) {
    const own = Object.values(db.posts)
      .filter((p) => p.published && !p.deleted)
      .map((p) => ownPostView(p));
    const fromFeeds = (await Promise.all(db.feeds.map(readFeed))).flatMap((f) => f.items);
    const posts = [...own, ...fromFeeds.map(({ html, ...rest }) => rest)].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 60);
    res.setHeader('cache-control', 'public, max-age=60');
    return json(res, { posts, writers: db.feeds.map((f) => f.name) });
  }
  if (req.method === 'GET' && what === 'videos') {
    const videos = (await Promise.all((db.channels || []).map(readChannel))).flatMap((c) => c.items);
    res.setHeader('cache-control', 'public, max-age=60');
    // Long videos first, newest first; Shorts after them
    return json(res, { videos: videos.sort((a, b) => a.short - b.short || b.date.localeCompare(a.date)).slice(0, 60) });
  }
  if (what === 'moodboards') {
    // The moodboard of the month: the team fills a board through the month (Moodboards > New month... starts one
    // with the mood lanes), and /cities/moodboard shows it as a wall visitors filter by mood, play and react to.
    // A month drops out when its board is deleted or its public link is turned off.
    const live = async (month) => {
      const m = own(db.moodboards || {}, month);
      const l = m && (await loadBoardLinks())[m.token];
      if (!l || l.revoked || (l.expires && Date.parse(l.expires) < Date.now())) return null;
      const b = await loadBoard(m.board).catch(() => null);
      return b && { m, b };
    };
    if (req.method === 'GET' && !id) {
      const months = [];
      for (const month of Object.keys(db.moodboards || {})) {
        const hit = await live(month);
        if (hit) months.push({ month, name: hit.b.meta.name, note: hit.m.note });
      }
      res.setHeader('cache-control', 'public, max-age=60');
      return json(res, { months: months.sort((a, b) => b.month.localeCompare(a.month)) });
    }
    const { m, b } = (await live(id)) || fail(404, 'No moodboard for that month');
    if (req.method === 'GET') {
      res.setHeader('cache-control', 'public, max-age=30');
      return json(res, { month: id, name: b.meta.name, note: m.note, board: `/b/${m.token}`, drops: moodDrops(b, m) });
    }
    if (req.method === 'POST') {
      // A visitor's reaction: one of the four moods, a few hundred an hour per address at most
      const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
      const t = moodTaps.get(ip);
      const taps = t && Date.now() - t.since < 60 * 60_000 ? t : { n: 0, since: Date.now() };
      if (taps.n >= 300) fail(429, 'Easy there. Try again in a while.');
      moodTaps.set(ip, { ...taps, n: taps.n + 1 });
      const q = await jsonBody(req);
      if (!MOODS.some(([k]) => k === q.mood)) fail(400, 'Unknown mood');
      if (!b.items.has(q.item)) fail(404, 'No such drop');
      const counts = ((m.reactions ??= {})[q.item] ??= {});
      counts[q.mood] = (counts[q.mood] || 0) + 1;
      saveBlog();
      return json(res, counts);
    }
    fail(404, 'Not found');
  }
  if (req.method === 'GET' && what === 'notes') {
    const byId = new Map((await Promise.all(db.feeds.map(readNotes))).flat().map((n) => [n.id, n])); // a writer on two feeds shows once
    const notes = [...byId.values()].sort((a, b) => b.date.localeCompare(a.date));
    res.setHeader('cache-control', 'public, max-age=60');
    return json(res, { notes: notes.slice(0, 80) });
  }
  if (req.method === 'GET' && what === 'post') {
    // /api/blog/post/<our slug or id>  or  /api/blog/post/<substack publication>/<post slug>
    const second = url.pathname.split('/')[5];
    if (second) {
      const want = `/cities/${id}/${second}`;
      const hit = (await Promise.all(db.feeds.map(readFeed))).flatMap((f) => f.items).find((i) => i.url === want);
      return hit ? json(res, hit) : fail(404, 'No such post');
    }
    const p = Object.values(db.posts).find((x) => x.published && !x.deleted && (x.slug === id || x.id === id)) || fail(404, 'No such post');
    return json(res, ownPostView(p, true));
  }
  if (req.method === 'GET' && what === 'people') {
    const live = Object.values(db.people || {}).filter((x) => x.published && !x.deleted);
    if (!id) return json(res, { people: live.sort((a, b) => a.name.localeCompare(b.name)).map((x) => personView(x)) });
    const x = live.find((x) => x.slug === id) || fail(404, 'No such person');
    const stories = Object.values(db.posts)
      .filter((p) => p.published && !p.deleted && (p.people || []).includes(x.id))
      .sort((a, b) => b.published.localeCompare(a.published))
      .map((p) => ownPostView(p));
    return json(res, { ...personView(x, true), stories });
  }
  if (req.method === 'GET' && what === 'images') return stream(req, res, url.searchParams, join(DATA, 'blog', 'images', safeName(id)));

  // Writing: any member starts drafts (the /write page) and sends them in; admins publish and manage the rest
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  if (req.method === 'GET' && what === 'mine')
    return json(
      res,
      Object.values(db.posts)
        .filter((p) => !p.deleted && p.owner === user.username)
        .sort((a, b) => b.created.localeCompare(a.created)),
    );
  if (!user.admin && what !== 'posts' && !(what === 'images' && req.method === 'PUT')) fail(403, 'Only admins can manage CITIES');
  if (req.method === 'GET' && what === 'admin') {
    const feeds = await Promise.all(
      db.feeds.map(async (f) => ({ ...f, ...(({ error, items }) => ({ error, posts: items.length }))(await readFeed(f)) })),
    );
    const channels = await Promise.all(
      (db.channels || []).map(async (c) => ({ ...c, ...(({ error, items }) => ({ error, videos: items.length }))(await readChannel(c)) })),
    );
    return json(res, {
      feeds,
      channels,
      posts: Object.values(db.posts)
        .filter((p) => !p.deleted)
        .sort((a, b) => b.created.localeCompare(a.created)),
      people: Object.values(db.people || {})
        .filter((x) => !x.deleted)
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
  }
  if (what === 'feeds' && req.method === 'POST') {
    const input = await jsonBody(req);
    const u = feedUrl(input.url);
    if (db.feeds.some((f) => f.url === u)) fail(409, 'Already added');
    feedCache.delete(u);
    const feed = {
      url: u,
      name:
        String(input.name || '')
          .trim()
          .slice(0, 80) || new URL(u).hostname.replace(/\.substack\.com$/, ''),
      added: new Date().toISOString(),
    };
    const check = await readFeed(feed);
    if (check.error && !check.items.length) fail(400, `Couldn't read that feed (${check.error}). Check the name or link.`);
    db.feeds.push(feed);
    saveBlog();
    return json(res, { ...feed, posts: check.items.length });
  }
  if (what === 'feeds' && req.method === 'DELETE') {
    const u = url.searchParams.get('url');
    db.feeds = db.feeds.filter((f) => f.url !== u);
    saveBlog();
    return json(res, { ok: true });
  }
  if (what === 'channels' && req.method === 'POST') {
    const input = await jsonBody(req);
    const id = await youtubeChannelId(input.url);
    db.channels ??= [];
    if (db.channels.some((c) => c.id === id)) fail(409, 'Already added');
    const ch = { id, name: '', added: new Date().toISOString() };
    const check = await readChannel(ch);
    if (check.error && !check.items.length) fail(400, `Couldn't read that channel's videos (${check.error})`);
    ch.name =
      String(input.name || '')
        .trim()
        .slice(0, 80) ||
      check.items[0]?.channel ||
      id;
    db.channels.push(ch);
    saveBlog();
    return json(res, { ...ch, videos: check.items.length });
  }
  if (what === 'channels' && req.method === 'DELETE') {
    db.channels = (db.channels || []).filter((c) => c.id !== url.searchParams.get('id'));
    saveBlog();
    return json(res, { ok: true });
  }
  if (what === 'images' && req.method === 'PUT') {
    const name = safeName(url.searchParams.get('name'));
    if (!THUMBABLE.has(extname(name).toLowerCase())) fail(400, 'Cover images must be pictures');
    await mkdir(join(DATA, 'blog', 'images'), { recursive: true });
    const id = randomUUID().slice(0, 12);
    const original = join(DATA, 'blog', 'images', `${id}-original${extname(name).toLowerCase()}`); // kept as uploaded
    await pipeline(req, createWriteStream(original));
    const img = await imageInput(original, (await stat(original)).size).catch(() => fail(400, "That picture couldn't be read"));
    await img
      .rotate()
      .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toFile(join(DATA, 'blog', 'images', `${id}.webp`));
    return json(res, { url: `/api/blog/images/${id}.webp` });
  }
  if (what === 'people') {
    // Admins add the people CITIES interviews; a page goes public at /cities/heart/<name> once published
    const input = req.method === 'POST' || req.method === 'PATCH' ? await jsonBody(req) : {};
    const text = (v, n) =>
      String(v ?? '')
        .trim()
        .slice(0, n);
    const list = (v) => (Array.isArray(v) ? v.slice(0, 12) : []);
    const apply = (x) => {
      if (input.name !== undefined) x.name = text(input.name, 100) || x.name;
      if (input.role !== undefined) x.role = text(input.role, 160);
      if (input.info !== undefined) x.info = text(input.info, 5000);
      if (input.note !== undefined) x.note = text(input.note, 50_000);
      if (input.portraits !== undefined) x.portraits = list(input.portraits).filter((u) => /^\/api\/blog\/images\/[\w-]+\.webp$/.test(u));
      if (input.links !== undefined)
        x.links = list(input.links)
          .map((v) => publicLink('website', v))
          .filter(Boolean);
      if (input.published !== undefined) x.published = !!input.published;
      // Like posts, the address is fixed once the page is first published, so shared links keep working
      if (x.published && !x.slug) {
        const base = slugify(x.name) || x.id;
        x.slug = Object.values(db.people).some((o) => o.slug === base) ? `${base}-${x.id.slice(0, 4)}` : base;
      }
      x.updated = new Date().toISOString();
    };
    db.people ??= {};
    if (req.method === 'POST' && !id) {
      const x = {
        id: randomUUID().slice(0, 10),
        name: 'New person',
        portraits: [],
        links: [],
        published: false,
        created: new Date().toISOString(),
      };
      apply(x);
      db.people[x.id] = x;
      saveBlog();
      return json(res, x);
    }
    const x = (own(db.people, id) && !db.people[id].deleted && db.people[id]) || fail(404, 'No such person');
    if (req.method === 'PATCH') apply(x);
    else if (req.method === 'DELETE')
      x.deleted = new Date().toISOString(); // hidden, kept in the file
    else fail(404, 'Unknown blog action');
    saveBlog();
    return json(res, x);
  }
  if (what === 'posts') {
    const input = req.method === 'POST' || req.method === 'PATCH' ? await jsonBody(req) : {};
    const apply = (p) => {
      if (input.title !== undefined) p.title = String(input.title).trim().slice(0, 200) || p.title;
      if (input.body !== undefined) p.body = String(input.body).slice(0, 100_000);
      if (input.author !== undefined) p.author = String(input.author).trim().slice(0, 80) || p.author;
      if (input.image !== undefined) p.image = input.image && /^\/api\/blog\/images\/[\w-]+\.webp$/.test(input.image) ? input.image : null;
      if (input.line !== undefined) p.line = BLOG_LINES.includes(input.line) ? input.line : 'heart';
      if (input.kind !== undefined) p.kind = HEART_KINDS.includes(input.kind) ? input.kind : null;
      // Who the story is about: links it to their page under Heart of the Cities, and theirs back to it
      if (input.people !== undefined)
        p.people = (Array.isArray(input.people) ? input.people : []).filter((i) => own(db.people || {}, i)).slice(0, 20);
      // The preface: one engaging line under the title, and what a shared link shows
      if (input.preface !== undefined)
        p.preface = String(input.preface ?? '')
          .trim()
          .slice(0, 300);
      // A public release's streaming links, shown as a "Listen" card under the post
      if (input.release !== undefined) p.release = /^[\w-]{1,80}$/.test(input.release || '') ? input.release : null;
      // A Shop item featured in the post (a garment in a vlog or a lookbook), shown as a card with a buy link
      if (input.product !== undefined) p.product = /^[\w-]{1,80}$/.test(input.product || '') ? input.product : null;
      if (input.published !== undefined && user.admin) p.published = input.published ? p.published || new Date().toISOString() : null;
      // A readable address, fixed once published so shared links keep working: /cities/why-culture-matters
      if (p.published && !p.slug) {
        const base = slugify(p.title) || p.id;
        const taken = new Set([...Object.values(db.posts).map((x) => x.slug), ...BLOG_RESERVED]);
        p.slug = taken.has(base) ? `${base}-${p.id.slice(0, 4)}` : base;
      }
      p.updated = new Date().toISOString();
    };
    if (req.method === 'POST' && !id) {
      const p = {
        id: randomUUID().slice(0, 10),
        title: 'Untitled',
        body: '',
        author: user.username,
        owner: user.username,
        line: 'heart',
        image: null,
        published: null,
        created: new Date().toISOString(),
      };
      apply(p);
      db.posts[p.id] = p;
      saveBlog();
      return json(res, p);
    }
    const p = (own(db.posts, id) && !db.posts[id].deleted && db.posts[id]) || fail(404, 'No such post');
    if (!user.admin && (p.owner !== user.username || p.published)) fail(403, 'You can change your own drafts until they are published');
    if (req.method === 'PATCH') {
      apply(p);
      if (input.submitted && !p.submitted) {
        // "Send to the editors": every admin hears about it; they publish from Admin Panel > CITIES
        p.submitted = new Date().toISOString();
        for (const a of cfg.admins) if (a !== user.username) await notify(a, `${user.username} sent a draft for CITIES: "${p.title}"`, {});
      }
      saveBlog();
      return json(res, p);
    }
    if (req.method === 'DELETE') {
      p.deleted = new Date().toISOString(); // hidden, kept in the file
      saveBlog();
      return json(res, { ok: true });
    }
  }
  fail(404, 'Unknown blog action');
}

// ── /api/public: the front door for visitors without an account — data/front.json ──
// The Welcome window shows the intro (edited in the Admin Panel), the latest writing, upcoming timeline entries
// and releases that were explicitly marked public, and a "Join the Village" form. Nothing is public by default.
let frontDb = null;
let frontSaved = Promise.resolve();
const loadFront = async () =>
  (frontDb ??= await readJson('front.json', {
    intro:
      'Sanktuary is a creative home out of the Twin Cities: music, art, fashion and film, built with the people around us. Have a look around, read what we are writing, and if you want in, join the Village.',
    joins: {},
  }));
const saveFront = () => (frontSaved = frontSaved.then(() => saveJson('front.json', frontDb)).catch(console.error));
const joinTries = new Map(); // ip -> { n, since }
const JOIN_STATUSES = ['New', 'Contacted', 'Agreement sent', 'Signed', 'Event done', 'Joined', 'Archived'];

async function latestPosts(n) {
  const blog = await loadBlog();
  const own = Object.values(blog.posts)
    .filter((p) => p.published && !p.deleted)
    .map((p) => ownPostView(p));
  const fromFeeds = (await Promise.all(blog.feeds.map(readFeed))).flatMap((f) => f.items);
  return [...own, ...fromFeeds].sort((a, b) => b.date.localeCompare(a.date)).slice(0, n);
}

/** A profile link as a safe http(s) URL ("@hima" -> https://instagram.com/hima), or null. */
// Where artists keep their work: a full link, or for these a bare handle ("@name" or "name") after the prefix
const PROFILE_LINKS = {
  spotify: '',
  appleMusic: '',
  youtube: 'https://youtube.com/@',
  soundcloud: 'https://soundcloud.com/',
  bandcamp: '',
  audiomack: 'https://audiomack.com/',
  bandlab: 'https://bandlab.com/',
  tiktok: 'https://tiktok.com/@',
  instagram: 'https://instagram.com/',
  x: 'https://x.com/',
  website: '',
};
function publicLink(kind, v) {
  v = String(v || '').trim();
  if (!v) return null;
  const u = /^https?:\/\//i.test(v) ? v : PROFILE_LINKS[kind] ? PROFILE_LINKS[kind] + v.replace(/^@/, '') : `https://${v}`;
  try {
    const x = new URL(u);
    return ['https:', 'http:'].includes(x.protocol) ? x.href : null;
  } catch {
    return null;
  }
}

// Current members (from Clerk), cached so the public directory doesn't ask Clerk on every visit. A profile
// left behind by someone who was removed never shows, even if it was marked listed.
let membersCache = { at: 0, names: new Set() };
async function currentMembers() {
  if (Date.now() - membersCache.at < 5 * 60_000) return membersCache.names;
  const r = await clerk('/users?limit=100&order_by=-created_at').catch(() => null);
  if (!r?.ok) return membersCache.names; // Clerk unreachable: keep the last list
  membersCache = { at: Date.now(), names: new Set((await r.json()).map((u) => u.username).filter(Boolean)) };
  return membersCache.names;
}

/** Everyone who chose "Show me in the public directory": name, role, bio, links and whether there's a picture. */
/** Songs on public release pages, per member on their master split: the "Credited on" list of their public card. */
async function publicCredits() {
  const db = await publicTracks();
  const out = {};
  for (const t of Object.values(db.tracks)) {
    const r = db.releases[t.release];
    if (t.deleted || !t.onPage || !publicRelease(r)) continue;
    for (const x of t.master?.splits || [])
      if (x.member)
        (out[x.member] ??= []).push({
          song: t.title,
          role: x.role,
          release: r.title,
          url: `/release/${r.slug}/${slugify(t.title) || t.id}`,
        });
  }
  return out;
}

async function listedPeople() {
  const members = await currentMembers();
  const credits = await publicCredits();
  const files = (await readdir(join(DATA, 'profiles')).catch(() => [])).filter((f) => f.endsWith('.json'));
  const people = [];
  for (const f of files) {
    const username = f.slice(0, -5);
    if (!members.has(username)) continue;
    const p = await readJson(`profiles/${f}`, {});
    if (p.listed !== true) continue;
    people.push({
      username,
      displayName: p.displayName || username,
      role: p.role || '',
      bio: p.bio || '',
      links: Object.fromEntries(
        Object.keys(PROFILE_LINKS)
          .map((k) => [k, publicLink(k, p[k])])
          .filter(([, v]) => v),
      ),
      avatar: !!p.photo && existsSync(join(DATA, 'profiles', 'photos', `${username}.webp`)), // the public photo, never the internal avatar
      bookable: p.bookable === true, // "Take bookings through Sanktuary": a Book button on their public card
      portfolio: p.portfolio?.live === true, // a link to /portfolios/<username> on their card
      credits: credits[username] || [],
    });
  }
  return people.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

async function publicApi(req, res, url) {
  const front = await loadFront();
  const [, , , what, who] = url.pathname.split('/');
  if (what === 'songs' && req.method === 'GET') {
    res.setHeader('cache-control', 'no-store');
    const db = await loadTracks();
    const items = [];
    for (const t of Object.values(db.tracks)) {
      if (t.deleted || t.release !== null || t.status !== 'Out' || !Array.isArray(t.credits)) continue;
      const asset = (kind, id) => {
        const f = t.assets?.find((a) => !a.removed && a.kind === kind && a.id === id);
        return f && '/api/public/songs/' + t.id + '/' + f.id;
      };
      const audio = asset('Versions', t.publishedBounce),
        art = asset('Art', t.cover);
      if (who && t.id === who && [audio, art].includes(url.pathname))
        return stream(req, res, new URLSearchParams(), join(DATA, 'song-files', t.id, url.pathname.split('/').pop()));
      items.push({ title: t.title, by: t.credits.map((c) => c.name).join(', '), kind: 'Song', station: 'Out', audio, art });
    }
    if (who) fail(404, 'Release unavailable');
    return json(res, { items: items.reverse() });
  }

  // The public directory (My Computer): only what was explicitly made public, plus the shop and writing
  if (req.method === 'GET' && what === 'story') return storyPublic(req, res, url);
  if (req.method === 'GET' && what === 'release') return releasePublic(req, res, url);
  if (req.method === 'GET' && what === 'portfolio') return portfolioPublic(req, res);
  if (req.method === 'GET' && what === 'portfolios') return portfoliosPublic(req, res, who, ...url.pathname.split('/').slice(5));
  if (req.method === 'GET' && what === 'library' && !who) {
    // CITIES' Library page: the books and classics the team recommends. The team's own archive stays inside.
    res.setHeader('cache-control', 'public, max-age=60');
    return json(res, {
      items: Object.values((await loadLibrary()).items)
        .filter((i) => !i.deleted && i.kind !== 'Archive')
        .sort((a, b) => b.cosigns.length - a.cosigns.length || b.created.localeCompare(a.created))
        .map(({ id, kind, title, by, year, blurb, link, addedBy, cosigns, audio, station }) => ({
          kind,
          station: kind === 'Classic' ? station || 'Renaissance' : undefined,
          title,
          by,
          year,
          blurb,
          link,
          addedBy,
          cosigns,
          audio: audio ? `/api/public/library/${id}` : null,
        })),
    });
  }
  if (req.method === 'GET' && what === 'library' && who) {
    const i = Object.values((await loadLibrary()).items).find((i) => i.id === who && !i.deleted && i.kind !== 'Archive' && i.audio);
    return i ? stream(req, res, url.searchParams, libAudio(i)) : fail(404, 'Not found');
  }
  if (req.method === 'GET' && what === 'directory') {
    const today = localDate();
    const tdb = await publicTracks();
    const count = (r) => Object.values(tdb.tracks).filter((t) => t.release === r.id && !t.deleted).length;
    const events = Object.values((await loadTimeline()).items)
      .filter((i) => i.public && !i.members && i.status !== 'Cancelled')
      .sort((a, b) => a.start.localeCompare(b.start))
      .map((i) => ({
        title: i.title,
        kind: i.kind,
        start: i.start,
        end: i.end,
        time: i.time || '',
        location: i.location,
        link: i.link || null,
        past: (i.end || i.start) < today,
        recap: i.recap || '',
      }));
    res.setHeader('cache-control', 'public, max-age=60');
    return json(res, {
      intro: front.intro,
      people: await listedPeople(),
      releases: Object.values(tdb.releases)
        .filter((r) => r.public && !r.deleted && !r.members)
        .map((r) => ({ title: r.title, kind: r.kind, date: r.date, tracks: count(r), slug: r.slug || null }))
        .sort((a, b) => (b.date || '9').localeCompare(a.date || '9')),
      // Visitors see what's coming plus a recap of the last one, not the whole history
      events: [...events.filter((e) => !e.past), ...events.filter((e) => e.past).slice(-1)],
      posts: await latestPosts(12),
      products: Object.values((await loadShop()).products)
        .filter((p) => p.active && !p.deleted)
        .map((p) => productView(p)),
      pools: Object.values((await loadPools()).pools)
        .filter((p) => p.public && p.open && !p.deleted)
        .map((p) => (({ slug, title, goal, raised, supporters }) => ({ slug, title, goal, raised, supporters }))(poolView(p))),
      stories: Object.values((await loadStories()).stories)
        .filter((st) => st.public && !st.deleted)
        .map((st) => ({ slug: st.slug, title: st.title, subtitle: st.subtitle, count: st.items.filter((i) => !i.hidden).length })),
    });
  }
  if (req.method === 'GET' && what === 'avatar') {
    const name = /^[\w.-]{1,64}$/.test(who || '') ? who : fail(404, 'Not found');
    // the public photo of someone in the directory or with a live portfolio
    if (![...(await listedPeople()), ...(await livePortfolios())].some((p) => p.username === name && (p.avatar || p.photo)))
      fail(404, 'Not found');
    res.setHeader('cache-control', 'public, max-age=300');
    return stream(req, res, url.searchParams, join(DATA, 'profiles', 'photos', `${name}.webp`));
  }
  if (req.method === 'GET' && !what) {
    const today = localDate();
    const posts = await latestPosts(3);
    const events = Object.values((await loadTimeline()).items)
      .filter((i) => i.public && !i.members && i.status !== 'Cancelled' && (i.end || i.start) >= today)
      .sort((a, b) => a.start.localeCompare(b.start))
      .slice(0, 6)
      .map((i) => ({ title: i.title, kind: i.kind, start: i.start, end: i.end, location: i.location, link: i.link || null }));
    const releases = Object.values((await loadTracks()).releases)
      .filter((r) => r.public && !r.deleted && !r.members)
      .map((r) => ({ title: r.title, kind: r.kind, date: r.date }))
      .sort((a, b) => (a.date || '9').localeCompare(b.date || '9'));
    const pools = Object.values((await loadPools()).pools)
      .filter((p) => p.public && p.open && !p.deleted)
      .map((p) => (({ slug, title, goal, raised, supporters }) => ({ slug, title, goal, raised, supporters }))(poolView(p)));
    res.setHeader('cache-control', 'public, max-age=60');
    return json(res, { intro: front.intro, posts, events, releases, pools });
  }
  // Visitor forms (join, book): 5 an hour per address and form, a hidden honeypot field, a name and a real-looking email
  const visitor = async (form) => {
    // cf-connecting-ip can be trusted because the server only listens on 127.0.0.1, behind the Cloudflare tunnel
    const ip = `${form}:${req.headers['cf-connecting-ip'] || req.socket.remoteAddress}`;
    const t = joinTries.get(ip);
    const tries = t && Date.now() - t.since < 60 * 60_000 ? t : { n: 0, since: Date.now() };
    if (tries.n >= 5) fail(429, 'Thanks! We already got your note. Try again later if you need to.');
    if (joinTries.size > 5000) for (const [k, x] of joinTries) if (Date.now() - x.since > 60 * 60_000) joinTries.delete(k);
    joinTries.set(ip, { ...tries, n: tries.n + 1 });
    const input = await jsonBody(req);
    if (input.website) return null; // honeypot: people never fill the hidden field, bots do
    const name =
      String(input.name || '')
        .trim()
        .slice(0, 100) || fail(400, 'Tell us your name');
    const email = String(input.email || '')
      .trim()
      .slice(0, 200);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'That email address looks wrong');
    return { input, name, email };
  };
  if (req.method === 'POST' && what === 'book') {
    // "Book [artist]": a booking request for someone listed publicly who takes bookings, to the agency (admins) and them
    const v = await visitor('book');
    if (!v) return json(res, { ok: true });
    const { input, name, email } = v;
    const artist = (await listedPeople()).find((p) => p.bookable && p.username === input.artist) || fail(400, 'Pick who you want to book');
    const text = (k, max) =>
      String(input[k] || '')
        .trim()
        .slice(0, max);
    const b = {
      id: randomUUID().slice(0, 10),
      artist: artist.username,
      name,
      email,
      // a real calendar day (not "2026-02-30"), today or later
      date:
        typeof input.date === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(input.date) &&
        !isNaN(Date.parse(`${input.date}T00:00:00Z`)) &&
        new Date(`${input.date}T00:00:00Z`).toISOString().slice(0, 10) === input.date &&
        input.date >= localDate()
          ? input.date
          : null,
      event: text('event', 200),
      location: text('location', 200),
      budget: text('budget', 60),
      message: text('message', 2000),
      at: new Date().toISOString(),
      status: 'New',
    };
    front.bookings ??= {};
    // A flood aimed at one artist (many addresses at once) is still kept, but only the first 10 a day notify anyone
    const today = Object.values(front.bookings).filter((x) => x.artist === artist.username && Date.now() - Date.parse(x.at) < 864e5).length;
    front.bookings[b.id] = b;
    saveFront();
    if (today >= 10) return json(res, { ok: true });
    const cfg = await loadConfig();
    const note = `Booking request for ${artist.displayName} from ${name}${b.date ? ` for ${b.date}` : ''}${b.event ? `: ${b.event}` : ''}${b.location ? ` in ${b.location}` : ''}.`;
    for (const u of cfg.admins) await notify(u, `${note} See Admin Panel > Front page.`, {});
    if (!cfg.admins.includes(artist.username))
      await notify(artist.username, `${note} The Sanktuary team has the details and will follow up with you.`, {});
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && what === 'join') {
    const v = await visitor('join');
    if (!v) return json(res, { ok: true });
    const { input, name, email } = v;
    const j = {
      id: randomUUID().slice(0, 10),
      name,
      email,
      role: String(input.role || '').slice(0, 60),
      links: String(input.links || '').slice(0, 300),
      message: String(input.message || '').slice(0, 2000),
      artwork: String(input.artwork || '').slice(0, 2000),
      needs: String(input.needs || '').slice(0, 1000),
      availability: String(input.availability || '').slice(0, 500),
      at: new Date().toISOString(),
      status: 'New',
    };
    // Asked from a shared board: name the board, and its owner hears about it too
    const shared = input.board ? await sharedBoard(String(input.board)).catch(() => null) : null;
    if (shared) Object.assign(j, { board: shared.l.board, boardName: shared.b.meta.name });
    front.joins[j.id] = j;
    saveFront();
    const cfg = await loadConfig();
    if (shared)
      for (const a of new Set([...cfg.admins, shared.b.meta.owner]))
        await notify(
          a,
          `${name} (${email}) asked for an account and access to the board "${j.boardName}". Admins make the account in Admin Panel; the board's owner adds them to it.`,
          {},
        );
    else
      for (const a of cfg.admins)
        await notify(a, `${name} wants to join the Village${j.role ? ` (${j.role})` : ''}. See Admin Panel > Front page.`, {});
    return json(res, { ok: true });
  }
  // Admins: edit the intro, read and answer join requests
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  if (!user.admin) fail(403, 'Administrators only');
  if (req.method === 'GET' && what === 'admin')
    return json(res, {
      intro: front.intro,
      portfolio: front.portfolio || {},
      welcome: front.welcome || { subject: '', body: '' },
      mail: mailReady(),
      joins: Object.values(front.joins).sort((a, b) => b.at.localeCompare(a.at)),
      bookings: Object.values(front.bookings || {}).sort((a, b) => b.at.localeCompare(a.at)),
    });
  if (req.method === 'PATCH' && what === 'admin') {
    const input = await jsonBody(req);
    if (input.intro !== undefined) front.intro = String(input.intro).slice(0, 3000);
    if (input.portfolio && typeof input.portfolio === 'object') {
      const limits = { name: 100, tagline: 200, statement: 6000, bio: 6000, contact: 300, links: 2000 };
      front.portfolio = Object.fromEntries(
        Object.entries(limits).map(([k, max]) => [k, String(input.portfolio[k] ?? front.portfolio?.[k] ?? '').slice(0, max)]),
      );
    }
    if (input.welcome && typeof input.welcome === 'object')
      front.welcome = { subject: String(input.welcome.subject ?? '').slice(0, 150), body: String(input.welcome.body ?? '').slice(0, 6000) };
    // Artist onboarding: hello -> agreement -> signed (the welcome email goes out once) -> event day
    const j = input.join && own(front.joins, input.join.id) && front.joins[input.join.id];
    if (j && input.join.event !== undefined) j.event = String(input.join.event).slice(0, 200);
    if (j && input.join.eventDate !== undefined) j.eventDate = /^\d{4}-\d{2}-\d{2}$/.test(input.join.eventDate) ? input.join.eventDate : '';
    if (j && JOIN_STATUSES.includes(input.join.status)) j.status = input.join.status;
    let welcome = null;
    if (j && j.status === 'Signed' && !j.welcomed && front.welcome?.body?.trim()) {
      const fill = (t) =>
        t
          .replace(/\{event\}/g, j.event || 'the event')
          .replace(/\{date\}/g, j.eventDate || 'the date we agreed')
          .replace(/\{name\}/g, j.name.split(' ')[0]);
      j.welcomed = new Date().toISOString(); // before the send, so a double click never mails twice
      welcome = mailReady()
        ? await sendMail(
            { email: j.email, name: j.name.split(' ')[0] },
            fill(front.welcome.subject || 'Welcome to Sanktuary'),
            fill(front.welcome.body),
            siteOrigin(req),
          )
            .then(() => 'sent')
            .catch((e) => (delete j.welcomed, e.message))
        : (delete j.welcomed, 'Email isn’t set up on the server yet (RESEND_API_KEY / MAIL_FROM)');
    }
    const booking = input.booking && own(front.bookings, input.booking.id);
    if (booking && ['New', 'Contacted', 'Confirmed', 'Declined', 'Archived'].includes(input.booking.status))
      booking.status = input.booking.status;
    saveFront();
    return json(res, { ok: true, welcome });
  }
  fail(404, 'Not found');
}

// ── Stripe (payments for the pool, and later the shop) ─────────────────
// Needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET in .env. Card details only ever go to Stripe's own Checkout
// page; money is counted only when Stripe's signed webhook confirms the payment. No Stripe library: two calls.
const STRIPE = process.env.STRIPE_API_URL || 'https://api.stripe.com/v1'; // overridable so tests can use a fake
const stripeReady = () => !!process.env.STRIPE_SECRET_KEY;
async function stripe(path, form) {
  const body = new URLSearchParams();
  const add = (prefix, v) =>
    v !== null && typeof v === 'object'
      ? Object.entries(v).forEach(([k, x]) => add(prefix ? `${prefix}[${k}]` : k, x))
      : v !== undefined && body.append(prefix, String(v));
  add('', form);
  const r = await fetch(STRIPE + path, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`, 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const out = await r.json();
  if (!r.ok) fail(502, `Stripe: ${out.error?.message || r.status}`);
  return out;
}
/** Stripe-Signature: t=<time>,v1=<hmac of "t.body"> — refuse anything unsigned, forged or older than 5 minutes. */
function stripeEvent(raw, header) {
  const parts = Object.fromEntries(
    String(header || '')
      .split(',')
      .map((kv) => kv.split('=')),
  );
  const expected = createHmac('sha256', process.env.STRIPE_WEBHOOK_SECRET || '')
    .update(`${parts.t}.${raw}`)
    .digest('hex');
  const ok = parts.v1 && parts.v1.length === expected.length && timingSafeEqual(Buffer.from(parts.v1), Buffer.from(expected));
  if (!process.env.STRIPE_WEBHOOK_SECRET || !ok || Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) fail(400, 'Bad signature');
  return JSON.parse(raw);
}
const siteOrigin = (req) => (SITE_ORIGINS[0] || `http://${req.headers.host}`).replace(/\/$/, '');

// ── /api/pools: the team money pool — data/pools.json ──
// Goals the team (and fans, when public) put money toward: a challenge, an event, gear. Public counter and
// progress bar; supporters can stay anonymous. Admins can add cash / Zelle contributions by hand.
let poolsDb = null;
let poolsSaved = Promise.resolve();
const loadPools = async () => (poolsDb ??= await readJson('pools.json', { pools: {}, handled: [] }));
const savePools = () => (poolsSaved = poolsSaved.then(() => saveJson('pools.json', poolsDb)).catch(console.error));
const poolView = (p, admin) => ({
  id: p.id,
  slug: p.slug,
  title: p.title,
  description: p.description,
  goal: p.goal,
  deadline: p.deadline,
  public: p.public,
  open: p.open,
  raised: p.contributions.reduce((n, c) => n + c.amount, 0),
  supporters: p.contributions.length,
  recent: p.contributions
    .slice(-12)
    .reverse()
    .map((c) => ({
      name: c.anonymous ? 'Anonymous' : c.name,
      amount: c.amount,
      message: c.message,
      at: c.at,
      ...(admin ? { how: c.how } : {}),
    })),
  payments: stripeReady(),
});

async function poolsApi(req, res, url) {
  const db = await loadPools();
  const [, , , id, action] = url.pathname.split('/'); // /api/pools/<id|slug>/<give>
  const cfg = await loadConfig();
  let user = null;
  try {
    user = await currentUser(req, url, cfg);
  } catch {} // visitors can see and give to public pools

  const find = (key) =>
    Object.values(db.pools).find((p) => !p.deleted && (p.id === key || p.slug === key) && (p.public || user)) || fail(404, 'No such pool');
  if (req.method === 'GET' && !id) {
    return json(
      res,
      Object.values(db.pools)
        .filter((p) => !p.deleted && (p.public || user))
        .map((p) => poolView(p, user?.admin)),
    );
  }
  if (req.method === 'GET' && id) return json(res, poolView(find(id), user?.admin));

  if (req.method === 'POST' && action === 'give') {
    const p = find(id);
    if (!p.open) fail(409, 'This pool is closed');
    if (!stripeReady()) fail(503, "Payments aren't set up yet");
    const input = await jsonBody(req);
    const amount = Math.round(Number(input.amount) * 100) / 100;
    if (!(amount >= 1 && amount <= 10000)) fail(400, 'Give between $1 and $10,000');
    const session = await stripe('/checkout/sessions', {
      mode: 'payment',
      line_items: {
        0: {
          quantity: 1,
          price_data: { currency: 'usd', unit_amount: Math.round(amount * 100), product_data: { name: `Sanktuary pool: ${p.title}` } },
        },
      },
      success_url: `${siteOrigin(req)}/pool/${p.slug}?thanks=1`,
      cancel_url: `${siteOrigin(req)}/pool/${p.slug}`,
      metadata: {
        pool: p.id,
        name: String(input.name || user?.username || '').slice(0, 60),
        anonymous: input.anonymous ? '1' : '',
        message: String(input.message || '').slice(0, 200),
      },
    });
    return json(res, { url: session.url });
  }

  if (!user?.admin) fail(user ? 403 : 401, 'Only admins can set up pools');
  if (req.method === 'POST' && !id) {
    const input = await jsonBody(req);
    const title =
      String(input.title || '')
        .trim()
        .slice(0, 100) || fail(400, 'Give the pool a name');
    const base = slugify(title) || randomUUID().slice(0, 6);
    const slug = Object.values(db.pools).some((x) => x.slug === base) ? `${base}-${randomUUID().slice(0, 4)}` : base;
    const p = {
      id: randomUUID().slice(0, 10),
      slug,
      title,
      description: '',
      goal: 0,
      deadline: null,
      public: false,
      open: true,
      contributions: [],
      created: new Date().toISOString(),
      createdBy: user.username,
    };
    db.pools[p.id] = p;
    savePools();
    return json(res, poolView(p, true));
  }
  const p = find(id);
  if (req.method === 'PATCH') {
    const input = await jsonBody(req);
    if (input.title !== undefined) p.title = String(input.title).trim().slice(0, 100) || p.title;
    if (input.description !== undefined) p.description = String(input.description).slice(0, 3000);
    if (input.goal !== undefined) p.goal = Math.max(0, money(input.goal));
    if (input.deadline !== undefined) p.deadline = dateOrNull(input.deadline);
    if (input.public !== undefined) p.public = !!input.public;
    if (input.open !== undefined) p.open = !!input.open;
    savePools();
    return json(res, poolView(p, true));
  }
  if (req.method === 'POST' && action === 'manual') {
    // Cash, Zelle, Venmo... given outside Stripe, so the counter stays honest
    const input = await jsonBody(req);
    const amount = money(input.amount);
    if (!(amount > 0)) fail(400, 'Amount must be more than 0');
    p.contributions.push({
      amount,
      name: String(input.name || 'Someone').slice(0, 60),
      anonymous: !!input.anonymous,
      message: String(input.message || '').slice(0, 200),
      at: new Date().toISOString(),
      how: `added by ${user.username}`,
    });
    savePools();
    return json(res, poolView(p, true));
  }
  if (req.method === 'DELETE') {
    p.deleted = new Date().toISOString(); // hidden, contributions kept
    savePools();
    return json(res, { ok: true });
  }
  fail(404, 'Unknown pool action');
}

/** Stripe calls this after a payment. Only signed events count, and each payment only once. */
async function stripeWebhook(req, res) {
  const raw = await body(req);
  const event = stripeEvent(raw, req.headers['stripe-signature']);
  if (event.type === 'checkout.session.completed') {
    const s = event.data.object;
    const db = await loadPools();
    const p = s.metadata?.pool && db.pools[s.metadata.pool];
    if (p && s.payment_status === 'paid' && !db.handled.includes(s.id)) {
      db.handled.push(s.id);
      const amount = (s.amount_total || 0) / 100;
      const name = s.metadata.name || s.customer_details?.name || 'Someone';
      p.contributions.push({
        amount,
        name,
        anonymous: !!s.metadata.anonymous,
        message: s.metadata.message || '',
        at: new Date().toISOString(),
        how: 'stripe',
        session: s.id,
      });
      savePools();
      const cfg = await loadConfig();
      for (const a of cfg.admins) await notify(a, `${s.metadata.anonymous ? 'Someone' : name} put $${amount} into "${p.title}".`, {});
    }
    if (s.metadata?.order) await shopPaid(s); // the shop (below)
    if (s.metadata?.invoice) await invoicePaid(s); // a business invoice paid from its link
  }
  if (event.type === 'checkout.session.expired' && event.data.object.metadata?.order) {
    // An abandoned checkout: its hold ends now (needs "checkout.session.expired" ticked on the Stripe webhook)
    const o = own((await loadShop()).orders, event.data.object.metadata.order);
    if (o?.status === 'Pending') {
      o.status = 'Expired';
      saveShop();
    }
  }
  return json(res, { received: true });
}

// ── /api/shop: merch and digital products — data/shop.json ──
// Physical items: Stripe collects the shipping address; orders show in the Business portal to fulfil.
// Digital items: the file (or folder) in a space is delivered as a private download link (the share-link
// system: 7 days, shown on the thank-you page). Stock counts down on each paid order.
let shopDb = null;
let shopSaved = Promise.resolve();
const loadShop = async () => (shopDb ??= await readJson('shop.json', { products: {}, orders: {} }));
const SHOP_IMAGE = /^\/api\/shop\/images\/[\w-]+\.webp$/;
/** A product picture from a photo (an upload, or a file in a space): 1600 px WebP, returns its URL. */
async function shopImage(file, id) {
  const img = await imageInput(file, (await stat(file)).size).catch(() => fail(400, "That picture couldn't be read"));
  await mkdir(join(DATA, 'shop', 'images'), { recursive: true });
  await img
    .rotate()
    .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 82 })
    .toFile(join(DATA, 'shop', 'images', `${id}.webp`));
  return `/api/shop/images/${id}.webp`;
}
const saveShop = () => (shopSaved = shopSaved.then(() => saveJson('shop.json', shopDb)).catch(console.error));
// What the shop sells; the storefront filters by these (labels live in store.html and the Admin Panel)
const SHOP_CATEGORIES = ['merch', 'prints', 'books', 'presets', 'vocal-chains', 'samples', 'software', 'courses', 'other'];
// Capsule drops: a product can go on sale at a set time (a countdown until then), belong to a named capsule, and
// retire to The Vault (a public gallery of past pieces, not for sale) when it sells out or is retired by hand.
// Checkout holds: an unpaid Stripe checkout holds its items for HOLD_MS (the session expires then), so a limited
// drop can't be oversold by people paying at the same time.
// Stripe stops taking payment at 31 minutes; the extra 14 are for a payment made at the last moment whose webhook
// is slow. An expired checkout ends its hold at once (checkout.session.expired); a late payment that finds the
// stock gone is marked Oversold for an admin to refund (shopPaid).
const HOLD_MS = 45 * 60_000;
const buyTries = new Map(); // hashed address -> { n, since }
/**
 * An address for limits: IPv4 as is; IPv6 cut to its /64 (one household or phone gets a whole /64), with "::"
 * expanded first so "2001:db8::a:b:c:d" and "2001:db8::1" are the same network.
 */
function net64(addr) {
  const a = addr
    .replace(/%.*$/, '')
    .replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')
    .toLowerCase();
  if (!a.includes(':')) return a;
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const groups = a.includes('::') ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t] : h;
  return groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':');
}
const held = (db, p) =>
  Object.values(db.orders)
    .filter((o) => o.product === p.id && o.status === 'Pending' && Date.now() - Date.parse(o.created) < HOLD_MS)
    .reduce((n, o) => n + o.qty, 0);
const productView = (p, admin, db = shopDb) => {
  const left = p.stock === null ? null : Math.max(0, p.stock - (db ? held(db, p) : 0));
  return {
    id: p.id,
    slug: p.slug,
    title: p.title,
    description: p.description,
    price: p.price,
    kind: p.kind,
    category: p.category || (p.kind === 'digital' ? 'other' : 'merch'),
    image: p.image,
    images: p.images || [], // more pictures (a book's spreads, a print framed or on a wall)
    sizes: p.sizes || null, // [{ label: '8×10', price: 35 }]: each size has its own price; buyers pick one
    edition: p.edition || null, // a numbered limited edition of this many; each order gets its numbers
    soldOut: p.stock !== null && p.stock <= 0,
    left: admin || (left !== null && left <= 10) ? left : null, // "Only 3 left" (the public only sees it when it's low)
    dropAt: p.dropAt || null, // on sale from this moment (ISO); a countdown until then
    capsule: p.capsule || '',
    vault: !!p.vault || (p.stock !== null && p.stock <= 0), // in The Vault: shown, never sold
    ...(admin
      ? {
          stock: p.stock,
          sold: p.sold || 0,
          active: p.active,
          retired: !!p.vault,
          file: p.file ? { space: p.file.space, path: p.file.path } : null,
        }
      : {}),
  };
};

async function shopApi(req, res, url) {
  const db = await loadShop();
  const [, , , a, b] = url.pathname.split('/'); // /api/shop/<slug|order|admin|images|products>/<id>
  if (req.method === 'GET' && !a)
    return json(res, {
      products: Object.values(db.products)
        .filter((p) => p.active && !p.deleted)
        .map((p) => productView(p)),
      payments: stripeReady(),
    });
  if (req.method === 'GET' && a === 'images') return stream(req, res, url.searchParams, join(DATA, 'shop', 'images', safeName(b)));
  if (req.method === 'GET' && a === 'order') {
    // The thank-you page looks its order up by Stripe's session id (unguessable, only the buyer has it)
    const o = Object.values(db.orders).find((x) => x.session === b) || fail(404, 'No such order');
    const links = await loadLinks();
    const dl =
      o.download && links[o.download] && !links[o.download].revoked
        ? { url: `/s/${o.download}`, expires: links[o.download].expires }
        : null;
    return json(res, {
      status: o.status,
      oversold: !!o.oversold, // sold out while they paid (stays true once refunded)
      title: o.title,
      qty: o.qty,
      amount: o.amount,
      kind: o.kind,
      size: o.size || null,
      numbers: o.numbers || null,
      edition: o.edition || null,
      download: o.status !== 'Pending' ? dl : null,
    });
  }
  if (req.method === 'POST' && b === 'buy') {
    const p =
      Object.values(db.products).find((x) => (x.id === a || x.slug === a) && x.active && !x.deleted) || fail(404, 'No such product');
    if (!stripeReady()) fail(503, "The shop isn't taking payments yet");
    const body = await jsonBody(req);
    const asked = Math.max(1, Math.min(10, Math.floor(Number(body.qty) || 1)));
    const qty = p.kind === 'digital' ? 1 : asked; // one download link per order
    const size = p.sizes?.length ? p.sizes.find((x) => x.label === body.size) || fail(400, 'Pick a size') : null;
    const price = size ? size.price : p.price;
    if (p.vault) fail(409, 'This piece is in The Vault: no longer for sale');
    if (p.dropAt && Date.parse(p.dropAt) > Date.now()) fail(409, `This drops ${new Date(p.dropAt).toUTCString()}`);
    // Holds can't be hoarded: 20 checkouts an hour per address, and one open checkout per address per item
    // (starting a new one releases the last). ponytail: many addresses at once can still tie up a drop for 45 min.
    const who = createHash('sha256')
      .update(net64(String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress)))
      .digest('hex')
      .slice(0, 16);
    const t = buyTries.get(who);
    const tries = t && Date.now() - t.since < 60 * 60_000 ? t : { n: 0, since: Date.now() };
    if (tries.n >= 20) fail(429, 'Too many checkouts from here. Try again in an hour.');
    if (buyTries.size > 5000) for (const [k, x] of buyTries) if (Date.now() - x.since > 60 * 60_000) buyTries.delete(k);
    buyTries.set(who, { ...tries, n: tries.n + 1 });
    // This buyer's own open checkout for it doesn't count against them: the new one replaces it once it exists
    const mine = Object.values(db.orders).filter((o) => o.product === p.id && o.status === 'Pending' && o.who === who);
    const left = p.stock === null ? Infinity : p.stock - held(db, p) + mine.reduce((n, o) => n + o.qty, 0);
    if (left < qty)
      fail(
        409,
        left > 0 ? `Only ${left} left` : p.stock > 0 ? 'All left are in checkouts right now. Try again in half an hour.' : 'Sold out',
      );
    const order = {
      id: randomUUID().slice(0, 10),
      product: p.id,
      title: p.title,
      kind: p.kind,
      qty,
      amount: price * qty,
      ...(size ? { size: size.label } : {}),
      // A print's full-size file, for whoever gets it printed (shown in Business > Orders)
      ...(p.kind === 'physical' && p.file ? { printFile: { space: p.file.space, path: p.file.path } } : {}),
      status: 'Pending',
      created: new Date().toISOString(),
      who, // a hash of the buyer's address, only to limit open checkouts
    };
    db.orders[order.id] = order; // held from now, before waiting on Stripe, so two buyers can't take the same last one
    const session = await stripe('/checkout/sessions', {
      mode: 'payment',
      line_items: {
        0: {
          quantity: qty,
          price_data: {
            currency: 'usd',
            unit_amount: Math.round(price * 100),
            product_data: { name: (size ? `${p.title} (${size.label})` : p.title).slice(0, 200) },
          },
        },
      },
      ...(p.kind === 'physical' ? { shipping_address_collection: { allowed_countries: { 0: 'US', 1: 'CA' } } } : {}),
      success_url: `${siteOrigin(req)}/shop/thanks?session={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteOrigin(req)}/shop/${p.slug}`,
      metadata: { order: order.id },
      expires_at: Math.floor((Date.now() + 31 * 60_000) / 1000), // before the hold ends (Stripe's minimum is 30 min)
    }).catch((e) => {
      delete db.orders[order.id];
      throw e;
    });
    order.session = session.id;
    for (const o of mine) {
      // the old checkout stops holding stock, and Stripe closes it so it can't be paid any more
      if (o.status !== 'Pending') continue; // paid while we waited on Stripe: it's a real order now
      o.status = 'Replaced';
      if (o.session) await stripe(`/checkout/sessions/${encodeURIComponent(o.session)}/expire`, {}).catch(() => {});
    }
    saveShop();
    return json(res, { url: session.url });
  }

  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  if (!user.admin) fail(403, 'Only admins can manage the shop');
  if (a === 'images' && req.method === 'PUT') {
    const name = safeName(url.searchParams.get('name'));
    if (!THUMBABLE.has(extname(name).toLowerCase())) fail(400, 'Product images must be pictures');
    await mkdir(join(DATA, 'shop', 'images'), { recursive: true });
    const id = randomUUID().slice(0, 12);
    const original = join(DATA, 'shop', 'images', `${id}-original${extname(name).toLowerCase()}`); // kept as uploaded
    await pipeline(req, createWriteStream(original));
    return json(res, { url: await shopImage(original, id) });
  }
  if (a === 'admin' && req.method === 'GET')
    return json(
      res,
      Object.values(db.products)
        .filter((p) => !p.deleted)
        .map((p) => productView(p, true)),
    );
  if (a === 'products') {
    const input = req.method === 'POST' || req.method === 'PATCH' ? await jsonBody(req) : {};
    const apply = async (p) => {
      if (input.title !== undefined) p.title = String(input.title).trim().slice(0, 120) || p.title;
      if (input.description !== undefined) p.description = String(input.description).slice(0, 4000);
      if (input.price !== undefined) p.price = Math.max(0.5, money(input.price));
      if (input.kind !== undefined) p.kind = input.kind === 'digital' ? 'digital' : 'physical';
      if (input.category !== undefined)
        p.category = SHOP_CATEGORIES.includes(input.category) ? input.category : fail(400, 'Unknown category');
      if (input.stock !== undefined)
        p.stock = input.stock === null || input.stock === '' ? null : Math.max(0, Math.floor(Number(input.stock) || 0));
      if (input.active !== undefined) p.active = !!input.active;
      if (input.dropAt !== undefined)
        p.dropAt = !input.dropAt
          ? null
          : !isNaN(Date.parse(input.dropAt))
            ? new Date(input.dropAt).toISOString()
            : fail(400, 'Pick a drop date and time');
      if (input.capsule !== undefined)
        p.capsule = String(input.capsule ?? '')
          .trim()
          .slice(0, 60);
      if (input.vault !== undefined) p.vault = !!input.vault;
      if (input.image !== undefined) p.image = input.image && SHOP_IMAGE.test(input.image) ? input.image : null;
      if (input.images !== undefined)
        p.images = (Array.isArray(input.images) ? input.images : [])
          .filter((x) => typeof x === 'string' && SHOP_IMAGE.test(x))
          .slice(0, 12);
      if (input.sizes !== undefined) {
        const sizes = (Array.isArray(input.sizes) ? input.sizes : []).slice(0, 8).map((x) => ({
          label:
            String(x?.label ?? '')
              .trim()
              .slice(0, 40) || fail(400, 'Every size needs a name, like 8×10'),
          price: Math.max(0.5, money(x?.price)),
        }));
        if (new Set(sizes.map((x) => x.label)).size !== sizes.length) fail(400, 'Two sizes have the same name');
        p.sizes = sizes.length ? sizes : null;
        if (p.sizes) p.price = Math.min(...p.sizes.map((x) => x.price)); // the "from" price on the shop's cards
      }
      if (input.edition !== undefined) {
        // A numbered edition: stock becomes what's left of it, and each paid order gets the next numbers
        const n = input.edition === null || input.edition === '' ? null : Math.floor(Number(input.edition));
        if (n !== null && !(n >= 1 && n <= 10000)) fail(400, 'An edition is between 1 and 10000');
        if (n !== null && n < (p.sold || 0)) fail(400, `${p.sold} are already sold`);
        p.edition = n;
        if (n !== null) p.stock = n - (p.sold || 0);
      }
      if (input.file !== undefined) {
        // Digital product: remember where the file is on its drive, so the delivery link survives spaces changing
        if (!input.file) p.file = null;
        else {
          const ref = fileRef(input.file);
          const space = spacesFor(user, cfg, await loadStatus()).find((s) => s.id === ref.space) || fail(404, 'No such space');
          if (!space.online) fail(503, 'Drive offline');
          const { abs } = locateIn(space, ref.path);
          const s = (await stat(abs).catch(() => null)) || fail(404, 'That file is gone');
          p.file = { ...ref, ...onDrive(space, abs), isDir: s.isDirectory() };
          // A print made from a photo in Files or Darkroom: its picture comes from that file
          if (!p.image && !s.isDirectory() && THUMBABLE.has(extname(abs).toLowerCase()))
            p.image = await shopImage(abs, randomUUID().slice(0, 12)).catch(() => null);
        }
      }
    };
    if (req.method === 'POST' && !b) {
      const title =
        String(input.title || '')
          .trim()
          .slice(0, 120) || fail(400, 'Give the product a name');
      const base = slugify(title) || randomUUID().slice(0, 6);
      const p = {
        id: randomUUID().slice(0, 10),
        slug: Object.values(db.products).some((x) => x.slug === base) ? `${base}-${randomUUID().slice(0, 4)}` : base,
        title,
        description: '',
        price: 20,
        kind: 'physical',
        stock: null,
        image: null,
        file: null,
        active: false,
        created: new Date().toISOString(),
      };
      await apply(p);
      db.products[p.id] = p;
      saveShop();
      return json(res, productView(p, true));
    }
    const p = (own(db.products, b) && !db.products[b].deleted && db.products[b]) || fail(404, 'No such product');
    if (req.method === 'PATCH') {
      await apply(p);
      if (p.active && p.kind === 'digital' && !p.file) fail(400, 'Pick the file to deliver before putting a digital product on sale');
      saveShop();
      return json(res, productView(p, true));
    }
    if (req.method === 'DELETE') {
      p.deleted = new Date().toISOString(); // hidden, kept with its orders
      saveShop();
      return json(res, { ok: true });
    }
  }
  fail(404, 'Unknown shop action');
}

/** Called from the Stripe webhook when an order is paid: mark it, count stock down, deliver digital files. */
async function shopPaid(s) {
  const db = await loadShop();
  const o = own(db.orders, s.metadata.order);
  // Money really arrived: a replaced or expired checkout that was paid anyway still counts
  if (!o || !['Pending', 'Replaced', 'Expired'].includes(o.status) || s.payment_status !== 'paid') return;
  const p = own(db.products, o.product);
  if (p && p.stock !== null && p.stock < o.qty) {
    // Paid after its hold ran out and someone else got the last ones: never counted as sold, flagged to refund
    Object.assign(o, { status: 'Oversold', oversold: true, paid: new Date().toISOString(), amount: (s.amount_total || 0) / 100 });
    saveShop();
    for (const a of (await loadConfig()).admins)
      await notify(
        a,
        `Oversold: an order for ${o.qty} × ${o.title} was paid after the last ones sold. Refund it in Stripe (Business > Orders).`,
        {},
      );
    return;
  }
  o.status = o.kind === 'digital' ? 'Delivered' : 'Paid';
  o.paid = new Date().toISOString();
  o.amount = (s.amount_total || 0) / 100;
  o.customer = {
    name: s.customer_details?.name || '',
    email: s.customer_details?.email || '',
    address: s.shipping_details?.address || s.customer_details?.address || null,
    shipTo: s.shipping_details?.name || null,
  };
  if (p && p.stock !== null) p.stock = Math.max(0, p.stock - o.qty);
  if (p) {
    if (p.edition) Object.assign(o, { edition: p.edition, numbers: Array.from({ length: o.qty }, (_, i) => (p.sold || 0) + i + 1) });
    p.sold = (p.sold || 0) + o.qty;
  }
  if (p?.kind === 'digital' && p.file) {
    const token = randomBytes(24).toString('base64url');
    (await loadLinks())[token] = {
      drive: p.file.drive,
      dpath: p.file.dpath,
      name: p.file.dpath.split('/').pop(),
      isDir: p.file.isDir,
      createdBy: 'shop',
      created: new Date().toISOString(),
      expires: new Date(Date.now() + 7 * 864e5).toISOString(),
      password: null,
      download: true,
      views: 0,
      downloads: 0,
      order: o.id,
    };
    saveLinks();
    o.download = token;
  }
  saveShop();
  const cfg = await loadConfig();
  for (const a of cfg.admins)
    await notify(
      a,
      `New order: ${o.qty} × ${o.title}${o.size ? ` (${o.size})` : ''}${o.numbers ? `, no. ${o.numbers.join(', ')} of ${o.edition}` : ''} ($${o.amount})${o.kind === 'physical' ? ' — ship it from Business > Orders' : ' (delivered automatically)'}.`,
      {},
    );
}

// The public pool and shop pages (no account): /pool/<slug>, /shop, /shop/<product>, /shop/thanks
const STORE_PAGE = new URL('./store.html', import.meta.url);
function storePage(req, res, url) {
  if (!/^\/(pool|shop)(\/[\w-]+)?\/?$/.test(url.pathname)) return staticFile(req, res, url);
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy':
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'none'",
  });
  return pipeline(createReadStream(STORE_PAGE), res);
}

// ── /api/raw: the RapidRAW photo editor, running on this PC (github.com/brahimaann/rapidraw-sanktuary) ──
// The editor UI is served at /apps/rapidraw/ and talks to /api/raw/*; this passes a fixed list of editing
// commands to the RapidRAW engine's bridge on 127.0.0.1 (RAPIDRAW_BRIDGE, token RAPIDRAW_TOKEN).
// The browser only ever sees Sanktuary paths ("sk://<space>/<path>"): each one is checked against the member's
// rights and turned into a real path on the way in, and real paths are turned back on the way out.
// RapidRAW edits one image at a time, so one member edits at a time (10 minutes idle frees it).
const RAW_BRIDGE = process.env.RAPIDRAW_BRIDGE || 'http://127.0.0.1:3091';
const RAW_UI = process.env.RAPIDRAW_UI || 'C:\\homeserver\\rapidraw\\ui';
const RAW_IDLE = 10 * 60_000;
let rawSession = null; // { user, at }
const rawEdited = new Map(); // `${user} ${sk path}` -> when it was last put in the activity feed
// command -> which arguments are paths, and the rights each needs
const RAW_COMMANDS = {
  load_image: { path: 'view' },
  load_metadata: { path: 'view' },
  get_image_dimensions: { path: 'view' },
  list_images_in_dir: { path: 'view' },
  save_metadata_and_update_thumbnail: { path: 'upload' }, // writes the edit next to the photo (.rrdata)
  export_images: { paths: 'view', outputFolderOrFile: 'upload', baseOriginFolders: 'view', currentEditPath: 'view' },
  apply_adjustments: {},
  generate_uncropped_preview: {},
  calculate_auto_adjustments: {},
  get_supported_file_types: {},
  load_settings: {},
  load_presets: {},
};

async function rawApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const status = await loadStatus();
  const spaces = spacesFor(user, cfg, status).filter((s) => s.online);
  const action = url.pathname.split('/')[3]; // /api/raw/<invoke|events|file|status>/<command>

  // sk://space/a/b -> checked real path (the spaces used are preferred when mapping answers back)
  const used = new Set();
  const toReal = (value, level) => {
    const m = /^sk:\/\/([\w-]+)\/?(.*)$/.exec(String(value || '')) || fail(400, 'Paths must be Sanktuary paths (sk://...)');
    const space = spaces.find((s) => s.id === m[1]) || fail(404, 'No such space');
    used.add(space.id);
    if (RANK[space.rights] < RANK[level]) fail(403, `You need ${level} rights in ${space.name}`);
    return locateIn(space, decodeURIComponent(m[2])).abs;
  };
  // real paths in answers -> sk://space/...
  // Deepest root first; among spaces over the same folder, the one this request used
  // [real root, sk path prefix, space id]; each folder of a combined space is its own root ("space/Label")
  const roots = () =>
    spaces
      .flatMap((s) =>
        s.sources
          ? s.sources.filter((f) => f.online).map((f) => [resolve(f.root).toLowerCase(), `${s.id}/${f.label}`, s.id])
          : [[resolve(s.root).toLowerCase(), s.id, s.id]],
      )
      .sort((a, b) => b[0].length - a[0].length || used.has(b[2]) - used.has(a[2]));
  const toSk = (v) => {
    if (typeof v === 'string' && (process.platform === 'win32' ? /^[a-z]:[\\/]/i : /^\//).test(v)) {
      const l = v.toLowerCase();
      // whole folders only: D:\team must not claim D:\teamx
      const hit = roots().find(([r]) => l.startsWith(r) && (l.length === r.length || /[\\/]$/.test(r) || /[\\/]/.test(l[r.length])));
      return hit
        ? `sk://${hit[1]}/${v
            .slice(hit[0].length)
            .replace(/^[\\/]+/, '')
            .split(/[\\/]/)
            .join('/')}`
        : '(outside Sanktuary)';
    }
    if (Array.isArray(v)) return v.map(toSk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toSk(x)]));
    return v;
  };
  const claim = () => {
    if (rawSession && rawSession.user !== user.username && Date.now() - rawSession.at < RAW_IDLE)
      fail(423, `The photo editor is in use by ${rawSession.user}. Try again in a few minutes.`);
    rawSession = { user: user.username, at: Date.now() };
  };
  const bridge = (path, init = {}) =>
    fetch(RAW_BRIDGE + path, {
      ...init,
      headers: { 'x-bridge-token': process.env.RAPIDRAW_TOKEN || '', 'content-type': 'application/json', ...init.headers },
    }).catch(() => fail(503, "The photo editor isn't running on the server right now"));

  if (req.method === 'GET' && action === 'status') {
    const up = await fetch(RAW_BRIDGE + '/invoke/get_supported_file_types', {
      method: 'POST',
      headers: { 'x-bridge-token': process.env.RAPIDRAW_TOKEN || '' },
      body: '{}',
      signal: AbortSignal.timeout(3000),
    })
      .then((r) => r.ok)
      .catch(() => false);
    const busy = rawSession && Date.now() - rawSession.at < RAW_IDLE && rawSession.user !== user.username ? rawSession.user : null;
    return json(res, { running: up, installed: existsSync(join(RAW_UI, 'index.html')), busyBy: busy });
  }
  if (req.method === 'GET' && action === 'file') return stream(req, res, url.searchParams, toReal(url.searchParams.get('path'), 'view'));
  if (req.method === 'GET' && action === 'events') {
    claim();
    const r = await bridge('/events');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    req.on('close', () => r.body?.cancel().catch(() => {}));
    for await (const chunk of r.body)
      res.write(
        Buffer.from(chunk)
          .toString('utf8')
          .replace(/[a-z]:\\\\[^"]*/gi, (p) => toSk(p.replace(/\\\\/g, '\\'))),
      );
    return res.end();
  }
  if (req.method === 'POST' && action === 'invoke') {
    const command = url.pathname.split('/')[4];
    const spec = RAW_COMMANDS[command] || fail(403, `${command} isn't available in the Sanktuary editor`);
    const args = await jsonBody(req);
    const original = String(args.path || ''); // sk://space/... as the member sent it
    if (command === 'export_images') {
      // The engine builds export names from these and joins them onto folders without checking: no climbing
      // out with "..", no drive letters, no separators in the name. "Next to the originals" writes into the
      // photos' own folders, so it needs upload rights there, not just on the chosen destination.
      const s = args.exportSettings || {};
      if (s.filenameTemplate != null && (typeof s.filenameTemplate !== 'string' || /[\\/:]|\.\./.test(s.filenameTemplate)))
        fail(400, 'File name templates cannot contain / \\ : or ..');
      if (s.subfolder != null && (typeof s.subfolder !== 'string' || /:|(^|[\\/])\.\.([\\/]|$)/.test(s.subfolder)))
        fail(400, 'Export subfolders cannot contain .. or a drive letter');
      if (s.destinationType === 'originalFolder') for (const p of [].concat(args.paths || [])) toReal(p, 'upload');
    }
    for (const [key, level] of Object.entries(spec)) {
      if (args[key] == null) continue;
      args[key] = Array.isArray(args[key]) ? args[key].map((v) => toReal(v, level)) : toReal(args[key], level);
    }
    claim(); // only once the request is known to be allowed
    const r = await bridge(`/invoke/${command}`, { method: 'POST', body: JSON.stringify(args) });
    if (!r.ok)
      fail(
        r.status === 401 ? 503 : 400,
        (await r.text()).replace(/[a-z]:[\\/][^\s"']*/gi, (p) => toSk(p)),
      );
    if (command === 'save_metadata_and_update_thumbnail') {
      const [, , space, ...rest] = original.split('/');
      const s = spaces.find((x) => x.id === space);
      // The editor saves every few seconds while you work: one line per photo per 10 minutes is enough
      const key = `${user.username} ${original}`;
      if (s && s.id !== 'me' && !(Date.now() - (rawEdited.get(key) || 0) < RAW_IDLE) && rawEdited.set(key, Date.now()))
        logActivity(user, 'edited the photo', { space: s.id, spaceName: s.name, path: decodeURIComponent(rest.join('/')) });
    }
    if ((r.headers.get('content-type') || '').includes('json')) return json(res, toSk(await r.json()));
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
    return pipeline(r.body, res);
  }
  fail(404, 'Not found');
}

const RAPIDRAW_HOMEPAGE_INJECTION = `
<style id="sk-rr-clean-home">
  /* RapidRAW Simplified Homepage: Only Open Folder & Settings buttons, centered */
  .w-1\\/2.hidden.md\\:block,
  div:has(> * > img[alt="Splash screen background"]),
  img[alt="Splash screen background"],
  img[src*="-ambient"],
  .absolute.inset-0.-z-10 {
    display: none !important;
  }
  .w-full.md\\:w-1\\/2 {
    width: 100% !important;
    max-width: 100% !important;
    display: flex !important;
    align-items: center !important;
    justify-content: center !important;
    background: #c0c0c0 !important;
  }
  div:has(> .w-1\\/2.hidden.md\\:block),
  .flex-1.flex.h-full.p-2.bg-transparent > div {
    background: #c0c0c0 !important;
    border: none !important;
    display: flex !important;
    align-items: center !important;
    justify-content: center !important;
    width: 100% !important;
  }
  .my-auto.text-left > div:not(.flex.flex-col),
  .my-auto.text-left > p,
  .my-auto.text-left > span,
  .my-auto.text-left > h1,
  .my-auto.text-left > h2,
  .my-auto.text-left > h3 {
    display: none !important;
  }
  .absolute.bottom-8,
  .absolute.bottom-8 * {
    display: none !important;
  }
  .my-auto.text-left {
    margin: auto !important;
    display: flex !important;
    flex-direction: column !important;
    align-items: center !important;
    justify-content: center !important;
    width: 100% !important;
    max-width: 340px !important;
    padding: 20px !important;
  }
  .my-auto.text-left > .flex.flex-col {
    align-items: center !important;
    justify-content: center !important;
    margin: 0 auto !important;
    width: 100% !important;
  }
  .my-auto.text-left button {
    background: #c0c0c0 !important;
    color: #000000 !important;
    border: 2px outset #ffffff !important;
    border-radius: 0px !important;
    font-family: Tahoma, 'MS Sans Serif', sans-serif !important;
    font-weight: bold !important;
    box-shadow: 1px 1px 0px #000000 !important;
    cursor: pointer !important;
  }
  .my-auto.text-left button:active {
    border: 2px inset #ffffff !important;
    box-shadow: none !important;
  }
</style>
<script>
// While the Sanktuary server restarts, Cloudflare answers the editor's calls with its own 502/503/504/52x page,
// which RapidRAW would print as raw HTML. Retry a few times, then cover the editor with a short 1-bit notice and
// reload once the server is back (edits are saved next to the photo as you go).
(function () {
  var realFetch = window.fetch.bind(window);
  var wait = function (ms) { return new Promise(function (ok) { setTimeout(ok, ms); }); };
  var gone = function (r) { return !r || ([502, 503, 504, 520, 521, 522, 523, 524].indexOf(r.status) >= 0 && /html/.test(r.headers.get('content-type') || '')); };
  var shown = false;
  function lost() {
    if (shown) return;
    shown = true;
    var box = document.createElement('div');
    box.id = 'sk-raw-lost';
    box.setAttribute('role', 'alert');
    box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;color:#000;display:flex;align-items:center;justify-content:center;padding:16px;font:13px "Pixelify Sans",monospace;';
    box.innerHTML = '<div style="max-width:320px;border:2px solid #000;box-shadow:3px 3px 0 #000;padding:14px 16px;background:#fff">' +
      '<b style="display:block;font-size:15px;margin-bottom:6px">Lost the server for a moment</b>' +
      '<p style="margin:0 0 12px;line-height:1.4">The Sanktuary server stopped answering. Your edits so far are saved. This reopens by itself when it is back.</p>' +
      '<button style="font:inherit;background:#000;color:#fff;border:0;padding:8px 14px;cursor:pointer">Try again now</button></div>';
    box.querySelector('button').onclick = function () { location.reload(); };
    document.body.appendChild(box);
    (function poll() {
      realFetch('/api/raw/status', { credentials: 'include' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (s) { if (s && s.running) location.reload(); else setTimeout(poll, 3000); }, function () { setTimeout(poll, 3000); });
    })();
  }
  window.fetch = async function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.indexOf('/api/raw/') < 0) return realFetch(input, init);
    for (var i = 0; i < 3; i++) {
      var r = await realFetch(input, init).catch(function () { return null; });
      if (!gone(r)) return r;
      await wait(1000 * (i + 1));
    }
    lost();
    return new Response('The server is restarting. Reconnecting...', { status: 503, headers: { 'content-type': 'text/plain' } });
  };
})();
window.__rapidraw_open_dialog = function() {
  return new Promise(async (resolve) => {
    let root = document.getElementById('sk-rr-dialog-root');
    if (!root) {
      root = document.createElement('div');
      root.id = 'sk-rr-dialog-root';
      root.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.45);z-index:9999999;display:flex;align-items:center;justify-content:center;font-family:Tahoma,sans-serif;font-size:12px;color:#000;';
      root.innerHTML = \`
        <div style="width:min(440px,94vw);background:#fff;border:2px solid #000;box-shadow:3px 3px 0 #000;display:flex;flex-direction:column;">
          <div style="background:#000;color:#fff;font-weight:bold;padding:4px 6px;display:flex;justify-content:space-between;align-items:center;font-size:11px;">
            <span>Open Folder - SANKTUARY</span>
            <button id="sk-rr-close" aria-label="Close" style="background:#fff;border:1px solid #fff;font-weight:bold;font-size:10px;line-height:1;padding:1px 4px;cursor:pointer;">✕</button>
          </div>
          <div style="padding:10px;display:flex;flex-direction:column;gap:8px;">
            <div style="display:flex;align-items:center;gap:8px;">
              <label style="min-width:55px;font-weight:500;">Look in:</label>
              <select id="sk-rr-space-select" style="flex:1;background:#fff;border:2px solid #000;padding:3px 4px;font-size:12px;">
              </select>
            </div>
            <div id="sk-rr-dir-list" style="background:#fff;border:2px solid #000;height:180px;overflow-y:auto;padding:4px;display:flex;flex-direction:column;gap:2px;">
              <div style="color:#666;padding:4px;">Loading spaces...</div>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              <label style="min-width:55px;font-weight:500;">Folder:</label>
              <input id="sk-rr-path-input" style="flex:1;background:#fff;border:2px solid #000;padding:3px 4px;font-size:12px;" value="sk://drive" />
            </div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
              <button id="sk-rr-btn-open" style="background:#fff;border:2px solid #000;font-weight:bold;padding:4px 18px;min-width:75px;cursor:pointer;">Open</button>
              <button id="sk-rr-btn-cancel" style="background:#fff;border:2px solid #000;padding:4px 18px;min-width:75px;cursor:pointer;">Cancel</button>
            </div>
          </div>
        </div>
      \`;
      document.body.appendChild(root);
    } else {
      root.style.display = 'flex';
    }

    const spaceSelect = root.querySelector('#sk-rr-space-select');
    const dirList = root.querySelector('#sk-rr-dir-list');
    const pathInput = root.querySelector('#sk-rr-path-input');
    const btnOpen = root.querySelector('#sk-rr-btn-open');
    const btnCancel = root.querySelector('#sk-rr-btn-cancel');
    const btnClose = root.querySelector('#sk-rr-close');

    let currentSpace = '';
    let currentDir = [];

    const closeDialog = (val) => {
      root.style.display = 'none';
      resolve(val);
    };

    btnCancel.onclick = () => closeDialog(null);
    btnClose.onclick = () => closeDialog(null);
    btnOpen.onclick = () => {
      const p = pathInput.value.trim();
      closeDialog(p || ('sk://' + (currentSpace || 'drive')));
    };

    pathInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        btnOpen.click();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        btnCancel.click();
      }
    };

    const updatePath = () => {
      const p = 'sk://' + currentSpace + (currentDir.length ? '/' + currentDir.join('/') : '');
      pathInput.value = p;
    };

    const loadDir = async () => {
      dirList.innerHTML = '<div style="color:#666;padding:4px;">Loading folders...</div>';
      updatePath();
      try {
        const url = '/api/files/' + currentSpace + '/' + currentDir.map(encodeURIComponent).join('/') + '?list';
        const res = await fetch(url, { credentials: 'include' });
        if (!res.ok) throw new Error('Failed to list directory');
        const data = await res.json();
        dirList.innerHTML = '';

        if (currentDir.length > 0) {
          const upRow = document.createElement('div');
          upRow.style.cssText = 'padding:3px 6px;cursor:pointer;display:flex;align-items:center;gap:6px;';
          upRow.innerHTML = '📁 <b>.. (Up)</b>';
          upRow.onclick = () => {
            currentDir.pop();
            loadDir();
          };
          dirList.appendChild(upRow);
        }

        const folders = (data.entries || []).filter(e => e.isDir);
        if (folders.length === 0) {
          const empty = document.createElement('div');
          empty.style.cssText = 'color:#888;padding:8px;font-style:italic;';
          empty.textContent = '(No subfolders - click Open to select this folder)';
          dirList.appendChild(empty);
        } else {
          folders.forEach(f => {
            const row = document.createElement('div');
            row.style.cssText = 'padding:3px 6px;cursor:pointer;display:flex;align-items:center;gap:6px;';
            row.textContent = '📁 ' + f.name; // text, never HTML: folder names come from the drive
            row.onmouseover = () => { row.style.background = '#000080'; row.style.color = '#fff'; };
            row.onmouseout = () => { row.style.background = ''; row.style.color = '#000'; };
            row.onclick = () => {
              pathInput.value = 'sk://' + currentSpace + '/' + [...currentDir, f.name].join('/');
            };
            row.ondblclick = () => {
              currentDir.push(f.name);
              loadDir();
            };
            dirList.appendChild(row);
          });
        }
      } catch (err) {
        dirList.innerHTML = '<div style="color:#c00;padding:4px;"></div>';
        dirList.firstChild.textContent = 'Error: ' + err.message;
      }
    };

    try {
      const meRes = await fetch('/api/me', { credentials: 'include' });
      const me = meRes.ok ? await meRes.json() : null;
      const spaces = (me?.spaces || []).filter(s => s.online);
      spaceSelect.innerHTML = '';
      if (spaces.length === 0) {
        spaceSelect.innerHTML = '<option value="drive">Drive</option>';
        currentSpace = 'drive';
      } else {
        spaces.forEach(s => {
          const opt = document.createElement('option');
          opt.value = s.id;
          opt.textContent = s.name || s.id;
          spaceSelect.appendChild(opt);
        });
        currentSpace = spaces[0].id;
      }
      spaceSelect.onchange = () => {
        currentSpace = spaceSelect.value;
        currentDir = [];
        loadDir();
      };
      await loadDir();
    } catch {
      currentSpace = 'drive';
      updatePath();
    }
  });
};
</script>
`;

/** The editor's own page and scripts, from the folder ops/rapidraw/setup.ps1 builds them into. */
function rawUi(req, res, url) {
  if (!existsSync(join(RAW_UI, 'index.html'))) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(
      '<body style="font:13px Tahoma,sans-serif;background:#c0c0c0;padding:16px"><b>The photo editor isn\'t installed on the server yet.</b><p>An admin runs <code>ops\\rapidraw\\setup.ps1</code> on the home server PC.</p></body>',
    );
  }
  const rel = decodeURIComponent(url.pathname.replace(/^\/apps\/rapidraw\/?/, ''));
  const file = resolve(RAW_UI, rel || 'index.html');
  const target =
    inside(resolve(RAW_UI), file) && existsSync(file) && !statSyncSafe(file)?.isDirectory() ? file : join(RAW_UI, 'index.html');
  res.writeHead(200, {
    'content-type': MIME[extname(target).toLowerCase()] || 'application/octet-stream',
    'cache-control': target.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable',
  });
  if (target.endsWith('index.html')) {
    const rawHtml = readFileSync(target, 'utf8');
    const injected = rawHtml.replace('</head>', `${RAPIDRAW_HOMEPAGE_INJECTION}</head>`);
    return res.end(injected);
  }
  return pipeline(createReadStream(target), res);
}
const statSyncSafe = (f) => {
  try {
    return statSync(f);
  } catch {
    return null;
  }
};

// CITIES, the public journal: sanktuary.studio/cities (and /cities/<section or post>), no account needed. The old
// /blog addresses forward here so links already shared keep working. Each address gets its own title, preface and
// picture in the page's meta tags, so a shared link shows the story (link previews don't run the page's script).
const BLOG_PAGE = new URL('./blog.html', import.meta.url);
const BLOG_SECTIONS = {
  heart: ['Heart of the Cities', 'Profiles, case studies and spotlights: the people building the Twin Cities arts scene.'],
  essays: ['Essays', 'Essays and manifestos from CITIES and the writers we follow.'],
  notes: ['Notes', 'Short notes from the writers we follow.'],
  'field-notes': ['Field Notes', 'Straight from the field: shoots, sessions and shows around the Twin Cities.'],
  videos: ['Videos', 'New videos from Twin Cities creators.'],
  moodboard: ['Moodboard', 'The CITIES moodboard of the month: what the Twin Cities looks, sounds and feels like right now.'],
  library: ['Library', 'Books we read and recommend, and Renaissance Radio: our tracks, with the story behind them.'],
};
const metaTags = ({ title, text, image, link }) =>
  [
    `<title>${escAttr(title)}</title>`,
    `<meta name="description" content="${escAttr(text)}" />`,
    `<meta property="og:site_name" content="CITIES · Sanktuary" />`,
    `<meta property="og:type" content="article" />`,
    `<meta property="og:title" content="${escAttr(title)}" />`,
    `<meta property="og:description" content="${escAttr(text)}" />`,
    `<meta property="og:url" content="${escAttr(link)}" />`,
    image ? `<meta property="og:image" content="${escAttr(image)}" />` : '',
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}" />`,
  ].join('\n    ');

async function blogPage(req, res, url) {
  if (/^\/blog(\/|$)/.test(url.pathname)) {
    res.writeHead(301, { location: url.pathname.replace(/^\/blog/, '/cities') + url.search });
    return res.end();
  }
  if (!/^\/cities(\/[\w-]+){0,2}\/?$/.test(url.pathname)) return staticFile(req, res, url);
  const origin = siteOrigin(req);
  const [, , a, b] = url.pathname.split('/');
  let meta = {
    title: 'CITIES',
    text: 'Stories from the Twin Cities arts scene, told by the people in it. A Sanktuary journal.',
    image: null,
  };
  if (a && !b && BLOG_SECTIONS[a]) meta = { title: `${BLOG_SECTIONS[a][0]} · CITIES`, text: BLOG_SECTIONS[a][1], image: null };
  else if (a === 'moodboard' && /^\d{4}-(0[1-9]|1[0-2])$/.test(b)) {
    const name = new Date(`${b}-15`).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    meta = { title: `${name} Moodboard · CITIES`, text: BLOG_SECTIONS.moodboard[1], image: null };
  } else if (a === 'heart' && b) {
    const x = Object.values((await loadBlog()).people || {}).find((x) => x.published && !x.deleted && x.slug === b);
    if (x)
      meta = {
        title: `${x.name} · CITIES`,
        text: [x.role, x.info].filter(Boolean).join('. ').slice(0, 200) || BLOG_SECTIONS.heart[1],
        image: x.portraits?.[0] || null,
      };
  } else if (a) {
    const db = await loadBlog();
    const own = !b && Object.values(db.posts).find((x) => x.published && !x.deleted && (x.slug === a || x.id === a));
    const post = own
      ? ownPostView(own)
      : b && (await Promise.all(db.feeds.map(readFeed))).flatMap((f) => f.items).find((i) => i.url === `/cities/${a}/${b}`);
    if (post) meta = { title: `${post.title} · CITIES`, text: post.excerpt.slice(0, 200), image: post.image };
  }
  if (meta.image?.startsWith('/')) meta.image = origin + meta.image;
  const html = (await readFile(BLOG_PAGE, 'utf8')).replace('<!--meta-->', metaTags({ ...meta, link: origin + url.pathname }));
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy':
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' https: data:; frame-src https://www.youtube-nocookie.com",
  });
  res.end(html);
}

// CITIES, the magazine: sanktuary.studio/magazine, a flipbook of the issue's pages (images in public/magazine/pages)
const MAGAZINE_PAGE = new URL('./magazine.html', import.meta.url);
async function magazinePage(req, res, url) {
  if (!/^\/magazine\/?$/.test(url.pathname)) return staticFile(req, res, url);
  const origin = siteOrigin(req);
  const meta = {
    title: 'CITIES Vol. 1',
    text: 'The CITIES magazine: Twin Cities artists in their own words. Flip through the issue.',
    image: origin + '/magazine/pages/cover.webp',
    link: origin + '/magazine',
  };
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:",
  });
  res.end((await readFile(MAGAZINE_PAGE, 'utf8')).replace('<!--meta-->', metaTags(meta)));
}

// ── /lite: the public side for old browsers (Internet Explorer 11, e.g. a Surface RT, which can't get another one) ──
// The desktop (React 19, Clerk, Tailwind 4, WebGL) and the public pages' scripts need a modern browser, so IE got a
// blank page. Here the server renders everything and the page has no script: CITIES posts and people, the magazine,
// releases with their streaming links and upcoming events. IE can't show WebP, so pictures come through /lite/img as JPEG.
const isOldIE = (req) => /Trident\/|MSIE /.test(req.headers['user-agent'] || '');
const LITE_IMG = {
  blog: [/^\/api\/blog\/images\/([\w-]+)\.webp$/, (n) => join(DATA, 'blog', 'images', `${n}.webp`)],
  magazine: [/^\/magazine\/pages\/([\w-]+)\.webp$/, (n) => join(DIST, 'magazine', 'pages', `${n}.webp`)],
};
const liteImg = (src) => {
  const kind = Object.keys(LITE_IMG).find((k) => LITE_IMG[k][0].test(src || ''));
  return kind ? `/lite/img/${kind}/${src.match(LITE_IMG[kind][0])[1]}.jpg` : src;
};
const h = (v) => escAttr(String(v ?? ''));
const liteDay = (d) =>
  d ? new Date(d.slice(0, 10) + 'T12:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
const litePostLink = (p) =>
  `<li><a href="/lite${h(p.url)}"><b>${h(p.title)}</b></a><br><small>${h(p.publication)} · ${liteDay(p.date)}</small></li>`;
const liteShell = (title, main, who) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="X-UA-Compatible" content="IE=edge"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${h(title)}</title><link rel="icon" href="/icons/favicon-32.png">
<style>
body{margin:0;background:#0b0b0f;color:#f3efe8;font:18px/1.6 Georgia,'Times New Roman',serif}
main{max-width:760px;margin:0 auto;padding:24px 20px 60px}
a{color:#d9a441}h1,h2{line-height:1.2}h2{margin-top:40px;border-bottom:1px solid #333;padding-bottom:6px}
ul{padding-left:20px}li{margin:0 0 12px}small,.dim{color:#b9b2a6}img{max-width:100%;height:auto;border:0}
.top{background:#000;padding:0 12px;font:16px 'Segoe UI',Arial,sans-serif;overflow:hidden}
.top a{display:inline-block;padding:14px 12px;margin-right:4px;color:#f3efe8;text-decoration:none}.top a:hover,.top a:active{background:#1d1a14}
.note{background:#1d1a14;border-left:4px solid #d9a441;padding:10px 14px;font:15px/1.5 Arial,sans-serif;color:#b9b2a6}
.btn{display:inline-block;margin:0 8px 8px 0;padding:6px 12px;border:1px solid #d9a441;text-decoration:none}
.face{display:inline-block;width:150px;margin:0 12px 16px 0;vertical-align:top;text-align:center}
.top form{display:inline;float:right}.top button{float:right;margin:8px 0 8px 12px;padding:8px 16px;font:15px 'Segoe UI',Arial,sans-serif}
.top .me{float:right;margin-left:12px;padding:14px 0;font:15px 'Segoe UI',Arial,sans-serif;color:#b9b2a6}
.grid{margin:16px -8px 0;font:15px/1.3 'Segoe UI',Arial,sans-serif}
.card{display:inline-block;width:170px;margin:0 8px 16px;vertical-align:top;color:#f3efe8;text-decoration:none}
.card .pic{display:block;height:128px;background-color:#1a1916;background-position:center;background-size:cover;background-repeat:no-repeat;border:1px solid #2a2722;text-align:center;line-height:128px;font-size:44px}
.card .name{display:block;padding:6px 2px 0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.card small{display:block;padding:0 2px}
a.card:hover .pic,a.card:active .pic{border-color:#d9a441}
.sans,.board h1,.board h2{font-family:'Segoe UI',Arial,sans-serif;font-weight:600}.board h2{font-size:15px;letter-spacing:2px;text-transform:uppercase;color:#d9a441;border:0;margin-top:32px}
.add{background:#15140f;border:1px solid #2a2722;padding:12px;font:15px 'Segoe UI',Arial,sans-serif}.add input[type=text]{width:55%}
.add label.btn{cursor:pointer}.add input[type=file]{position:absolute;left:-9999px}
input,button,select{font:16px Arial,sans-serif;padding:6px}.code{font-size:28px;letter-spacing:6px;width:180px;text-align:center}
table{border-collapse:collapse;width:100%}td{padding:6px 8px;border-bottom:1px solid #222;vertical-align:top}td.n{text-align:right;white-space:nowrap}
</style></head><body>
<div class="top"><a href="/lite"><b>SANKTUARY</b></a><a href="/lite/cities">CITIES</a><a href="/lite/darkroom">Darkroom</a>${
  who
    ? `<a href="/lite/files">Files</a><a href="/lite/boards">Moodboards</a><form method="post" action="/lite/signout"><button>Sign out</button></form><span class="me">Signed in as <b>${h(who.username)}</b></span>`
    : `<a href="/lite/pair">Member sign-in</a>`
}</div>
<main>${main}</main></body></html>`;

// ── Pairing: a member signs another device in with a 6-digit code (Internet Explorer can't run Clerk's sign-in) ──
// "Sign in another device..." in the account menu makes a code for 5 minutes; typed into /lite/pair, the device gets
// the same session cookie as the desktop (8 hours), tied to a device record. Deleting the record (Sign out on the
// device, or "Sign out other devices" on the phone) ends it at once. The business portal still needs Clerk itself.
const pairCodes = new Map(); // code -> { sub, username, exp }
const pairTries = new Map(); // ip -> { n, since }
const pairedDevices = (() => {
  try {
    return JSON.parse(readFileSync(join(DATA, 'devices.json'), 'utf8'));
  } catch {
    return {};
  }
})();
const saveDevices = () => saveJson('devices.json', pairedDevices).catch(console.error);

async function pairApi(req, res, url) {
  // Only the desktop (a real Clerk token) can sign other devices in or out, not a device signed in with a code
  if (!req.headers.authorization) fail(401, 'Sign in required');
  const user = await currentUser(req, url, await loadConfig());
  const mine = () =>
    Object.entries(pairedDevices)
      .filter(([, d]) => d.sub === user.id)
      .map(([id, d]) => ({ id, name: d.name, created: d.created }));
  if (req.method === 'POST') {
    for (const [c, p] of pairCodes) if (p.exp < Date.now() || p.sub === user.id) pairCodes.delete(c);
    let code;
    do code = String(randomBytes(4).readUInt32BE() % 1e6).padStart(6, '0');
    while (pairCodes.has(code));
    pairCodes.set(code, { sub: user.id, username: user.username, exp: Date.now() + 5 * 60_000 });
    return json(res, { code, minutes: 5, devices: mine() });
  }
  if (req.method === 'DELETE') {
    for (const { id } of mine()) delete pairedDevices[id];
    await saveDevices();
    return json(res, { ok: true });
  }
  return json(res, { devices: mine() });
}

// Member pages in Lite read the same /api the desktop uses, over the loopback with the visitor's own cookie (and
// Cloudflare's headers, so tunnel-only rules still apply), so rights and logging stay in one place
const SELF = `http://${/^(0\.0\.0\.0|::)?$/.test(HOST) ? '127.0.0.1' : HOST}:${PORT}`;
async function liteApi(req, path, init = {}) {
  const headers = Object.fromEntries(
    ['cookie', 'cf-ray', 'cf-connecting-ip', 'cf-visitor'].filter((k) => req.headers[k]).map((k) => [k, req.headers[k]]),
  );
  const r = await fetch(SELF + path, { ...init, headers });
  if (!r.ok) fail(r.status, (await r.text()) || 'Not found');
  return r;
}
const liteSize = (n) =>
  n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${Math.round(n / 1024)} KB`
      : n < 1073741824
        ? `${(n / 1048576).toFixed(1)} MB`
        : `${(n / 1073741824).toFixed(1)} GB`;
const LITE_PICTURE = /\.(jpe?g|png|gif|webp|avif|heic|tiff?|psd|dng|cr2|cr3|nef|arw|raf|orf|rw2)$/i;
// Uploads: the desktop's chunked upload, in ES5 (IE11 has XHR, File and Blob.slice, but no fetch or arrow functions)
const LITE_UPLOAD = `<script>
function liteUpload(base){var files=document.getElementById('f').files,msg=document.getElementById('msg'),i=0,CH=8388608;
function say(t){msg.innerHTML='';msg.appendChild(document.createTextNode(t));}
function next(){if(i>=files.length){location.reload();return;}var file=files[i++],n=Math.max(1,Math.ceil(file.size/CH)),c=0,
id='lite'+Math.random().toString(36).slice(2,10)+(new Date()).getTime().toString(36);
function part(){if(c>=n)return next();var x=new XMLHttpRequest();
x.open('PUT',base+'/'+encodeURIComponent(file.name)+'?upload='+id+'&chunk='+c+'&chunks='+n+'&size='+file.size+'&chunkSize='+CH);
x.onload=function(){if(x.status>=300)return say('Upload failed: '+x.responseText);c++;say('Uploading '+file.name+': '+Math.round(c/n*100)+'%');part();};
x.onerror=function(){say('Upload failed: no connection');};x.send(file.slice(c*CH,(c+1)*CH));}
part();}
if(files.length)next();}
</script>`;

// ── Darkroom Lite: the desktop's film stocks plus the basic sliders, developed on the server with sharp ──
const LITE_STOCKS = { 24: 'Portra 400', 25: 'Kodachrome', 26: 'Cinestill 800T', 27: 'Classic Chrome', 28: 'Velvia 50' };
// The film stocks come from the desktop's own recipes (src/apps/filmLuts.ts), which Node can load as TypeScript from
// 22.18 on; on an older Node, Lite still develops everything but the stock
let filmLutsMod;
const filmLuts = async () => (filmLutsMod ??= await import('../src/apps/filmLuts.ts').catch(() => ({})));
const liteGrading = (q) => {
  const num = (k, min, max) => Math.min(max, Math.max(min, Number(q.get(k)) || 0));
  return {
    look: LITE_STOCKS[q.get('look')] ? Number(q.get('look')) : 0,
    exp: num('exp', -2, 2),
    con: num('con', -100, 100),
    warm: num('warm', -100, 100),
    sat: num('sat', -100, 100),
    grain: num('grain', 0, 100),
  };
};
// The full Darkroom: darkroom-render.html (the desktop's own shaders, src/darkroomRender.ts) in a headless browser.
// On the home PC that's the installed Edge; DARKROOM_BROWSER can point at another Chromium, or be "off" for the basic
// version only. Closed after 10 idle minutes. Every step has a time limit: a stuck browser must never hold a request.
const withinMs = (p, ms, what) =>
  Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error(`${what} took over ${ms / 1000}s`)), ms).unref())]);
let renderer = null;
let rendererIdle;
let renderQueue = Promise.resolve();
let rendererFailed = 0; // when it last failed to start: tried again after 5 minutes, not on every picture
function darkroomRenderer() {
  if (process.env.DARKROOM_BROWSER === 'off') return Promise.reject(new Error('Darkroom Lite renderer is off'));
  if (!renderer && Date.now() - rendererFailed < 5 * 60_000) return Promise.reject(new Error('No headless browser for Darkroom Lite'));
  renderer ??= (async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({
      ...(process.env.DARKROOM_BROWSER
        ? { executablePath: process.env.DARKROOM_BROWSER }
        : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' }),
      args: ['--ignore-gpu-blocklist', '--enable-unsafe-swiftshader'], // WebGL even without a usable GPU
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      timeout: 30_000,
    });
    // The browser goes when the server does (a deploy restarting it, or the tests stopping it)
    for (const sig of ['SIGINT', 'SIGTERM'])
      process.once(sig, () => Promise.race([browser.close(), new Promise((ok) => setTimeout(ok, 3000))]).finally(() => process.exit(0)));
    try {
      const page = await browser.newPage();
      await page.goto(`${SELF}/darkroom-render.html`, { timeout: 20_000 });
      await page.waitForFunction(() => window.develop, null, { timeout: 20_000 });
      return { browser, page, looks: await page.evaluate(() => window.darkroomLooks) };
    } catch (e) {
      browser.close().catch(() => {}); // an old build without the render page, say: don't leave Edge running
      throw e;
    }
  })().catch((e) => {
    renderer = null;
    rendererFailed = Date.now();
    throw e;
  });
  clearTimeout(rendererIdle);
  rendererIdle = setTimeout(() => {
    const r = renderer;
    renderer = null;
    r?.then(({ browser }) => browser.close()).catch(() => {});
  }, 10 * 60_000);
  rendererIdle.unref();
  return renderer;
}
const darkroomLooks = async () => {
  const starting = darkroomRenderer();
  try {
    return (await withinMs(starting, 60_000, 'Starting the Darkroom renderer')).looks;
  } catch (e) {
    if (renderer === starting) [renderer, rendererFailed] = [null, Date.now()]; // stuck: start afresh in 5 minutes
    throw e;
  }
};
// One picture at a time: the renderer is one page, and the PC has other work to do
const developFull = (buf, g, max) =>
  (renderQueue = renderQueue
    .catch(() => {})
    .then(async () => {
      const { page } = await darkroomRenderer();
      const url = await withinMs(
        page.evaluate(([src, p, m]) => window.develop(src, p, m), [`data:image/webp;base64,${buf.toString('base64')}`, g, max]),
        60_000,
        'Developing a picture',
      );
      return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
    }));
// Darkroom Lite's controls, as on the desktop: [key, label, min, max, step] slider, [key, label, [options]] menu, [key, label] tick box
const DR_SECTIONS = [
  [
    'Light and colour',
    [
      ['amount', 'Strength', 0, 1, 0.05],
      ['contrast', 'Contrast', 0.5, 2, 0.05],
      ['warmth', 'Warmth', -1, 1, 0.05],
      ['fade', 'Fade (lifted blacks)', 0, 1, 0.05],
      ['vignette', 'Vignette', 0, 1, 0.05],
      ['clarity', 'Clarity', -0.5, 1, 0.05],
      ['skinUniform', 'Skin uniformity', 0, 1, 0.05],
    ],
  ],
  [
    'Film',
    [
      ['grain', 'Grain', 0, 1, 0.05],
      ['grainSize', 'Grain size', 0, 1, 0.05],
      ['halation', 'Halation', 0, 1, 0.05],
      ['iphone6Grain', 'iPhone 6 grain'],
    ],
  ],
  [
    'CCD bloom',
    [
      ['bloomAmount', 'Bloom', 0, 1, 0.05],
      ['bloomTint', 'Bloom tint (cool to warm)', -1, 1, 0.1],
      ['lensReflection', 'Lens reflection', 0, 1, 0.05],
      ['ccdNoise', 'Sensor noise', 0, 1, 0.05],
    ],
  ],
  [
    'Blur',
    [
      ['blurMode', 'Blur', ['None', 'Uniform', 'Vignette', 'Pixelate']],
      ['blurRadius', 'Radius / pixel size', 0, 25, 1],
    ],
  ],
  [
    'Glitch',
    [
      ['glitchMode', 'Glitch', ['None', 'Datamosh', 'VHS', 'LCD', 'Galaxy']],
      ['glitchAmount', 'Intensity', 0, 1, 0.05],
      ['glitchThreshold', 'Threshold (datamosh)', 0, 1, 0.05],
    ],
  ],
  [
    'JPEG',
    [
      ['jpegQuality', 'JPEG quality', 1, 100, 1],
      ['resolution', 'Size before saving (smaller = mushier)', 0.05, 1, 0.05],
      ['jpegNoise', 'JPEG noise'],
      ['jpegSharpen', 'Oversharpen'],
      ['pixelate2x', 'Pixelate 2x'],
    ],
  ],
];
/** The settings from a Darkroom Lite form: each control clamped to its range, unset ones at the desktop's defaults. */
function fullGrading(q, looks) {
  const g = { preset: looks.presets.some((x) => x.id === Number(q.get('preset'))) ? Number(q.get('preset')) : 0 };
  for (const [key, , ...range] of DR_SECTIONS.flatMap(([, rows]) => rows)) {
    const d = looks.defaults[key];
    if (typeof d === 'boolean') g[key] = q.get(key) === '1';
    else if (!q.has(key) || !Number.isFinite(Number(q.get(key)))) g[key] = d;
    else
      g[key] = Math.min(
        Array.isArray(range[0]) ? range[0].length - 1 : range[1],
        Math.max(Array.isArray(range[0]) ? 0 : range[0], Number(q.get(key))),
      );
  }
  // Picking a film stock brings its grain, as on the desktop; leaving the stocks takes it away again
  const was = Number(q.get('was'));
  if (q.has('was') && was !== g.preset)
    Object.assign(
      g,
      looks.filmGrain[g.preset] ?? (looks.filmGrain[was] ? { grain: looks.defaults.grain, grainSize: looks.defaults.grainSize } : {}),
    );
  return g;
}

async function developLite(buf, g, max) {
  const { data: raw, info } = await sharp(buf)
    .rotate()
    .resize(max, max, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const data = new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.length); // writes clamp to 0..255 instead of wrapping
  // Exposure and warmth in linear light, then contrast around mid-grey: per channel, so one table each
  const lin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const enc = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.max(v, 0) ** (1 / 2.4) - 0.055);
  const k = 1 + g.con / 100;
  const curve = (x) => ((x = Math.min(Math.max(x, 0), 1)) < 0.5 ? 0.5 * (2 * x) ** k : 1 - 0.5 * (2 - 2 * x) ** k);
  const gains = [1 + g.warm * 0.002, 1, 1 - g.warm * 0.002].map((w) => w * 2 ** g.exp);
  const tables = gains.map((gain) => Uint8ClampedArray.from({ length: 256 }, (_, v) => Math.round(curve(enc(lin(v / 255) * gain)) * 255)));
  const sat = 1 + g.sat / 100;
  const lut = g.look && (await filmLuts()).filmLut?.(g.look);
  const n = 33;
  const grain = g.grain * 0.4;
  for (let i = 0; i < data.length; i += 3) {
    let r = tables[0][data[i]];
    let gr = tables[1][data[i + 1]];
    let b = tables[2][data[i + 2]];
    if (sat !== 1) {
      const l = 0.2126 * r + 0.7152 * gr + 0.0722 * b;
      r = l + (r - l) * sat;
      gr = l + (gr - l) * sat;
      b = l + (b - l) * sat;
    }
    if (lut) {
      // Trilinear lookup in the LUT, packed as in filmLuts.ts: x = blue slice * n + red, y = green
      const f = (v) => (Math.min(Math.max(v, 0), 255) / 255) * (n - 1);
      const [fr, fg, fb] = [f(r), f(gr), f(b)];
      const [r0, g0, b0] = [Math.min(n - 2, fr | 0), Math.min(n - 2, fg | 0), Math.min(n - 2, fb | 0)];
      const [dr, dg, db] = [fr - r0, fg - g0, fb - b0];
      const out = [0, 0, 0];
      for (let c = 0; c < 8; c++) {
        const [x, y, z] = [c & 1, (c >> 1) & 1, (c >> 2) & 1];
        const w = (x ? dr : 1 - dr) * (y ? dg : 1 - dg) * (z ? db : 1 - db);
        const o = ((g0 + y) * n * n + (b0 + z) * n + r0 + x) * 4;
        out[0] += lut[o] * w;
        out[1] += lut[o + 1] * w;
        out[2] += lut[o + 2] * w;
      }
      [r, gr, b] = out;
    }
    const noise = grain && (Math.random() - 0.5) * grain;
    data[i] = r + noise;
    data[i + 1] = gr + noise;
    data[i + 2] = b + noise;
  }
  return sharp(raw, { raw: info }).jpeg({ quality: 88 }).toBuffer();
}

// ── Moodboard Lite: a board as a grid, lane by lane (the moodboard of the month's moods), with photos, links and notes
// added at the bottom of a lane. No dragging: the board's layout stays the desktop's job.
const LITE_BOARD_UPLOAD = `<script>
function liteBoardPhoto(id){var f=document.getElementById('bf').files[0],msg=document.getElementById('bmsg');if(!f)return;
msg.innerHTML='Uploading...';var x=new XMLHttpRequest();x.open('PUT','/api/boards/'+id+'/assets?name='+encodeURIComponent(f.name));
x.onload=function(){if(x.status>=300){msg.innerHTML='';msg.appendChild(document.createTextNode('Upload failed: '+x.responseText));return;}
var r=JSON.parse(x.responseText),form=document.getElementById('photo');form.src.value=r.src;form.name.value=r.name;form.submit();};
x.onerror=function(){msg.innerHTML='Upload failed: no connection';};x.send(f);}
</script>`;
async function liteBoard(req, res, url, page, who, id) {
  if (!id) {
    const boards = await (await liteApi(req, '/api/boards')).json();
    return page(
      'Moodboards',
      `<div class="board"><h1>Moodboards</h1><div class="grid">${boards.map((b) => `<a class="card" href="/lite/boards/${h(encodeURIComponent(b.id))}"><span class="pic">&#127912;</span><span class="name"><b>${h(b.name)}</b></span><small class="dim">${b.items} items · ${liteDay(b.updated)}</small></a>`).join('') || '<p class="dim">No boards yet.</p>'}</div></div>`,
    );
  }
  const b = await loadBoard(decodeURIComponent(id)).catch(() => fail(404, 'No such board'));
  if (!canSeeBoard(who, b.meta)) fail(404, 'No such board');
  const items = [...b.items.values()].filter((i) => i.type !== 'edge');
  const lanes = moodLanes(items);
  const laneOf = (i) =>
    lanes.reduce((best, l) => (!best || Math.abs(l.x - (i.x + i.w / 2)) < Math.abs(best.x - (i.x + i.w / 2)) ? l : best), null);
  if (req.method === 'POST') {
    const q = new URLSearchParams(await body(req, 20_000));
    const lane = lanes.find((l) => l.mood === q.get('lane')) || null;
    const said = q.get('text')?.trim() || '';
    const kind = q.get('kind') === 'text' ? (/^(https?:\/\/|www\.)\S+$/i.test(said) ? 'link' : 'note') : q.get('kind');
    if (kind === 'link' && !q.get('url')) q.set('url', said);
    let item;
    if (kind === 'note' && q.get('text')?.trim())
      item = { type: 'note', w: 200, h: 140, color: '#fff59d', text: q.get('text').slice(0, 2000) };
    else if (kind === 'link' && q.get('url')?.trim()) {
      const clean = /^https?:\/\//i.test(q.get('url')) ? q.get('url').trim() : `https://${q.get('url').trim()}`;
      item = { type: 'link', w: 260, h: 64, url: clean, text: URL.canParse(clean) ? new URL(clean).hostname : clean };
    } else if (kind === 'image' && /^\/api\/boards\/[\w-]+\/assets\/[\w.-]+$/.test(q.get('src') || '')) {
      const meta = await sharp(join(DATA, 'boards', b.meta.id, 'assets', basename(q.get('src'))))
        .metadata()
        .catch(() => ({ width: 300, height: 300 }));
      item = {
        type: 'image',
        w: 300,
        h: Math.round((300 * meta.height) / meta.width) || 300,
        src: q.get('src'),
        name: String(q.get('name') || '').slice(0, 200),
      };
    }
    if (item) {
      const mine = lanes.length ? items.filter((i) => laneOf(i) === lane && !lanes.some((l) => l.id === i.id)) : items;
      const x = lane ? lane.x - item.w / 2 : 0;
      const y = Math.max(lane ? lane.y + 120 : 0, ...mine.map((i) => i.y + i.h + 40));
      const z = Math.max(0, ...items.map((i) => i.z || 0)) + 1;
      await liteApi(req, `/api/boards/${id}/ops`, {
        method: 'POST',
        body: JSON.stringify({ ops: [{ put: { id: randomUUID(), x, y, z, ...item } }] }),
      });
    }
    return res.writeHead(303, { location: `/lite/boards/${id}` }).end();
  }
  const card = (i) => {
    const pic = /^\/api\/boards\/[\w-]+\/assets\/([^?]+)/.exec(i.src || '')?.[1];
    if (i.type === 'image' && pic) return `<div class="face"><img src="/lite/asset/${h(id)}/${h(pic)}" alt=""></div>`;
    if (i.type === 'image' && i.src) return `<div class="face"><a href="${h(i.src)}">${h(i.name || 'Picture')}</a></div>`;
    if (i.url) return `<div class="face"><a href="${h(i.url)}">${h(i.text || i.url)}</a></div>`;
    if (i.type === 'note' || i.type === 'text')
      return i.text?.trim()
        ? `<div class="face" style="background:${i.type === 'note' ? '#2a2618' : 'transparent'};padding:8px;text-align:left">${h(i.text).replace(/\n/g, '<br>')}</div>`
        : '';
    return i.src ? `<div class="face"><a href="${h(i.src)}">${h(i.name || 'File')}</a></div>` : '';
  };
  const order = (list) =>
    list
      .sort((x, y) => x.y - y.y || x.x - y.x)
      .map(card)
      .join('');
  const shown = lanes.length
    ? lanes
        .map(
          (l) =>
            `<h2>${h(l.title)}</h2><div>${order(items.filter((i) => laneOf(i) === l && i.id !== l.id && !lanes.some((x) => x.id === i.id))) || '<p class="dim">Nothing yet.</p>'}</div>`,
        )
        .join('')
    : `<div>${order(items) || '<p class="dim">This board is empty.</p>'}</div>`;
  const where = lanes.length
    ? `<select name="lane">${lanes.map((l) => `<option value="${l.mood}">${h(l.title)}</option>`).join('')}</select> `
    : '';
  return page(
    b.meta.name,
    `<div class="board"><p class="sans"><a href="/lite/boards">&larr; Moodboards</a></p><h1>${h(b.meta.name)}</h1>
<div class="add"><form method="post"><input type="hidden" name="kind" value="text">${where}<input type="text" aria-label="Note or link" name="text" placeholder="Write a note or paste a link"> <button>Add</button></form>
<form method="post" id="photo" style="margin-top:8px"><input type="hidden" name="kind" value="image"><input type="hidden" name="src"><input type="hidden" name="name">${where}<label class="btn" for="bf">Add a photo</label><input type="file" id="bf" accept="image/*" onchange="liteBoardPhoto('${h(id)}')"> <span id="bmsg" class="dim"></span></form></div>${LITE_BOARD_UPLOAD}
${shown}</div>`,
  );
}

async function liteMember(req, res, url, page, who) {
  const [, , a, space, ...rest] = url.pathname.split('/');
  if (a === 'pair' || a === 'signout') {
    const form = (error = '') =>
      page(
        'Member sign-in',
        `<h1>Member sign-in</h1>${error ? `<p class="note">${h(error)}</p>` : ''}${who ? `<p>You're signed in as <b>${h(who.username)}</b>.</p>` : ''}<p>On your phone or computer, open Sanktuary, click your name at the top and choose <b>Sign in another device...</b> Type the 6-digit code here.</p>
<form method="post" action="/lite/pair"><p><input class="code" name="code" maxlength="6" autocomplete="off" inputmode="numeric" autofocus></p>
<p><label>Name this device <input name="name" value="Surface" maxlength="40"></label></p><p><button>Sign in</button></p></form>
<p class="dim">Signed-in devices stay signed in for 8 hours. Press Sign out when you're done, especially on a shared tablet.</p>`,
      );
    if (req.method !== 'POST') return a === 'signout' ? fail(405, 'Use the Sign out button') : form();
    const input = new URLSearchParams(await body(req, 10_000));
    if (a === 'signout') {
      const dev = sessionPayload(req)?.dev;
      if (dev && own(pairedDevices, dev)) (delete pairedDevices[dev], await saveDevices());
      return res.writeHead(303, { location: '/lite', 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` }).end();
    }
    const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
    const t = pairTries.get(ip);
    const tries = t && Date.now() - t.since < 10 * 60_000 ? t : { n: 0, since: Date.now() };
    if (tries.n >= 10) return form('Too many tries. Wait 10 minutes and get a new code.');
    pairTries.set(ip, { ...tries, n: tries.n + 1 });
    const code = String(input.get('code') || '').replace(/\D/g, '');
    const hit = pairCodes.get(code);
    if (!hit || hit.exp < Date.now()) return form("That code didn't work. Codes last 5 minutes: get a new one and try again.");
    pairCodes.delete(code);
    const id = randomUUID();
    pairedDevices[id] = {
      sub: hit.sub,
      username: hit.username,
      name: String(input.get('name') || 'Device').slice(0, 40),
      created: new Date().toISOString(),
    };
    await saveDevices();
    return res.writeHead(303, { location: '/lite/files', 'set-cookie': sessionCookie(req, { id: hit.sub }, id) }).end();
  }
  if (!who) return res.writeHead(303, { location: '/lite/pair' }).end();
  const path = rest.join('/'); // still %-encoded, as the API wants it
  const api = `/api/files/${space}/${path}`;
  const crumbs = [space, ...rest].filter(Boolean);
  if (a === 'asset') {
    // A board's picture as JPEG: /lite/asset/<board>/<file>
    const buf = Buffer.from(await (await liteApi(req, `/api/boards/${space}/assets/${rest[0] || ''}?view`)).arrayBuffer());
    const jpg = await sharp(buf, { animated: false }).jpeg({ quality: 82 }).toBuffer();
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=86400' });
    return res.end(jpg);
  }
  if (a === 'jpg') {
    // A picture from the member's files as JPEG (the desktop's previews are WebP, which IE can't show)
    // ?thumb: a small one for the Files grid (the 2GB tablet shows dozens at once)
    const thumb = url.searchParams.has('thumb');
    const buf = Buffer.from(await (await liteApi(req, `${api}?preview=${thumb ? 800 : 1600}`)).arrayBuffer());
    const jpg = await (thumb ? sharp(buf).resize(360, 270, { fit: 'inside' }) : sharp(buf)).jpeg({ quality: thumb ? 72 : 82 }).toBuffer();
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600' });
    return res.end(jpg);
  }
  if (a === 'open') {
    const name = decodeURIComponent(rest[rest.length - 1] || '');
    const up = `/lite/files/${crumbs.slice(0, -1).join('/')}`;
    const view = LITE_PICTURE.test(name)
      ? `<p><img src="/lite/jpg/${h(space)}/${h(path)}" alt=""></p>`
      : /\.(mp3|m4a|aac)$/i.test(name)
        ? `<p><audio controls src="${h(api)}"></audio></p>`
        : /\.(mp4|m4v)$/i.test(name)
          ? `<p><video controls style="max-width:100%" src="${h(api)}"></video></p>`
          : `<p class="dim">This kind of file can't be shown here. Download it to open it.</p>`;
    return page(
      name,
      `<p><a href="${h(up)}">&larr; Back</a></p><h1>${h(name)}</h1>${view}<p>${
        LITE_PICTURE.test(name) ? `<a class="btn" href="/lite/darkroom/${h(space)}/${h(path)}">Edit in Darkroom</a>` : ''
      }<a class="btn" href="${h(api)}?download">Download</a></p>`,
    );
  }
  if ((a === 'darkroom' && space) || a === 'develop') {
    // The desktop Darkroom itself in a headless browser when the server has one; the basic sharp version otherwise
    const looks = await darkroomLooks().catch((e) => (console.error('Darkroom Lite renderer:', e.message), null));
    const g = looks ? fullGrading(url.searchParams, looks) : liteGrading(url.searchParams);
    const name = decodeURIComponent(rest[rest.length - 1] || '');
    const source = async (max) => {
      const buf = Buffer.from(await (await liteApi(req, `${api}?preview=2400`)).arrayBuffer());
      return looks ? developFull(buf, g, max) : developLite(buf, g, max);
    };
    if (a === 'develop') {
      const jpg = await source(url.searchParams.has('download') ? 2400 : 1000);
      const headers = { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600' };
      if (url.searchParams.has('download'))
        headers['content-disposition'] =
          `attachment; filename*=UTF-8''${encodeURIComponent(name.replace(/\.[^.]+$/, '') + ' (Darkroom).jpg')}`;
      res.writeHead(200, headers);
      return res.end(jpg);
    }
    const query = new URLSearchParams(
      Object.entries(g).flatMap(([k, v]) => (v === false ? [] : [[k, v === true ? '1' : String(v)]])),
    ).toString();
    let saved = '';
    if (req.method === 'POST') {
      // Save a copy next to the original (never over it); the server picks a free name if one is taken
      const jpg = await source(2400);
      const to = `/api/files/${[space, ...rest.slice(0, -1)].join('/')}/${encodeURIComponent(name.replace(/\.[^.]+$/, '') + ' (Darkroom).jpg')}`;
      const r = await liteApi(req, `${to}?upload=lite${randomBytes(6).toString('hex')}&chunk=0&chunks=1&size=${jpg.length}`, {
        method: 'PUT',
        body: jpg,
      }).then(
        (x) => x.json(),
        (e) => ({ error: e.message }),
      );
      saved = r.error
        ? `<p class="note">Couldn't save: ${h(r.error)}. Use Download instead.</p>`
        : `<p class="note">Saved as <b>${h(r.name)}</b> in this folder.</p>`;
    }
    const slider = (key, label, min, max, step) =>
      `<p><label>${label} <input type="range" name="${key}" min="${min}" max="${max}" step="${step}" value="${g[key]}" onchange="this.form.submit()"></label> <small>${+g[key].toFixed(2)}</small></p>`;
    const select = (key, label, options) =>
      `<p><label>${label} <select name="${key}" onchange="this.form.submit()">${options
        .map((o, i) => `<option value="${i}"${g[key] === i ? ' selected' : ''}>${o}</option>`)
        .join('')}</select></label></p>`;
    const controls = looks
      ? `<input type="hidden" name="was" value="${g.preset}"><p><label>Look <select name="preset" onchange="this.form.submit()">${[
          ['swag', 'Swag'],
          ['goth', 'Goth'],
          ['camera', '1-click cameras'],
          ['film', 'Film stocks'],
        ]
          .map(
            ([cat, title]) =>
              `<optgroup label="${title}">${looks.presets
                .filter((x) => x.category === cat && (x.id || cat === 'swag'))
                .map((x) => `<option value="${x.id}"${x.id === g.preset ? ' selected' : ''}>${h(x.name)}</option>`)
                .join('')}</optgroup>`,
          )
          .join('')}</select></label></p>${DR_SECTIONS.map(
          ([title, rows]) =>
            `<h2>${title}</h2>${rows
              .map(([key, label, ...rest]) =>
                Array.isArray(rest[0])
                  ? select(key, label, rest[0])
                  : rest.length
                    ? slider(key, label, ...rest)
                    : `<p><label><input type="checkbox" name="${key}" value="1"${g[key] ? ' checked' : ''} onclick="this.form.submit()"> ${label}</label></p>`,
              )
              .join('')}`,
        ).join('')}`
      : `<p><label>Look <select name="look" onchange="this.form.submit()">${[[0, 'None'], ...Object.entries(LITE_STOCKS)]
          .map(([id, n]) => `<option value="${id}"${+id === g.look ? ' selected' : ''}>${h(n)}</option>`)
          .join(
            '',
          )}</select></label></p>${slider('exp', 'Exposure', -2, 2, 0.25)}${slider('con', 'Contrast', -100, 100, 10)}${slider('warm', 'Warmth', -100, 100, 10)}${slider('sat', 'Saturation', -100, 100, 10)}${slider('grain', 'Grain', 0, 100, 10)}`;
    return page(
      `${name} · Darkroom`,
      `<p><a href="/lite/open/${h(space)}/${h(path)}">&larr; Back</a></p><h1>Darkroom</h1>${saved}
<p><img src="/lite/develop/${h(space)}/${h(path)}?${h(query)}" alt=""></p>
<form method="post" action="?${h(query)}"><p><button>Save a copy</button> <a class="btn" href="/lite/develop/${h(space)}/${h(path)}?${h(query)}&amp;download">Download</a> <a class="btn" href="/lite/darkroom/${h(space)}/${h(path)}">Reset</a></p></form>
<form method="get">${controls}<p><button>Preview</button></p></form>
<p class="dim">Changes show after a second or two: your home server develops the picture, not this device.</p>`,
    );
  }
  if (a === 'boards') return liteBoard(req, res, url, page, who, space);
  // Darkroom from the top bar: the Files grid in "pick a photo" mode, where a picture opens straight in Darkroom
  const pick = url.searchParams.has('pick') || (a === 'darkroom' && !space);
  const keep = pick ? '?pick' : '';
  if (!space) {
    const me = await (await liteApi(req, '/api/me')).json();
    return page(
      pick ? 'Darkroom' : 'Files',
      `<h1>${pick ? 'Darkroom' : 'Files'}</h1>${pick ? '<p class="dim sans">Pick a photo to edit.</p>' : ''}<div class="grid">${me.spaces
        .map((s) =>
          s.online
            ? `<a class="card" href="/lite/files/${h(encodeURIComponent(s.id))}${keep}"><span class="pic">&#128193;</span><span class="name"><b>${h(s.name)}</b></span></a>`
            : `<span class="card"><span class="pic dim">&#128193;</span><span class="name">${h(s.name)}</span><small class="dim">Drive not connected</small></span>`,
        )
        .join('')}</div>`,
    );
  }
  const list = await (await liteApi(req, `${api}?list`)).json();
  const cards = list.entries
    .filter((e) => !e.name.startsWith('.') && (!pick || e.isDir || LITE_PICTURE.test(e.name)))
    .sort((x, y) => y.isDir - x.isDir || x.name.localeCompare(y.name))
    .map((e) => {
      const to = h(`${crumbs.join('/')}/${encodeURIComponent(e.name)}`);
      const ext = (/\.(\w{1,5})$/.exec(e.name)?.[1] || '').toUpperCase();
      const [href, pic] = e.isDir
        ? [`/lite/files/${to}${keep}`, '<span class="pic">&#128193;</span>']
        : LITE_PICTURE.test(e.name)
          ? [`/lite/${pick ? 'darkroom' : 'open'}/${to}`, `<span class="pic" style="background-image:url('/lite/jpg/${to}?thumb')"></span>`]
          : [`/lite/open/${to}`, `<span class="pic" style="font-size:20px;color:#b9b2a6">${h(ext || 'FILE')}</span>`];
      return `<a class="card" href="${href}">${pic}<span class="name">${h(e.name)}</span><small class="dim">${e.isDir ? 'Folder' : `${liteSize(e.size)} · ${liteDay(e.modified)}`}</small></a>`;
    })
    .join('');
  const canUpload = ['upload', 'edit'].includes(list.rights) && !list.combined;
  return page(
    pick ? 'Darkroom' : 'Files',
    `<p class="sans"><a href="/lite/files${keep}">${pick ? 'Darkroom' : 'Files'}</a> / ${crumbs
      .map((c, i) => `<a href="/lite/files/${h(crumbs.slice(0, i + 1).join('/'))}${keep}">${h(decodeURIComponent(c))}</a>`)
      .join(
        ' / ',
      )}</p>${list.lockedBy ? `<p class="note">${h(list.lockedBy.user)} has "${h(list.lockedBy.project)}" checked out, so it can't be changed here.</p>` : ''}${
      canUpload && !pick
        ? `<p class="sans"><input type="file" id="f" multiple> <button type="button" onclick="liteUpload(${h(JSON.stringify(api.replace(/\/$/, '')))})">Upload</button> <span id="msg" class="dim"></span></p>${LITE_UPLOAD}`
        : ''
    }<div class="grid">${cards || `<p class="dim">${pick ? 'No photos in this folder.' : 'This folder is empty.'}</p>`}</div>`,
  );
}

async function litePage(req, res, url) {
  const [, , a, b, c] = url.pathname.split('/');
  const who = sessionPayload(req) && (await currentUser(req, url, await loadConfig()).catch(() => null));
  const page = (title, main) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
    res.end(liteShell(title, main, who));
  };
  if (['pair', 'signout', 'files', 'open', 'jpg', 'darkroom', 'develop', 'boards', 'asset'].includes(a))
    return liteMember(req, res, url, page, who);
  if (a === 'img') {
    if (!LITE_IMG[b] || !/^[\w-]+\.jpg$/.test(c || '')) fail(404, 'Not found');
    const file = LITE_IMG[b][1](c.slice(0, -4));
    if (!existsSync(file)) fail(404, 'Not found');
    const jpg = await sharp(file).resize(1200, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=86400' });
    return res.end(jpg);
  }
  if (a === 'magazine') {
    const names = (await readdir(join(DIST, 'magazine', 'pages')).catch(() => [])).filter((n) => n.endsWith('.webp')).sort();
    const order = [
      'cover.webp',
      ...names.filter((n) => n !== 'cover.webp' && n !== 'back.webp'),
      ...(names.includes('back.webp') ? ['back.webp'] : []),
    ];
    return page(
      'CITIES Vol. 1',
      `<h1>CITIES Vol. 1</h1><p class="dim">Twin Cities artists in their own words. Scroll down to read the issue.</p>${order
        .map((n) => `<p><img src="${liteImg(`/magazine/pages/${n}`)}" alt=""></p>`)
        .join('')}`,
    );
  }
  const db = await loadBlog();
  if (a === 'cities' && b === 'heart' && c) {
    const x = Object.values(db.people || {}).find((p) => p.published && !p.deleted && p.slug === c) || fail(404, 'Not found');
    const p = personView(x, true);
    const stories = Object.values(db.posts)
      .filter((s) => s.published && !s.deleted && (s.people || []).includes(x.id))
      .map((s) => ownPostView(s));
    return page(
      `${p.name} · CITIES`,
      `<h1>${h(p.name)}</h1>${p.role ? `<p class="dim">${h(p.role)}</p>` : ''}${p.portraits.map((u) => `<p><img src="${h(liteImg(u))}" alt=""></p>`).join('')}${[
        p.info,
        p.note,
      ]
        .filter(Boolean)
        .map((t) => `<p>${h(t).replace(/\n+/g, '<br>')}</p>`)
        .join(
          '',
        )}${p.links.length ? `<p>${p.links.map((l) => `<a class="btn" href="${h(l)}">${h(l.replace(/^https?:\/\/(www\.)?/, ''))}</a>`).join('')}</p>` : ''}${
        stories.length ? `<h2>Stories</h2><ul>${stories.map(litePostLink).join('')}</ul>` : ''
      }`,
    );
  }
  if (a === 'cities' && b && !(BLOG_SECTIONS[b] && !c)) {
    const own = !c && Object.values(db.posts).find((x) => x.published && !x.deleted && (x.slug === b || x.id === b));
    const p = own
      ? ownPostView(own, true)
      : (c && (await Promise.all(db.feeds.map(readFeed))).flatMap((f) => f.items).find((i) => i.url === `/cities/${b}/${c}`)) ||
        fail(404, 'Not found');
    const body =
      p.html ??
      String(p.body || '')
        .split(/\n{2,}/)
        .map((para) =>
          /^\/api\/blog\/images\/[\w-]+\.webp$/.test(para.trim())
            ? `<p><img src="${liteImg(para.trim())}" alt=""></p>`
            : `<p>${h(para).replace(/https:\/\/[^\s<]+/g, (u) => `<a href="${u}">${u}</a>`)}</p>`,
        )
        .join('');
    return page(
      `${p.title} · CITIES`,
      `<h1>${h(p.title)}</h1>${p.preface ? `<p class="dim"><i>${h(p.preface)}</i></p>` : ''}<p><small>${h(p.publication)}${
        p.author && p.author !== p.publication ? ' · ' + h(p.author) : ''
      } · ${liteDay(p.date)}</small></p>${p.image && !body.includes(p.image) ? `<p><img src="${h(liteImg(p.image))}" alt=""></p>` : ''}${body}${
        p.people?.length
          ? `<h2>People in this story</h2><ul>${p.people.map((x) => `<li><a href="/lite${h(x.url)}">${h(x.name)}</a></li>`).join('')}</ul>`
          : ''
      }`,
    );
  }
  const posts = await latestPosts(a === 'cities' ? 60 : 12);
  const people = Object.values(db.people || {})
    .filter((x) => x.published && !x.deleted)
    .sort((x, y) => x.name.localeCompare(y.name))
    .map((x) => personView(x));
  const heart = people.length
    ? `<h2>Heart of the Cities</h2><div>${people
        .map(
          (x) =>
            `<a class="face" href="/lite${h(x.url)}">${x.portrait ? `<img src="${h(liteImg(x.portrait))}" alt=""><br>` : ''}${h(x.name)}</a>`,
        )
        .join('')}</div>`
    : '';
  if (a === 'cities')
    return page(
      'CITIES',
      `<h1>CITIES</h1><p class="dim">Stories from the Twin Cities arts scene, told by the people in it.</p>${heart}<h2>Latest</h2><ul>${posts.map(litePostLink).join('')}</ul>`,
    );
  if (a) fail(404, 'Not found');
  const today = localDate();
  const events = Object.values((await loadTimeline()).items)
    .filter((i) => i.public && !i.members && i.status !== 'Cancelled' && (i.end || i.start) >= today)
    .sort((x, y) => x.start.localeCompare(y.start))
    .slice(0, 8);
  const releases = Object.values((await publicTracks()).releases)
    .filter(publicRelease)
    .sort((x, y) => (y.date || '9').localeCompare(x.date || '9'));
  const storeLinks = (r) =>
    RELEASE_STORES.filter((s) => /^https:\/\//.test(r.stores?.[s] || ''))
      .map(
        (s) =>
          `<a class="btn" href="${h(r.stores[s])}">${h(s === 'presave' ? 'Pre-save' : s.replace(/([A-Z])/g, ' $1').replace(/^./, (m) => m.toUpperCase()))}</a>`,
      )
      .join('');
  return page(
    'Sanktuary',
    `<p class="note">You're on Sanktuary Lite, made for older browsers like Internet Explorer. ${
      who
        ? `Your files are under <a href="/lite/files">Files</a>.`
        : `Members can <a href="/lite/pair">sign in with a code</a> from their phone.`
    } The full desktop, the video editor, the map and the live sky need a newer browser (Edge, Chrome, Firefox or Safari).</p>
<h1>Sanktuary</h1><p>${h((await loadFront()).intro)}</p>
<h2>CITIES</h2><p><a class="btn" href="/lite/cities">All stories</a><a class="btn" href="/lite/magazine">Read the magazine</a></p><ul>${posts.map(litePostLink).join('')}</ul>${heart}${
      releases.length
        ? `<h2>Music</h2>${releases.map((r) => `<p><b>${h(r.title)}</b>${r.artist ? ` · ${h(r.artist)}` : ''} <small>${liteDay(r.date)}</small><br>${storeLinks(r)}</p>`).join('')}`
        : ''
    }${
      events.length
        ? `<h2>Coming up</h2><ul>${events.map((e) => `<li><b>${h(e.title)}</b><br><small>${liteDay(e.start)}${e.time ? ' · ' + h(e.time) : ''}${e.location ? ' · ' + h(e.location) : ''}</small></li>`).join('')}</ul>`
        : ''
    }`,
  );
}

// /write: where members start drafts for CITIES (signed in, never public); admins publish in Admin Panel > CITIES
const WRITE_PAGE = new URL('./write.html', import.meta.url);
function writePage(req, res, url) {
  if (!/^\/write\/?$/.test(url.pathname)) return staticFile(req, res, url);
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:",
  });
  return pipeline(createReadStream(WRITE_PAGE), res);
}

// ── Stories: a folder of photos and videos told as a full-screen guided story at /story/<slug> ──
// (the first one: Heart of the Cities). Admins pick the folder in Admin Panel > Stories; each subfolder becomes a
// chapter, "photo.txt" next to "photo.jpg" is its caption, and captions / order / hiding are edited there. The story
// points at drive + path so it survives spaces changing. Visitors only ever get resized pictures (never the
// original files), and only the files the story lists, from inside its folder.
const STORY_PAGE = new URL('./story.html', import.meta.url);
const STORY_IMAGE = new Set(['.jpg', '.jpeg', '.png', '.webp', '.avif', '.tif', '.tiff']);
const STORY_VIDEO = new Set(['.mp4', '.m4v', '.webm', '.mov']);
const STORY_WIDTHS = [800, 1600, 2400];
// Pictures and clips on public pages: Cloudflare keeps them for 10 minutes (see ops/README.md, "Cloudflare cache
// rule"). Short, because story items are addressed by position and covers can be swapped under the same URL.
const PUBLIC_MEDIA = 'public, max-age=600';
let storiesDb = null;
let storiesSaved = Promise.resolve();
const loadStories = async () => (storiesDb ??= await readJson('stories.json', { stories: {} }));
const saveStories = () => (storiesSaved = storiesSaved.then(() => saveJson('stories.json', storiesDb)).catch(console.error));

/** The story's folder right now (drive letters can change), or null while its drive is unplugged. */
async function storyRoot(st) {
  const dir = driveDir(await loadConfig(), await loadStatus(), st.drive);
  return dir ? join(dir, st.dpath) : null;
}

/** Photos and videos in name order; one level of subfolders become chapters; "name.txt" is a caption. */
async function scanStory(root) {
  const items = [];
  const add = async (dir, chapter) => {
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => []))
      .filter((e) => !HIDDEN.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const names = new Set(entries.map((e) => e.name.toLowerCase()));
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!chapter) await add(join(dir, e.name), e.name.slice(0, 100));
        continue;
      }
      const ext = extname(e.name).toLowerCase();
      const kind = STORY_IMAGE.has(ext) ? 'image' : STORY_VIDEO.has(ext) ? 'video' : null;
      if (!kind || items.length >= 500) continue;
      const base = e.name.slice(0, e.name.length - ext.length);
      const caption = names.has(`${base}.txt`.toLowerCase())
        ? (await readFile(join(dir, `${base}.txt`), 'utf8').catch(() => '')).trim().slice(0, 1000)
        : '';
      items.push({ file: relative(root, join(dir, e.name)).split(sep).join('/'), kind, chapter, caption, hidden: false });
    }
  };
  await add(root, '');
  return items;
}

async function storiesApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  if (!user.admin) fail(403, 'Administrators only');
  const db = await loadStories();
  const slug = url.pathname.split('/')[3];
  const now = new Date().toISOString();
  if (req.method === 'GET' && !slug)
    return json(
      res,
      Object.values(db.stories).filter((st) => !st.deleted),
    );
  if (req.method === 'POST' && !slug) {
    const input = await jsonBody(req);
    const title =
      String(input.title || '')
        .trim()
        .slice(0, 100) || fail(400, 'Give the story a title');
    const ref = fileRef(input.folder) || fail(400, 'Pick the folder with the photos and videos');
    const space = spacesFor(user, cfg, await loadStatus()).find((x) => x.id === ref.space) || fail(404, 'No such space');
    const { abs } = locateIn(space, ref.path);
    if (!(await stat(abs).catch(() => null))?.isDirectory()) fail(404, 'No such folder');
    const items = await scanStory(abs);
    if (!items.length) fail(400, 'There are no photos or videos in that folder');
    const base = slugify(title) || 'story';
    let id = base;
    for (let n = 2; own(db.stories, id) || id in Object.prototype; n++) id = `${base}-${n}`;
    const st = {
      slug: id,
      title,
      subtitle: '',
      intro: '',
      ...onDrive(space, abs),
      folderName: basename(abs),
      public: false,
      items,
      created: now,
      updated: now,
    };
    db.stories[id] = st;
    saveStories();
    return json(res, st);
  }
  const st = (own(db.stories, slug) && !db.stories[slug].deleted && db.stories[slug]) || fail(404, 'No such story');
  if (req.method === 'PATCH') {
    const input = await jsonBody(req);
    for (const [k, max] of Object.entries({ title: 100, subtitle: 200, intro: 4000 }))
      if (input[k] !== undefined) st[k] = String(input[k] ?? '').slice(0, max);
    if (!st.title.trim()) fail(400, 'Give the story a title');
    if (input.public !== undefined) st.public = !!input.public;
    if (Array.isArray(input.items)) {
      // Reorder, caption and hide: only files the story already lists (the server found them, not the browser)
      const known = new Map(st.items.map((i) => [i.file, i]));
      const next = [];
      for (const i of input.items) {
        const k = known.get(i?.file);
        if (!k || next.some((x) => x.file === k.file)) continue;
        next.push({ ...k, caption: String(i.caption ?? k.caption).slice(0, 1000), hidden: !!i.hidden });
      }
      st.items = [...next, ...st.items.filter((i) => !next.some((x) => x.file === i.file))];
    }
    if (input.rescan) {
      // New files are added at the end, removed ones drop out; order and captions of the rest stay
      const root = (await storyRoot(st)) || fail(503, "The story's drive isn't connected");
      const found = await scanStory(root);
      const still = new Set(found.map((i) => i.file));
      const had = new Set(st.items.map((i) => i.file));
      st.items = [...st.items.filter((i) => still.has(i.file)), ...found.filter((i) => !had.has(i.file))];
    }
    st.updated = now;
    saveStories();
    return json(res, st);
  }
  if (req.method === 'DELETE') {
    st.deleted = now; // kept in the file, just hidden; the photos themselves are never touched
    st.public = false;
    saveStories();
    return json(res, { ok: true });
  }
  fail(404, 'Unknown story action');
}

/** /api/public/story/<slug> (the story) and /api/public/story/<slug>/<n>?w= (its n-th picture or video). */
async function storyPublic(req, res, url) {
  const [, , , , slug, n] = url.pathname.split('/');
  const st = own((await loadStories()).stories, slug);
  let ok = !!st && !st.deleted && st.public;
  if (st && !st.deleted && !ok) {
    // Admins can look at a story before it's public
    const user = await currentUser(req, url, await loadConfig()).catch(() => null);
    ok = !!user?.admin;
  }
  if (!ok) fail(404, 'No such story');
  const shown = st.items.filter((i) => !i.hidden);
  if (n === undefined || n === '') {
    if (st.public) count('view', `story:${st.slug}`);
    res.setHeader('cache-control', st.public ? 'public, max-age=60' : 'no-store');
    return json(res, {
      title: st.title,
      subtitle: st.subtitle,
      intro: st.intro,
      items: shown.map((i, k) => ({ n: k, kind: i.kind, chapter: i.chapter, caption: i.caption })),
    });
  }
  const item = (/^\d{1,4}$/.test(n) && shown[Number(n)]) || fail(404, 'Not found');
  const root = (await storyRoot(st)) || fail(503, 'This story is offline right now');
  const abs = resolve(root, ...item.file.split('/'));
  if (!inside(resolve(root), abs)) fail(400, 'Bad path');
  const cache = st.public ? PUBLIC_MEDIA : 'no-store'; // an admin's look at an unpublished story stays off the edge
  if (item.kind === 'image') {
    const w = Number(url.searchParams.get('w'));
    return thumb(res, abs, STORY_WIDTHS.includes(w) ? w : 1600, cache);
  }
  res.setHeader('cache-control', cache);
  return stream(req, res, new URLSearchParams(), abs);
}

function storyPage(req, res, url) {
  if (!/^\/story\/[\w-]{1,80}\/?$/.test(url.pathname)) fail(404, 'No such story');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy':
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'",
  });
  return pipeline(createReadStream(STORY_PAGE), res);
}

// ── /welcome: the landing page (Home, Prints at /prints, MRND, MHOTC, Events; Shop is /shop, CITIES is /cities). Visitors see it full screen on the desktop. ──
const WELCOME_PAGE = new URL('./welcome.html', import.meta.url);
function welcomePage(req, res, url) {
  if (!/^\/(welcome(\/(mrnd|mhotc|events|prints))?|prints)\/?$/i.test(url.pathname)) fail(404, 'Not found');
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' https: data:",
  });
  return pipeline(createReadStream(WELCOME_PAGE), res);
}

// ── Public release pages (/release/<slug>) and the portfolio (/portfolio) ──
// A release is public when "Announce publicly" is ticked and it isn't private to some members. Its page shows
// only the songs ticked "Show on the public page": title, credits, links, and (if a preview start is set) a
// 30-second clip. Covers are resized pictures. Full bounces and file names never leave the server.
const RELEASE_PAGE = new URL('./release.html', import.meta.url);
const PORTFOLIO_PAGE = new URL('./portfolio.html', import.meta.url);
// A page can be temporary (like a pre-release landing page): after "page ends on" it's gone, lists included
const publicRelease = (r) =>
  r && r.public && !r.deleted && !r.members && r.slug && !(r.pageUntil && r.pageUntil < new Date().toISOString().slice(0, 10));
// Where a release can be heard or pre-saved; shown as big buttons on its page (https links only)
const RELEASE_STORES = [
  'presave',
  'spotify',
  'appleMusic',
  'youtubeMusic',
  'tidal',
  'amazonMusic',
  'deezer',
  'soundcloud',
  'bandcamp',
  'audiomack',
];

/** A public release's page address, /release/<slug>: given once, then fixed so shared links keep working. */
function giveSlug(db, r) {
  if (r.slug) return;
  const base = slugify(r.title) || 'release';
  let slug = base;
  for (let n = 2; Object.values(db.releases).some((x) => x !== r && x.slug === slug); n++) slug = `${base}-${n}`;
  r.slug = slug;
  saveTracks();
}
/** Releases made public before pages existed get their address the first time anything public is read. */
async function publicTracks() {
  const db = await loadTracks();
  for (const r of Object.values(db.releases)) if (r.public && !r.deleted && !r.members) giveSlug(db, r);
  return db;
}

/** A file a release points at, as the server (not a member) sees it; null if its space or drive is gone. */
async function releaseFile(ref) {
  if (!ref || ref.space === 'me') return null;
  const space = spacesFor({ username: '', admin: true }, await loadConfig(), await loadStatus()).find((x) => x.id === ref.space);
  if (!space?.online) return null;
  try {
    return locateIn(space, ref.path).abs;
  } catch {
    return null;
  }
}

async function releaseView(r) {
  const tdb = await loadTracks();
  const listed = new Set((await listedPeople()).map((p) => p.username));
  const st = r.story && (await loadStories()).stories[r.story];
  const tracks = Object.values(tdb.tracks)
    .filter((t) => t.release === r.id && !t.deleted && t.onPage)
    .sort((a, b) => a.n - b.n)
    .map((t) => ({
      id: t.id,
      n: t.n,
      title: t.title,
      slug: slugify(t.title) || t.id,
      credits: t.credits || '',
      // Members on the master split who show in the public directory, linked to their card there (no shares)
      people: (t.master?.splits || []).filter((x) => listed.has(x.member)).map((x) => ({ name: x.name, role: x.role, username: x.member })),
      links: Object.fromEntries(Object.entries(t.links || {}).filter(([, v]) => /^https:\/\//.test(v))),
      preview: t.previewAt !== null && t.previewAt !== undefined && !!t.bounce,
    }));
  return {
    slug: r.slug,
    title: r.title,
    kind: r.kind,
    date: r.date,
    artist: r.artist || '',
    blurb: r.blurb || '',
    stores: r.stores || {},
    video: r.videoId || null, // a YouTube video id, embedded from youtube-nocookie.com
    cover: !!r.cover,
    story: st && st.public && !st.deleted ? { slug: st.slug, title: st.title } : null,
    tracks,
  };
}

async function releasePublic(req, res, url) {
  const [, , , , slug, part, id] = url.pathname.split('/'); // /api/public/release/<slug>[/cover | /preview/<track>]
  const tdb = await publicTracks();
  const r = Object.values(tdb.releases).find((x) => x.slug === slug && publicRelease(x)) || fail(404, 'No such release');
  if (!part) {
    count('view', `release:${r.slug}`);
    res.setHeader('cache-control', 'public, max-age=60');
    return json(res, await releaseView(r));
  }
  if (part === 'cover') {
    const file = (await releaseFile(r.cover)) || fail(404, 'No cover');
    const w = Number(url.searchParams.get('w'));
    return thumb(res, file, [400, 800, 1600].includes(w) ? w : 800, PUBLIC_MEDIA);
  }
  if (part === 'preview') {
    const t = own(tdb.tracks, id);
    if (!t || t.deleted || t.release !== r.id || !t.onPage || t.previewAt === null || t.previewAt === undefined) fail(404, 'No preview');
    const file = (await releaseFile(t.bounce)) || fail(404, 'No preview');
    res.setHeader('cache-control', 'public, max-age=3600');
    return stream(req, res, new URLSearchParams(), await audioClipFile(file, t.previewAt));
  }
  fail(404, 'Not found');
}

/** The portfolio: statement, bio and contact (Admin Panel > Front page), and everything that's public. */
async function portfolioPublic(req, res) {
  const front = await loadFront();
  const pf = front.portfolio || {};
  const tdb = await publicTracks();
  const today = localDate();
  const releases = await Promise.all(
    Object.values(tdb.releases)
      .filter(publicRelease)
      .sort((a, b) => (b.date || '9').localeCompare(a.date || '9'))
      .map(releaseView),
  );
  const stories = Object.values((await loadStories()).stories)
    .filter((st) => st.public && !st.deleted)
    .map((st) => ({ slug: st.slug, title: st.title, subtitle: st.subtitle, count: st.items.filter((i) => !i.hidden).length }));
  const events = Object.values((await loadTimeline()).items)
    .filter((i) => i.public && !i.members && i.status !== 'Cancelled')
    .sort((a, b) => b.start.localeCompare(a.start))
    .map((i) => ({
      title: i.title,
      kind: i.kind,
      start: i.start,
      end: i.end,
      location: i.location,
      link: i.link || null,
      past: (i.end || i.start) < today,
    }));
  count('view', 'portfolio');
  res.setHeader('cache-control', 'public, max-age=60');
  return json(res, {
    name: pf.name || 'Sanktuary',
    tagline: pf.tagline || '',
    statement: pf.statement || '',
    bio: pf.bio || '',
    contact: pf.contact || '',
    links: String(pf.links || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^https:\/\/\S+$/.test(l))
      .slice(0, 12),
    releases,
    stories,
    events,
    people: await listedPeople(),
  });
}

// ── Member portfolios (/portfolios, /portfolios/<username>) ──
// Each member builds their own in Profile > My portfolio and decides when it goes live. Visitors get the index of
// every live portfolio; a signed-in member who opens /portfolios lands on their own (a preview if it isn't live yet).
// /portfolio stays the studio's own, the one grant applications link to.
const PORTFOLIOS_PAGE = new URL('./portfolios.html', import.meta.url);
const PORTFOLIO_THEMES = ['paper', 'night', 'bold'];
// A portfolio is a stack of blocks the member arranges like Lego: their own words, photos, videos and links, plus
// "about" (their bio) and "music" (public releases credited to them) filled in from the rest of Sanktuary
const BLOCK_TYPES = ['text', 'photo', 'video', 'link', 'about', 'music'];
const DEFAULT_BLOCKS = [
  { id: 'about0', type: 'about', size: 'normal', title: '', text: '', url: '' },
  { id: 'music0', type: 'music', size: 'wide', title: '', text: '', url: '' },
];
const blockFile = (name, id) => join(DATA, 'profiles', 'portfolio', name, `${id}.webp`);
/** A member's portfolio settings as saved: only known fields, https links only. */
const cleanPortfolio = (x) => ({
  live: x.live === true,
  headline: String(x.headline || '').slice(0, 140),
  contact: String(x.contact || '').slice(0, 200),
  theme: PORTFOLIO_THEMES.includes(x.theme) ? x.theme : 'paper',
  accent: /^#[0-9a-f]{6}$/i.test(x.accent || '') ? x.accent : '',
  blocks: (Array.isArray(x.blocks) ? x.blocks : DEFAULT_BLOCKS).slice(0, 40).map((b) => ({
    id: /^[a-z0-9]{4,16}$/.test(b?.id || '') ? b.id : randomBytes(5).toString('hex'),
    type: BLOCK_TYPES.includes(b?.type) ? b.type : 'text',
    size: ['normal', 'wide', 'tall'].includes(b?.size) ? b.size : 'normal',
    title: String(b?.title || '').slice(0, 120),
    text: String(b?.text || '').slice(0, 3000),
    url: /^https:\/\/\S+$/.test(b?.url || '') ? String(b.url).slice(0, 400) : '',
  })),
});
/** Who is looking, from our session cookie; null for visitors. */
const viewerName = async (req) => {
  const sub = cookieUserId(req);
  return sub ? usernameOf(sub).catch(() => null) : null;
};
/** Current members whose portfolio is live: what the index card needs. */
async function livePortfolios() {
  const members = await currentMembers();
  const files = (await readdir(join(DATA, 'profiles')).catch(() => [])).filter((f) => f.endsWith('.json'));
  const out = [];
  for (const f of files) {
    const username = f.slice(0, -5);
    if (!members.has(username)) continue;
    const p = await readJson(`profiles/${f}`, {});
    if (p.portfolio?.live !== true) continue;
    out.push({
      username,
      displayName: p.displayName || username,
      role: p.role || '',
      headline: p.portfolio.headline || '',
      accent: p.portfolio.accent || '',
      photo: !!p.photo && existsSync(join(DATA, 'profiles', 'photos', `${username}.webp`)),
      // the first photo block, for a card without a public photo
      cover: cleanPortfolio(p.portfolio).blocks.find((b) => b.type === 'photo' && existsSync(blockFile(username, b.id)))?.id || null,
    });
  }
  return out.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

async function portfoliosPublic(req, res, who, part, id) {
  if (!who) {
    res.setHeader('cache-control', 'no-cache');
    return json(res, { people: await livePortfolios() });
  }
  const name = /^[\w.-]{1,64}$/.test(who) ? who : fail(404, 'Not found');
  const mine = (await viewerName(req)) === name;
  const p = await readJson(`profiles/${name}.json`, {});
  // Never live: the owner gets a preview, anyone else a plain 404
  if (!(await currentMembers()).has(name) || (!mine && p.portfolio?.live !== true)) fail(404, 'Not found');
  const pf = cleanPortfolio(p.portfolio || {});
  if (part === 'img') {
    // /api/public/portfolios/<name>/img/<block>: a photo block's picture
    if (!pf.blocks.some((b) => b.id === id && b.type === 'photo')) fail(404, 'Not found');
    res.setHeader('cache-control', mine ? 'no-cache' : 'public, max-age=300');
    return stream(req, res, new URLSearchParams(), blockFile(name, id));
  }
  if (part) fail(404, 'Not found');
  const shown = p.displayName || name;
  const credited = new RegExp(`(^|[^\\w])${shown.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w])`, 'i');
  const tdb = await publicTracks();
  const releases = await Promise.all(
    Object.values(tdb.releases)
      .filter((r) => publicRelease(r) && credited.test(r.artist || ''))
      .sort((a, b) => (b.date || '9').localeCompare(a.date || '9'))
      .map(releaseView),
  );
  if (!mine) count('view', `portfolio:${name}`);
  res.setHeader('cache-control', 'no-cache');
  return json(res, {
    username: name,
    displayName: shown,
    role: p.role || '',
    bio: p.bio || '',
    photo: !!p.photo && existsSync(join(DATA, 'profiles', 'photos', `${name}.webp`)),
    links: Object.fromEntries(
      Object.keys(PROFILE_LINKS)
        .map((k) => [k, publicLink(k, p[k])])
        .filter(([, v]) => v),
    ),
    ...pf,
    blocks: pf.blocks.map((b) => (b.type === 'photo' ? { ...b, img: existsSync(blockFile(name, b.id)) } : b)),
    releases,
    mine,
  });
}

/** /portfolios: visitors see everyone's; a signed-in member is sent to their own (?all shows the index anyway). */
async function portfoliosPage(req, res, url) {
  if (!/^\/portfolios(\/[\w.-]{1,64})?\/?$/.test(url.pathname)) fail(404, 'Not found');
  if (/^\/portfolios\/?$/.test(url.pathname) && !url.searchParams.has('all')) {
    const me = await viewerName(req);
    if (me) return res.writeHead(302, { location: `/portfolios/${encodeURIComponent(me)}`, 'cache-control': 'no-store' }).end();
  }
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy':
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; frame-src https://www.youtube-nocookie.com",
  });
  return pipeline(createReadStream(PORTFOLIOS_PAGE), res);
}

function htmlPage(file) {
  return (req, res, url) => {
    if (!/^\/(release|portfolio)(\/[\w-]{1,80}){0,2}\/?$/.test(url.pathname)) fail(404, 'Not found');
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
      'content-security-policy':
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'; frame-src https://www.youtube-nocookie.com",
    });
    return pipeline(createReadStream(file), res);
  };
}

/** What the file window and Profile need to show about a project. */
const projectView = (p, me) => ({
  kind: p.kind,
  name: p.name,
  status: p.status,
  lock: p.lock && { user: p.lock.user, at: p.lock.at },
  turn: p.turn,
  queue: p.queue,
  following: p.followers.includes(me),
  followers: p.followers.length,
});

/** Is path p the folder root or somewhere under it? (A drive root like G:\ already ends in a separator.) */
const inside = (root, p) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const safeName = (name) => (/^[^/\\:\x00-\x1f]+$/.test(name || '') && name !== '..' && name !== '.' ? name : fail(400, 'Bad name'));

async function listDir(dir, includeHidden = false) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return includeHidden ? [] : fail(404, 'Not found');
  // stat every entry at once: ~8x faster than one at a time on a spinning USB drive
  const stats = await Promise.all(
    entries.map((e) => (!includeHidden && HIDDEN.test(e.name) ? null : stat(join(dir, e.name)).catch(() => null))),
  );
  return entries.flatMap((e, i) =>
    stats[i] ? [{ name: e.name, isDir: stats[i].isDirectory(), size: stats[i].size, modified: stats[i].mtime.toISOString() }] : [],
  );
}

/**
 * ?find: everything below dir whose name holds every word of `words` (files only, ending in one of `exts`, when
 * exts are given), newest first. Feeds the Team Files search box and its Recent / Photos / Audio / Video views.
 * Each hit carries `dir`, its folder relative to dir. Looks at 50,000 items at most and returns the newest 300.
 */
async function findIn(dir, words, exts, prefix = []) {
  const hits = [];
  const queue = [[]];
  let seen = 0;
  while (queue.length && seen < 50_000) {
    const at = queue.shift();
    for (const e of await readdir(join(dir, ...at), { withFileTypes: true }).catch(() => [])) {
      if (HIDDEN.test(e.name)) continue;
      seen++;
      const isDir = e.isDirectory();
      if (isDir) queue.push([...at, e.name]);
      const name = e.name.toLowerCase();
      if ((exts.length || !words.length) && (isDir || (exts.length && !exts.includes(extname(name).slice(1))))) continue;
      if (words.every((w) => name.includes(w))) hits.push({ at, name: e.name, isDir });
    }
  }
  const entries = [];
  for (let i = 0; i < hits.length; i += 64) {
    const batch = hits.slice(i, i + 64);
    const stats = await Promise.all(batch.map((h) => stat(join(dir, ...h.at, h.name)).catch(() => null)));
    batch.forEach((h, j) => {
      if (stats[j])
        entries.push({
          name: h.name,
          dir: [...prefix, ...h.at],
          isDir: h.isDir,
          size: stats[j].size,
          modified: stats[j].mtime.toISOString(),
        });
    });
  }
  entries.sort((a, b) => b.modified.localeCompare(a.modified));
  return { entries: entries.slice(0, 300), more: entries.length > 300 || queue.length > 0 };
}
const findArgs = (q) => [
  String(q.get('find')).toLowerCase().split(/\s+/).filter(Boolean),
  String(q.get('ext') || '')
    .toLowerCase()
    .split(',')
    .filter(Boolean),
];

/** Moves the current file into .sk-versions/<path>/<timestamp><ext> so a replace never loses work. */
async function keepVersion(root, file) {
  if (!existsSync(file)) return;
  const dir = join(root, '.sk-versions', relative(root, file));
  await mkdir(dir, { recursive: true });
  await rename(file, join(dir, stamp() + extname(file)));
}

// Unused name in dir: "mix.wav" -> "mix (2).wav" so uploads never overwrite someone's work by accident.
function freeName(dir, name) {
  const ext = extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${base} (${n})${ext}`;
    if (!existsSync(join(dir, candidate))) return candidate;
  }
}

// Uploads arrive in chunks (Cloudflare caps a request at 100 MB), several at once for speed. Each chunk is written
// at its own offset in a hidden part file next to the destination; when every chunk has landed the part file is
// renamed into place. ?replace=1 (edit rights) swaps the new file in and keeps the old one as a version.
// Landed chunks are also listed in a .got file beside the part, so an upload carries on across a server restart
// (auto-deploy swaps the server in every few minutes) instead of never finishing.
// ponytail: abandoned .sk-upload-* parts are never cleaned up; sweep old ones if they start piling up.
const MAX_CHUNK = 95 * 1024 ** 2;
const uploads = new Map(); // upload id -> { got: Set<chunk>, done: boolean }
// Finished uploads by id -> the name saved: a last chunk sent again (its reply got lost) gets the same answer
// instead of starting a fresh part file that never completes.
const finishedUploads = new Map();
const BIG_BUFFER = { highWaterMark: 1024 * 1024 }; // 1 MB disk reads/writes instead of 64 KB

async function upload(req, res, q, { status, space, root, target, need, log, user, transfer, staged, finish }) {
  // Replacing needs edit rights, except your own upload: a new take keeps its path, so links already sent still work
  const mine = q.get('replace') && existsSync(target) && (await ownsAll(space, target, user.username));
  need(q.get('replace') && !mine ? 'edit' : 'upload');
  const id = (finish ? 'song-' : '') + (q.get('upload') || '');
  const chunk = Number(q.get('chunk') || 0);
  const chunks = Number(q.get('chunks') || 1);
  const size = Number(q.get('size') || 0);
  const chunkSize = Number(q.get('chunkSize') || size);
  const ok = /^[\w-]{8,64}$/.test(id) && Number.isInteger(chunk) && chunk >= 0 && chunk < chunks && chunkSize > 0 && chunkSize <= MAX_CHUNK;
  if (!ok || !Number.isSafeInteger(size) || size < 0 || Math.max(1, Math.ceil(size / chunkSize)) !== chunks) fail(400, 'Bad upload');
  // The quota and the FAT32 limit are checked against `size`, so a chunk may only fill its own share of it
  const room = Math.max(0, Math.min(chunkSize, size - chunk * chunkSize));
  if (Number(req.headers['content-length'] || 0) > room) fail(413, 'More data than the upload said it had');

  if (finishedUploads.has(id)) {
    for await (const _ of req); // drain the resent chunk
    return json(res, { ok: true, name: finishedUploads.get(id) });
  }
  const dir = dirname(target);
  const part = join(dir, `.sk-upload-${id}`);
  const gotFile = part + '.got';
  if (!uploads.has(id)) {
    // First chunk to arrive (any order) registers the upload straight away (no await before this, so chunks
    // arriving together can't each start their own), then checks space and creates the part file.
    const ready = (async () => {
      const fs = status.drives.find((d) => d.id === space.drive)?.fs;
      if (/^FAT/i.test(fs || '') && size > FAT32_MAX) fail(413, `This drive is ${fs}, which can't hold files over 4 GB`);
      if (space.id === 'me' && space.quotaGB && (await folderSize(root)) + size > space.quotaGB * 1024 ** 3)
        fail(413, `Your space is full (${space.quotaGB} GB limit)`);
      const made = await mkdir(dir, { recursive: true }); // folder uploads create their subfolders
      await writeFile(part, '', { flag: 'a' });
      if (made) await setOwner(space, made.replace(/^\\\\\?\\/, ''), user); // Windows returns it as \\?\C:\...
      const before = await readFile(gotFile, 'utf8').catch(() => ''); // chunks that landed before a restart
      for (const c of before.split('\n')) if (c) entry.got.add(Number(c));
    })();
    const entry = { got: new Set(), done: false, ready, writes: Promise.resolve() };
    uploads.set(id, entry);
    ready.catch(() => uploads.delete(id)); // refused: a retry starts fresh
  }
  const up = uploads.get(id);
  await up.ready; // every chunk waits until the part file exists
  let got = 0;
  const capped = async function* (src) {
    for await (const c of src)
      if ((got += c.length) > room) fail(413, 'More data than the upload said it had');
      else yield c;
  };
  await pipeline(req, capped, createWriteStream(part, { flags: 'r+', start: chunk * chunkSize, ...BIG_BUFFER }));
  up.got.add(chunk);
  if (up.got.size < chunks || up.done) {
    // One write at a time, so the last chunk can wait for them: a write still going when the .got file is removed
    // would make it again and leave it behind (Windows' slower disk and antivirus make that race likely)
    await (up.writes = up.writes.catch(() => {}).then(() => appendFile(gotFile, chunk + '\n')));
    return json(res, { ok: true });
  }
  up.done = true;
  uploads.delete(id);
  await up.writes.catch(() => {});
  await rm(gotFile, { force: true });

  let name = target.split(sep).pop();
  if (staged) {
    await rename(part, target); // check-in files land exactly where they belong in the staging folder
    if (finish) return finish();
    finishedUploads.set(id, name);
    forgetSizes();
    transfer('uploaded (check-in)', size, relative(root, target));
    return json(res, { ok: true, name });
  }
  if (q.get('replace')) await keepVersion(root, target);
  else name = freeName(dir, name);
  await rename(part, join(dir, name));
  finishedUploads.set(id, name);
  if (finishedUploads.size > 500) finishedUploads.delete(finishedUploads.keys().next().value);
  forgetSizes();
  warmAudioPreview(join(dir, name));
  if (!q.get('replace')) await setOwner(space, join(dir, name), user);
  autoScan(space, join(dir, name), user.username).catch(console.error); // landed in a release folder? update Tracks
  log(q.get('replace') ? 'replaced' : 'uploaded', { path: relative(root, join(dir, name)).split(sep).join('/') });
  transfer(q.get('replace') ? 'replaced' : 'uploaded', size, relative(root, join(dir, name)));
  return json(res, { ok: true, name });
}

// ── Light audio previews: a 256 kbps MP3 of each WAV/AIFF/FLAC (~1/5 the size), made once and cached ──
// Video the browser can't decode (HEVC / ProRes .mov) gets a 720p H.264 MP4 the same way, for the Video Editor.
// The input format is forced from the extension and only local files are allowed, so a crafted file can't
// make ffmpeg probe it as something else (e.g. a playlist that reads other files). At most 2 run at once.
const AUDIO_PREVIEW = { '.wav': 'wav', '.aif': 'aiff', '.aiff': 'aiff', '.flac': 'flac' };
const VIDEO_PREVIEW = { '.mov': 'mov', '.mp4': 'mov', '.m4v': 'mov', '.webm': 'matroska' };
const previewJobs = new Map(); // cache file -> Promise
let transcoding = 0;
const transcodeQueue = [];

async function previewFile(file) {
  const ext = extname(file).toLowerCase();
  const video = !!VIDEO_PREVIEW[ext];
  const format = AUDIO_PREVIEW[ext] || VIDEO_PREVIEW[ext] || fail(415, 'No preview for this type');
  const s = (await stat(file).catch(() => null)) || fail(404, 'Not found');
  const kind = video ? 'mp4' : 'mp3';
  const out = join(await cacheDir(), createHash('sha1').update(`${file}|${s.size}|${s.mtimeMs}|${kind}`).digest('hex') + '.' + kind);
  if (existsSync(out)) return out;
  if (!previewJobs.has(out))
    previewJobs.set(
      out,
      transcode(file, format, out, null, video).finally(() => previewJobs.delete(out)),
    );
  await previewJobs.get(out);
  return out;
}

async function transcode(file, format, out, clip = null, video = false) {
  if (transcoding >= 2) await new Promise((r) => transcodeQueue.push(r));
  transcoding++;
  try {
    await mkdir(dirname(out), { recursive: true });
    const tmp = out + '.part';
    const seek = clip ? ['-ss', String(clip.at)] : [];
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-protocol_whitelist', 'file', ...seek, '-f', format, '-i', file];
    // A public preview: 30 s, faded in and out, lighter bitrate
    const cut = clip ? ['-t', '30', '-af', 'afade=t=in:d=0.5,afade=t=out:st=28.5:d=1.5'] : [];
    const code = await new Promise((resolve) => {
      const enc = video
        ? [
            '-vf',
            "scale=-2:'min(720,ih)'",
            ...'-c:v libx264 -preset veryfast -crf 26 -pix_fmt yuv420p -c:a aac -b:a 160k -movflags +faststart -f mp4'.split(' '),
          ]
        : ['-vn', ...cut, '-c:a', 'libmp3lame', '-b:a', clip ? '160k' : '256k', '-f', 'mp3'];
      const ff = spawn(ffmpegPath, [...args, ...enc, '-y', tmp], {
        windowsHide: true,
      });
      const timer = setTimeout(() => ff.kill(), 10 * 60_000);
      ff.stderr.resume();
      ff.on('error', () => resolve(-1));
      ff.on('close', (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    if (code !== 0) {
      await rm(tmp, { force: true });
      fail(415, "Couldn't make a preview of this file — use Download");
    }
    await rename(tmp, out);
    pruneCache(dirname(out));
  } finally {
    transcoding--;
    transcodeQueue.shift()?.();
  }
}

/** 30 seconds of a bounce from `at` (for public release pages), made once and cached. */
const CLIP_FORMATS = { ...AUDIO_PREVIEW, '.mp3': 'mp3', '.m4a': 'mov', '.ogg': 'ogg' };

/**
 * What an engineer checks first, measured on the original file (not the MP3 preview) and cached: format, sample
 * rate, bit depth, channels, duration, and EBU R128 loudness (integrated LUFS, loudness range, true peak).
 * Same safety as transcode: format forced from the extension, local files only, in the same 2-at-a-time queue.
 */
async function audioInfo(file) {
  const format = CLIP_FORMATS[extname(file).toLowerCase()] || fail(415, 'No audio info for this type');
  const s = (await stat(file).catch(() => null)) || fail(404, 'Not found');
  const out = join(await cacheDir(), createHash('sha1').update(`${file}|${s.size}|${s.mtimeMs}|info3`).digest('hex') + '.json');
  const cached = await readFile(out, 'utf8').then(JSON.parse, () => null);
  if (cached) return cached;
  if (!previewJobs.has(out))
    previewJobs.set(
      out,
      measureAudio(file, format, out).finally(() => previewJobs.delete(out)),
    );
  return previewJobs.get(out);
}

/**
 * Spots worth a listen, second by second: clipping (true peak at 0 dBTP or more), hot (above -1 dBTP, may distort
 * once streaming services encode it) and phase (left and right cancel when played in mono). Neighbouring seconds of
 * the same kind become one range; the loudest / worst value is kept for the explanation.
 */
function mixHints(peak, phase) {
  const flags = [];
  for (const [sec, v] of peak) if (v > -1) flags.push({ from: sec, kind: v >= -0.05 ? 'clip' : 'hot', value: v });
  for (const [sec, [sum, n]] of phase) if (n && sum / n < 0) flags.push({ from: sec, kind: 'phase', value: sum / n });
  flags.sort((a, b) => a.kind.localeCompare(b.kind) || a.from - b.from);
  const out = [];
  for (const f of flags) {
    const last = out[out.length - 1];
    if (last && last.kind === f.kind && f.from <= last.to + 1) {
      last.to = f.from + 1;
      last.value = f.kind === 'phase' ? Math.min(last.value, f.value) : Math.max(last.value, f.value);
    } else out.push({ kind: f.kind, from: f.from, to: f.from + 1, value: Math.round(f.value * 100) / 100 });
  }
  for (const h of out) h.value = Math.round(h.value * 100) / 100;
  return out.sort((a, b) => a.from - b.from).slice(0, 40);
}

async function measureAudio(file, format, out) {
  if (transcoding >= 2) await new Promise((r) => transcodeQueue.push(r));
  transcoding++;
  try {
    // One pass: loudness on the original channels, and a stereo copy through the phase meter. The per-moment lines
    // (true peak every 100 ms, phase every few ms) are read as they stream, so only the head (stream info) and tail
    // (summary) of the log are kept.
    const args = ['-nostdin', '-hide_banner', '-protocol_whitelist', 'file', '-f', format, '-i', file, '-vn'];
    const graph =
      '[0:a]asplit[a][b];[a]ebur128=peak=true:framelog=info[x];' +
      '[b]aformat=channel_layouts=stereo,aphasemeter=video=0,ametadata=mode=print:key=lavfi.aphasemeter.phase[y]';
    let head = '';
    let tail = '';
    let rest = '';
    let pts = 0;
    const peak = new Map(); // second -> loudest true peak in it (dBTP)
    const phase = new Map(); // second -> [sum, count] of the phase meter (1 = mono-safe, -1 = cancels in mono)
    const line = (l) => {
      const f = l.match(/\] t: ([\d.]+) .*FTPK:((?:\s+(?:-?[\d.]+|-inf))+) dBFS/);
      if (f) {
        const v = Math.max(
          ...f[2]
            .trim()
            .split(/\s+/)
            .map((x) => (x === '-inf' ? -Infinity : Number(x))),
        );
        const sec = Math.floor(Number(f[1]) - 0.05); // each line covers the 100 ms before t
        peak.set(sec, Math.max(peak.get(sec) ?? -Infinity, v));
        return;
      }
      const t = l.match(/pts_time:([\d.]+)/);
      if (t) return void (pts = Number(t[1]));
      const ph = l.match(/aphasemeter\.phase=(-?[\d.]+)/);
      if (ph) {
        const a = phase.get(Math.floor(pts)) || [0, 0];
        phase.set(Math.floor(pts), [a[0] + Number(ph[1]), a[1] + 1]);
      }
    };
    const code = await new Promise((resolve) => {
      const ff = spawn(ffmpegPath, [...args, '-filter_complex', graph, '-map', '[x]', '-map', '[y]', '-f', 'null', '-'], {
        windowsHide: true,
      });
      const timer = setTimeout(() => ff.kill(), 10 * 60_000);
      ff.stderr.on('data', (d) => {
        const text = String(d);
        if (head.length < 20_000) head += text;
        tail = (tail + text).slice(-20_000);
        const lines = (rest + text).split(/\r?\n/);
        rest = lines.pop();
        lines.forEach(line);
      });
      ff.on('error', () => resolve(-1));
      ff.on('close', (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    if (code !== 0) fail(415, "Couldn't measure this audio");
    const log = head + tail;
    const num = (re) => {
      const m = log.match(re);
      return m ? Number(m[1]) : null;
    };
    const stream = log.match(/Audio: (\w+)[^,\n]*, (\d+) Hz, ([^,\n]+), (\w+)(?: \((\d+) bit\))?/);
    const dur = log.match(/Duration: (\d+):(\d+):([\d.]+)/);
    const codec = stream?.[1] || '';
    const summary = log.slice(log.lastIndexOf('Summary:'));
    const fromSummary = (re) => {
      const v = summary.match(re)?.[1];
      return v === undefined || v === '-inf' ? null : Number(v);
    };
    const info = {
      codec,
      lossless: /^(pcm_|flac|alac)/.test(codec),
      rate: stream ? Number(stream[2]) : null,
      // "stereo", "mono", "5.1"...; untagged WAVs just say "2 channels"
      channels: (stream?.[3]?.trim() || '').replace(/^1 channels?$/, 'mono').replace(/^2 channels$/, 'stereo') || null,
      bits: stream?.[5] ? Number(stream[5]) : Number(codec.match(/^pcm_[su](\d+)/)?.[1]) || (/^pcm_f32/.test(codec) ? 32 : null),
      float: /^pcm_f/.test(codec),
      bitrate: /^(pcm_|flac|alac)/.test(codec) ? null : num(/bitrate: (\d+) kb\/s/),
      duration: dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : null,
      // From the end-of-file summary; silence reads as "-inf" (null here)
      lufs: fromSummary(/I:\s+(-?[\d.]+|-inf) LUFS/),
      lra: fromSummary(/LRA:\s+(-?[\d.]+|-inf) LU/),
      truePeak: fromSummary(/True peak:\s+Peak:\s+(-?[\d.]+|-inf) dBFS/),
      hints: mixHints(peak, phase),
    };
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, JSON.stringify(info));
    return info;
  } finally {
    transcoding--;
    transcodeQueue.shift()?.();
  }
}

async function audioClipFile(file, at) {
  const format = CLIP_FORMATS[extname(file).toLowerCase()] || fail(415, 'No preview for this type');
  const s = (await stat(file).catch(() => null)) || fail(404, 'Not found');
  const out = join(await cacheDir(), createHash('sha1').update(`${file}|${s.size}|${s.mtimeMs}|clip${at}`).digest('hex') + '.mp3');
  if (existsSync(out)) return out;
  if (!previewJobs.has(out))
    previewJobs.set(
      out,
      transcode(file, format, out, { at }).finally(() => previewJobs.delete(out)),
    );
  await previewJobs.get(out);
  return out;
}

/** Makes the audio preview in the background right after an upload, so it's ready before anyone presses play. */
const warmAudioPreview = (file) => AUDIO_PREVIEW[extname(file).toLowerCase()] && previewFile(file).catch(() => {});

/**
 * Where previews and thumbnails are cached: a hidden .sanktuary-cache folder on the drive picked in
 * Admin Panel > Drives (cacheDrive), or the SSD while that drive is unplugged or none is picked.
 */
async function cacheDir() {
  const cfg = await loadConfig();
  const letter = cfg.cacheDrive && (await loadStatus()).drives.find((d) => d.id === cfg.cacheDrive)?.letter;
  return letter && existsSync(letter + sep) ? join(letter + sep, '.sanktuary-cache') : LOCAL_CACHE;
}

// Keeps a cache folder under 20 GB by removing the least recently used previews.
const lastPrune = new Map(); // dir -> time
async function pruneCache(dir, limit = 20 * 1024 ** 3) {
  if (Date.now() - (lastPrune.get(dir) || 0) < 10 * 60_000) return;
  lastPrune.set(dir, Date.now());
  const names = await readdir(dir).catch(() => []);
  const files = (
    await Promise.all(
      names.map((n) =>
        stat(join(dir, n)).then(
          (st) => ({ p: join(dir, n), st }),
          () => null,
        ),
      ),
    )
  ).filter(Boolean);
  let total = files.reduce((a, f) => a + f.st.size, 0);
  if (total <= limit) return;
  for (const f of files.sort((a, b) => Math.max(a.st.atimeMs, a.st.mtimeMs) - Math.max(b.st.atimeMs, b.st.mtimeMs))) {
    if (total <= limit * 0.75) break;
    await rm(f.p, { force: true });
    total -= f.st.size;
  }
}

async function stream(req, res, q, file, transfer) {
  const s = await stat(file).catch(() => null);
  if (!s || s.isDirectory()) fail(404, 'Not found');
  // Log each download/open once: players re-request ranges further into the file while seeking
  if (transfer && !/^bytes=[1-9]/.test(req.headers.range || '')) transfer(q.has('download') ? 'downloaded' : 'opened', s.size);
  const type = MIME[extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'last-modified': s.mtime.toUTCString() };
  if (q.has('download') || !SAFE_INLINE.test(type)) {
    headers['content-disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(q.get('name') || file.split(sep).pop())}`;
  }
  if (!SAFE_INLINE.test(type)) headers['content-security-policy'] = "sandbox; default-src 'none'";
  // Opening the same photo or video again asks "changed?" and gets a bodiless 304 instead of the whole file
  if (!res.hasHeader('cache-control')) headers['cache-control'] = 'private, no-cache';
  if (!req.headers.range && Date.parse(req.headers['if-modified-since']) >= Math.floor(s.mtimeMs / 1000) * 1000) {
    res.writeHead(304, headers);
    return res.end();
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && s.size > 0) {
    const start = range[1] ? Number(range[1]) : Math.max(0, s.size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), s.size - 1) : s.size - 1;
    if (start > end) fail(416, 'Bad range');
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${s.size}`, 'content-length': end - start + 1 });
    return pipeline(createReadStream(file, { start, end, ...BIG_BUFFER }), res);
  }
  res.writeHead(200, { ...headers, 'content-length': s.size });
  return pipeline(createReadStream(file, BIG_BUFFER), res);
}

/** Opens an image for sharp. Photoshop files are flattened from the composite image they store. */
/**
 * Camera RAW: the JPEG the camera rendered and tucked inside the file (full size on most cameras). TIFF-based
 * raws (CR2, NEF, ARW, DNG, ORF, RW2, PEF...) list theirs in their IFDs; RAF points at it from its header; CR3
 * keeps one in a PRVW box. The biggest one sharp can read wins, turned the way the camera held it.
 */
async function rawPreview(file, size) {
  if (size > RAW_MAX) fail(413, 'This RAW file is too large to preview');
  const b = await readFile(file); // ponytail: reads the whole file; seek to the IFDs if 100 MB raws get common
  const found = []; // [offset, length]
  let orientation = 1;
  const le = b[0] === 0x49; // "II" little-endian, "MM" big-endian
  const u16 = (o) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (o) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  try {
    if ((le && b[1] === 0x49) || (b[0] === 0x4d && b[1] === 0x4d)) {
      const seen = new Set();
      const walk = (ifd, depth) => {
        for (; ifd > 0 && ifd + 2 <= b.length && !seen.has(ifd) && depth < 8;) {
          seen.add(ifd);
          const n = u16(ifd);
          if (ifd + 2 + n * 12 + 4 > b.length) return;
          const tags = {};
          for (let i = 0; i < n; i++) {
            const e = ifd + 2 + i * 12;
            const type = u16(e + 2);
            const count = u32(e + 4);
            const val = type === 3 && count === 1 ? u16(e + 8) : u32(e + 8);
            tags[u16(e)] = { val, count, at: e + 8 };
          }
          if (depth === 0 && tags[0x0112]) orientation = tags[0x0112].val;
          if (tags[0x0201] && tags[0x0202]) found.push([tags[0x0201].val, tags[0x0202].val]); // JPEGInterchangeFormat
          if ([6, 7].includes(tags[0x0103]?.val) && tags[0x0111]?.count === 1 && tags[0x0117])
            found.push([tags[0x0111].val, tags[0x0117].val]); // one JPEG strip
          const sub = tags[0x014a]; // SubIFDs: one offset inline, or a list of them
          if (sub) for (let i = 0; i < Math.min(sub.count, 8); i++) walk(sub.count === 1 ? sub.val : u32(sub.val + i * 4), depth + 1);
          ifd = u32(ifd + 2 + n * 12);
        }
      };
      walk(u32(4), 0);
    } else if (b.toString('latin1', 0, 8) === 'FUJIFILM') {
      found.push([b.readUInt32BE(84), b.readUInt32BE(88)]);
    } else {
      const prvw = b.indexOf('PRVW'); // CR3
      if (prvw > 4) {
        const soi = b.indexOf(Buffer.from([0xff, 0xd8, 0xff]), prvw);
        if (soi > 0) found.push([soi, prvw - 4 + b.readUInt32BE(prvw - 4) - soi]);
      }
    }
  } catch {} // a damaged file: use whatever was found before the damage
  const jpegs = found
    .filter(([o, l]) => o > 0 && l > 0 && o + l <= b.length && b[o] === 0xff && b[o + 1] === 0xd8)
    .sort((x, y) => y[1] - x[1]);
  for (const [o, l] of jpegs) {
    const jpeg = b.subarray(o, o + l);
    if (
      !(
        await sharp(jpeg)
          .metadata()
          .catch(() => null)
      )?.width
    )
      continue; // e.g. DNG lossless-JPEG raw data
    const deg = { 3: 180, 6: 90, 8: 270 }[orientation];
    if (!deg) return sharp(jpeg);
    const { data, info } = await sharp(jpeg).rotate(deg).raw().toBuffer({ resolveWithObject: true });
    return sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } });
  }
  fail(415, 'No preview inside this RAW file — use Edit photo or Download');
}

async function imageInput(file, size) {
  const ext = extname(file).toLowerCase();
  if (RAW_PHOTO.has(ext)) return rawPreview(file, size);
  if (ext === '.ai') return aiPreview(file);
  if (ext !== '.psd') return sharp(file, { animated: false });
  if (size > PSD_MAX) fail(413, 'This Photoshop file is too large to preview');
  const psd = readPsd(await readFile(file), { skipLayerImageData: true, useRawThumbnail: true, useImageData: true });
  if (!psd.imageData) {
    // Saved without "Maximize compatibility": no full-size composite, only Photoshop's small thumbnail
    const small = psd.imageResources?.thumbnailRaw?.data;
    return small ? sharp(Buffer.from(small)) : fail(415, 'This PSD has no preview image (save it with "Maximize compatibility" on)');
  }
  const { width, height, data } = psd.imageData;
  return sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width, height, channels: 4 } });
}

// Illustrator files saved "PDF Compatible" (the default) are PDFs: render the first artboard at 2400 px.
// sharp's prebuilt libvips can't read PDF, so pdf.js draws it. Anything it can't draw falls back to the small
// preview Illustrator embeds in the file's XMP metadata.
async function aiPreview(file) {
  const buf = await readFile(file);
  let task;
  try {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    task = getDocument({
      data: new Uint8Array(buf),
      isEvalSupported: false,
      // pdf.js wants a trailing "/", and fileURLToPath ends a Windows path in a backslash: forward slashes work on both
      standardFontDataUrl: fileURLToPath(new URL('standard_fonts/', import.meta.resolve('pdfjs-dist/package.json'))).replaceAll('\\', '/'),
    });
    const doc = await task.promise;
    const page = await doc.getPage(1);
    const v = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: 2400 / Math.max(v.width, v.height) });
    const { canvas } = doc.canvasFactory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
    await page.render({ canvas, viewport }).promise;
    return sharp(canvas.toBuffer('image/png'));
  } catch (err) {
    console.error(`Illustrator preview: ${basename(file)}: ${err.message}`);
    const at = buf.indexOf('<xmpGImg:image>');
    if (at < 0) fail(415, 'This Illustrator file has no preview (save with Create PDF Compatible File enabled)');
    const b64 = buf.toString('latin1', at + 15, buf.indexOf('</xmpGImg:image>', at)).replace(/&#xA;|\s/g, '');
    return sharp(Buffer.from(b64, 'base64'));
  } finally {
    task?.destroy();
  }
}

/**
 * Cached WebP rendering of an image: 256 px thumbnails, or larger previews for formats browsers can't show (PSD, TIFF).
 * Public pages pass a public cache header so Cloudflare serves repeat visitors instead of this PC's upload.
 */
const thumbJobs = new Map(); // cache file -> Promise, so a burst of visitors renders a new picture once
async function thumb(res, file, max = 256, cache = 'private, max-age=86400') {
  if (!THUMBABLE.has(extname(file).toLowerCase())) fail(415, 'No thumbnail');
  const s = (await stat(file).catch(() => null)) || fail(404, 'Not found');
  const dir = await cacheDir();
  const cached = join(dir, createHash('sha1').update(`${file}|${s.size}|${s.mtimeMs}|${max}`).digest('hex') + '.webp');
  if (!existsSync(cached)) {
    if (!thumbJobs.has(cached)) {
      const job = (async () => {
        await mkdir(dir, { recursive: true });
        const img = await imageInput(file, s.size);
        const webp = await img
          .rotate()
          .resize(max, max, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: max > 256 ? 85 : 70 })
          .toBuffer()
          .catch(() => fail(415, "Couldn't read this image — use Download")); // damaged or unsupported file
        await writeFile(cached, webp);
        pruneCache(dir);
      })();
      thumbJobs.set(cached, job);
      job.finally(() => thumbJobs.delete(cached)).catch(() => {});
    }
    await thumbJobs.get(cached);
  }
  res.writeHead(200, { 'content-type': 'image/webp', 'cache-control': cache });
  return pipeline(createReadStream(cached), res);
}

// ── /api/me: who am I + my spaces ──────────────────────────────────────
async function me(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const visible = spacesFor(user, cfg, await loadStatus());
  // Favourite folders: kept per person on the server (so they follow you between devices), never shown to others;
  // one in a space you've lost access to just isn't listed
  const prefsFile = `prefs/${user.username}.json`;
  if (req.method === 'PUT') {
    const input = await jsonBody(req);
    const favorites = (Array.isArray(input.favorites) ? input.favorites : []).slice(0, 40).map((f) => {
      const space = String(f?.space || '');
      const path = String(f?.path ?? '');
      if (!/^[\w.-]{1,64}$/.test(space) || path.length > 500 || /[\x00-\x1f:]/.test(path) || path.split('/').includes('..'))
        fail(400, 'Bad favourite');
      return { space, path, name: String(f?.name || '').slice(0, 100), spaceName: String(f?.spaceName || '').slice(0, 100) };
    });
    await mkdir(join(DATA, 'prefs'), { recursive: true });
    await saveJson(prefsFile, { ...(await readJson(prefsFile, {})), favorites });
    return json(res, { favorites: favorites.filter((f) => visible.some((s) => s.id === f.space)) });
  }
  const spaces = await Promise.all(visible.map(spaceInfo));
  for (const s of spaces)
    s.driveName = cfg.drives[(cfg.spaces.find((x) => x.id === s.id) || cfg.members[user.username])?.drive]?.name || null;
  const favorites = ((await readJson(prefsFile, {})).favorites || []).filter((f) => visible.some((s) => s.id === f.space));
  res.setHeader('set-cookie', sessionCookie(req, user));
  return json(res, { username: user.username, admin: user.admin, spaces, favorites });
}

// ── /api/notes: each person's Notepad files, kept on the server so they follow them to every device ──
// data/notes/<username>.json is { "<path>": { content, updatedAt } }; nobody else can read it, admins included.
const NOTE_MAX = 200e3;
const notesSaved = new Map(); // username -> the last save, so two quick saves never write over each other
async function notesApi(req, res, url) {
  const user = await currentUser(req, url, await loadConfig());
  const file = `notes/${user.username}.json`;
  if (req.method === 'GET') return json(res, { notes: await readJson(file, {}) });
  const input = req.method === 'PUT' ? await jsonBody(req) : {};
  const path = String(input.path ?? url.searchParams.get('path') ?? '');
  if (!/^C:\/[^\x00-\x1f]{1,300}$/i.test(path) || path.split('/').includes('..')) fail(400, 'Bad note path');
  const change = async () => {
    const notes = await readJson(file, {});
    if (req.method === 'DELETE') delete notes[path];
    else if (req.method === 'PUT') {
      const content = String(input.content ?? '');
      if (content.length > NOTE_MAX) fail(413, 'That note is too long');
      if (!own(notes, path) && Object.keys(notes).length >= 500) fail(400, 'You have 500 notes already; delete some first');
      notes[path] = { content, updatedAt: Date.now() };
    } else fail(405, 'Unknown notes action');
    await mkdir(join(DATA, 'notes'), { recursive: true });
    await saveJson(file, notes);
  };
  const done = (notesSaved.get(user.username) || Promise.resolve()).catch(() => {}).then(change);
  notesSaved.set(user.username, done);
  await done;
  return json(res, { ok: true });
}

// ── /api/state: each person's desktop and app settings (theme, window places, icon layout, tabs, views...),
// so they follow them to every device. data/state/<username>.json is { "<localStorage key>": "<value>" } ──
const STATE_MAX = 400e3;
const stateSaved = new Map(); // username -> the last save, so two quick saves never write over each other
async function stateApi(req, res, url) {
  const user = await currentUser(req, url, await loadConfig());
  const file = `state/${user.username}.json`;
  if (req.method === 'GET') return json(res, { state: await readJson(file, {}) });
  if (req.method !== 'PUT') fail(405, 'Unknown state action');
  const { set = {}, del = [] } = await jsonBody(req);
  const ok = (k) => /^sk[_:][^\x00-\x1f]{1,300}$/.test(k);
  if (typeof set !== 'object' || !Array.isArray(del) || ![...Object.keys(set), ...del].every(ok)) fail(400, 'Bad setting');
  const change = async () => {
    const all = await readJson(file, {});
    for (const k of del) delete all[k];
    for (const [k, v] of Object.entries(set)) all[k] = String(v);
    if (JSON.stringify(all).length > STATE_MAX) fail(413, 'Too many settings to save');
    await mkdir(join(DATA, 'state'), { recursive: true });
    await saveJson(file, all);
  };
  const done = (stateSaved.get(user.username) || Promise.resolve()).catch(() => {}).then(change);
  stateSaved.set(user.username, done);
  await done;
  return json(res, { ok: true });
}

// ── /api/foundry: each member's saved Foundry sessions (song, tempo, key, checklist, lyrics), so they follow them
// to every device and past ones can be opened again — data/foundry/<username>.json is { "<id>": session } ──
const foundrySaved = new Map(); // username -> the last save, so two quick saves never write over each other
async function foundryApi(req, res, url) {
  const user = await currentUser(req, url, await loadConfig());
  const file = `foundry/${user.username}.json`;
  if (req.method === 'GET') {
    // Yours, plus everyone else's sessions for songs you can see (a session tied to a song is shared with the song's people)
    const db = await loadTracks();
    const shared = [];
    for (const f of await readdir(join(DATA, 'foundry')).catch(() => [])) {
      const by = f.slice(0, -5);
      if (!f.endsWith('.json') || by === user.username) continue;
      for (const [sid, s] of Object.entries(await readJson(`foundry/${f}`, {}))) {
        const t = s.track && own(db.tracks, String(s.track));
        if (t && !t.deleted && own(db.releases, t.release) && canSeeRelease(user, db.releases[t.release]))
          shared.push({ ...s, id: sid, by });
      }
    }
    return json(res, { sessions: await readJson(file, {}), shared });
  }
  const input = req.method === 'PUT' ? await jsonBody(req) : {};
  const id = String(input.id ?? url.searchParams.get('id') ?? '');
  if (!/^[\w-]{6,40}$/.test(id)) fail(400, 'Bad session id');
  const change = async () => {
    const all = await readJson(file, {});
    if (req.method === 'DELETE') delete all[id];
    else if (req.method === 'PUT') {
      const s = input.session && typeof input.session === 'object' ? input.session : fail(400, 'Nothing to save');
      if (JSON.stringify(s).length > 60_000) fail(413, 'That session is too long to save');
      if (!own(all, id) && Object.keys(all).length >= 300) fail(400, 'You have 300 saved sessions already; delete some first');
      all[id] = { ...s, updated: new Date().toISOString() };
    } else fail(405, 'Unknown session action');
    await mkdir(join(DATA, 'foundry'), { recursive: true });
    await saveJson(file, all);
  };
  const done = (foundrySaved.get(user.username) || Promise.resolve()).catch(() => {}).then(change);
  foundrySaved.set(user.username, done);
  await done;
  return json(res, { ok: true });
}

// ── /api/boards: infinite canvas boards, edited live by the whole team ──
// Each board lives in data/boards/<id>/ (board.json + assets/) on the PC's SSD, so boards work even with
// every USB drive unplugged. Edits are per-item last-writer-wins: a client sends the whole item it changed,
// the server stores it and forwards it to everyone else on the board over server-sent events.
// ponytail: no undo history or conflict merging inside one item; add a CRDT (Yjs) if people fight over the same note.
const ITEM_TYPES = new Set(['note', 'text', 'image', 'file', 'link', 'edge']); // edge: arrow from one item to another
const CURSOR_COLORS = ['#e6194b', '#3cb44b', '#4363d8', '#f58231', '#911eb4', '#42d4f4', '#f032e6', '#9a6324'];
const openBoards = new Map(); // id -> { meta, items: Map, clients: Map<conn, { res, user, color }>, timer }

/** Boards are open to every member unless meta.members lists who may see them (owner + admins always can). */
const canSeeBoard = (user, meta) =>
  !(meta.draft && meta.owner !== user.username) &&
  (!meta.members || user.admin || meta.owner === user.username || meta.members.includes(user.username));

async function loadBoard(id) {
  if (!/^[\w-]{1,60}$/.test(id)) fail(400, 'Bad board id');
  let b = openBoards.get(id);
  if (!b) {
    const saved = (await readJson(`boards/${id}/board.json`, null)) || fail(404, 'No such board');
    b = { meta: saved.meta, items: new Map(saved.items.map((i) => [i.id, i])), clients: new Map(), timer: null };
    openBoards.set(id, b);
  }
  return b;
}

function saveBoardSoon(id, b) {
  clearTimeout(b.timer);
  b.timer = setTimeout(
    () => saveJson(`boards/${id}/board.json`, { meta: b.meta, items: [...b.items.values()] }).catch(console.error),
    1000,
  );
}

function broadcast(b, event, data, exceptConn) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const [conn, c] of b.clients) if (conn !== exceptConn) c.res.write(msg);
}

const safeLink = (v) => v === undefined || (typeof v === 'string' && /^https?:\/\//i.test(v));
const ownFile = (v) => v === undefined || (typeof v === 'string' && v.startsWith('/api/'));
const validItem = (kind, i) =>
  i &&
  /^[\w-]{1,64}$/.test(i.id) &&
  safeLink(i.url) &&
  ownFile(i.src) &&
  (kind === 'kanban'
    ? Number.isFinite(i.order) && typeof i.title === 'string' && (i.type === 'column' || (i.type === 'card' && typeof i.col === 'string'))
    : ITEM_TYPES.has(i.type) && ['x', 'y', 'w', 'h'].every((k) => Number.isFinite(i[k])));

/** Dated cards on every plan this member may see, as calendar entries (kind 'Task', people = the card's assignee). */
async function plannerTasks(user) {
  await mkdir(join(DATA, 'boards'), { recursive: true });
  const out = [];
  for (const e of await readdir(join(DATA, 'boards'), { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const b = openBoards.get(e.name) || (await readJson(`boards/${e.name}/board.json`, null).catch(() => null));
    if (!b || b.meta.kind !== 'kanban' || !canSeeBoard(user, b.meta)) continue;
    const items = b.items instanceof Map ? [...b.items.values()] : b.items || [];
    const done = new Set(items.filter((i) => i.type === 'column' && /done/i.test(i.title)).map((i) => i.id));
    for (const c of items)
      if (c.type === 'card' && !c.deleted && /^\d{4}-\d{2}-\d{2}$/.test(c.due || ''))
        out.push({
          id: `task-${b.meta.id}-${c.id}`,
          source: 'planner',
          kind: 'Task',
          title: `${c.title || 'Untitled card'} (${b.meta.name})`,
          start: c.due,
          people: c.assignee ? [c.assignee] : [],
          release: b.meta.release || null,
          board: b.meta.id,
          boardName: b.meta.name,
          done: done.has(c.col),
        });
  }
  return out;
}

async function boardsApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const [, , , id, sub, file] = url.pathname.split('/'); // /api/boards/<id>/<live|ops|assets>/<file>

  if (!id && req.method === 'GET') {
    await mkdir(join(DATA, 'boards'), { recursive: true });
    const list = [];
    for (const e of await readdir(join(DATA, 'boards'), { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const b = openBoards.get(e.name) || (await readJson(`boards/${e.name}/board.json`, null));
      if (b && (b.meta.kind || 'canvas') === (url.searchParams.get('kind') || 'canvas') && canSeeBoard(user, b.meta))
        list.push({ ...b.meta, items: b.items.size ?? b.items.length, online: openBoards.get(e.name)?.clients.size || 0 });
    }
    return json(
      res,
      list.sort((a, b) => b.updated.localeCompare(a.updated)),
    );
  }
  if (!id && req.method === 'POST') {
    const input = await jsonBody(req);
    const name =
      String(input.name || '')
        .trim()
        .slice(0, 80) || fail(400, 'Give the board a name');
    const kind = input.kind === 'kanban' ? 'kanban' : 'canvas';
    const newId =
      (name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40) || 'board') +
      '-' +
      randomUUID().slice(0, 6);
    const now = new Date().toISOString();
    const meta = { id: newId, name, kind, owner: user.username, created: now, updated: now, updatedBy: user.username };
    const items =
      kind === 'kanban'
        ? ['To do', 'Doing', 'Done'].map((title, order) => ({ id: randomUUID().slice(0, 12), type: 'column', title, order }))
        : input.template === 'month' // a monthly moodboard starts with its mood lanes (see moodDrops)
          ? MOODS.map(([, text], n) => ({ id: randomUUID().slice(0, 12), type: 'text', x: n * MOOD_LANE, y: 0, w: 480, h: 80, z: 0, text }))
          : [];
    await mkdir(join(DATA, 'boards', newId, 'assets'), { recursive: true });
    await saveJson(`boards/${newId}/board.json`, { meta, items });
    logActivity(user, kind === 'kanban' ? 'started the plan' : 'started the moodboard', {
      board: newId,
      boardKind: kind,
      title: name,
      boardMembers: null,
    });
    return json(res, meta);
  }

  const b = await loadBoard(id);
  if (!canSeeBoard(user, b.meta)) fail(404, 'No such board');

  if (!sub && req.method === 'PATCH') {
    const input = await jsonBody(req);
    if (input.name !== undefined) b.meta.name = String(input.name).trim().slice(0, 80) || b.meta.name;
    if (input.draft !== undefined) {
      if (b.meta.owner !== user.username) fail(403, 'Only whoever made the board can keep it as a draft');
      b.meta.draft = !!input.draft;
    }
    if (input.release !== undefined) {
      const r = input.release && own((await loadTracks()).releases, String(input.release));
      if (input.release && (!r || !canSeeRelease(user, r))) fail(404, 'No such release');
      b.meta.release = r ? r.id : null;
    }
    if (input.members !== undefined || input.draft) {
      if (b.meta.owner !== user.username && !user.admin) fail(403, 'Only the creator or an admin can change who sees a board');
      if (input.members !== undefined)
        b.meta.members = Array.isArray(input.members)
          ? [...new Set(input.members.map(String).filter((u) => /^[\w.-]{1,64}$/.test(u)))]
          : null;
      // Anyone who just lost access is disconnected from the board
      const cfg = await loadConfig();
      for (const [conn, c] of b.clients) {
        if (!c.user.guest && !canSeeBoard({ username: c.user.username, admin: cfg.admins.includes(c.user.username) }, b.meta)) {
          c.res.write('event: deleted\ndata: {}\n\n');
          c.res.end();
          b.clients.delete(conn);
        }
      }
    }
    saveBoardSoon(id, b);
    broadcast(b, 'meta', b.meta);
    return json(res, b.meta);
  }
  if (!sub && req.method === 'DELETE') {
    if (b.meta.owner !== user.username && !user.admin) fail(403, 'Only the creator or an admin can delete a board');
    clearTimeout(b.timer);
    broadcast(b, 'deleted', {});
    for (const c of b.clients.values()) c.res.end();
    openBoards.delete(id);
    await mkdir(join(DATA, 'boards-trash'), { recursive: true });
    await rename(join(DATA, 'boards', id), join(DATA, 'boards-trash', `${id}-${stamp()}`)); // recoverable
    if (!b.meta.draft)
      logActivity(user, 'deleted the board', {
        title: b.meta.name,
        boardMembers: b.meta.members ? [b.meta.owner, ...b.meta.members] : null,
      });
    return json(res, { ok: true });
  }

  if (sub === 'live' && req.method === 'GET') {
    const conn = randomUUID();
    const color = CURSOR_COLORS[[...b.clients.values()].length % CURSOR_COLORS.length];
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const peers = [...b.clients.entries()].map(([c, v]) => ({ conn: c, user: v.user.username, color: v.color }));
    res.write(
      `event: init\ndata: ${JSON.stringify({ meta: b.meta, items: [...b.items.values()], you: { conn, color, user: user.username }, peers })}\n\n`,
    );
    b.clients.set(conn, { res, user, color });
    broadcast(b, 'join', { conn, user: user.username, color }, conn);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000); // Cloudflare drops idle streams after 100 s
    req.on('close', () => {
      clearInterval(ping);
      b.clients.delete(conn);
      broadcast(b, 'leave', { conn });
    });
    return;
  }

  if (sub === 'ops' && req.method === 'POST') {
    const input = await jsonBody(req);
    const ops = Array.isArray(input.ops) ? input.ops : [];
    const cursor = input.cursor;
    const conn = b.clients.get(input.conn)?.user.username === user.username ? input.conn : null; // no spoofing others
    const applied = [];
    for (const op of ops) {
      if (op.put && validItem(b.meta.kind || 'canvas', op.put)) {
        const before = b.items.get(op.put.id);
        if (!b.meta.draft && op.put.type === 'card' && before?.col !== op.put.col && /done/i.test(b.items.get(op.put.col)?.title || '')) {
          logActivity(user, 'finished', {
            board: id,
            boardKind: 'kanban',
            title: b.meta.name,
            card: op.put.title,
            boardMembers: b.meta.members ? [b.meta.owner, ...b.meta.members] : null,
          });
        }
        b.items.set(op.put.id, op.put);
        applied.push({ put: op.put });
      } else if (op.del && b.items.delete(op.del)) {
        applied.push({ del: op.del });
      }
    }
    if (applied.length) {
      Object.assign(b.meta, { updated: new Date().toISOString(), updatedBy: user.username });
      saveBoardSoon(id, b);
      broadcast(b, 'ops', { conn, ops: applied }, conn);
    }
    if (cursor && Number.isFinite(cursor.x) && Number.isFinite(cursor.y)) {
      broadcast(b, 'cursor', { conn, user: user.username, color: b.clients.get(conn)?.color, x: cursor.x, y: cursor.y }, conn);
    }
    return json(res, { ok: true });
  }

  if (sub === 'assets' && req.method === 'PUT') {
    const name = safeName(url.searchParams.get('name'));
    const ext = extname(name).toLowerCase();
    const uuid = randomUUID();
    const dir = join(DATA, 'boards', id, 'assets');
    await mkdir(dir, { recursive: true });
    // Pictures are shown from a compressed WebP (max 1600 px, plenty for a board); the original is kept beside it, untouched.
    // GIFs stay as they are so animations keep playing.
    if (THUMBABLE.has(ext) && ext !== '.gif') {
      const original = join(dir, `${uuid}-original${ext}`);
      await pipeline(req, createWriteStream(original, BIG_BUFFER));
      try {
        const img = await imageInput(original, (await stat(original)).size);
        await img
          .rotate()
          .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 80 })
          .toFile(join(dir, `${uuid}.webp`));
        return json(res, {
          src: `/api/boards/${id}/assets/${uuid}.webp`,
          original: `/api/boards/${id}/assets/${uuid}-original${ext}`,
          name,
        });
      } catch {
        return json(res, { src: `/api/boards/${id}/assets/${uuid}-original${ext}`, name }); // unreadable picture: show the file as it is
      }
    }
    await pipeline(req, createWriteStream(join(dir, uuid + ext), BIG_BUFFER));
    return json(res, { src: `/api/boards/${id}/assets/${uuid}${ext}`, name });
  }
  if (sub === 'assets' && req.method === 'GET') {
    const asset = join(DATA, 'boards', id, 'assets', safeName(file));
    // ?view: a cached 1600 px WebP for boards made before uploads were compressed
    if (url.searchParams.has('view') && THUMBABLE.has(extname(asset).toLowerCase()) && !asset.endsWith('.gif'))
      return thumb(res, asset, 1600);
    return stream(req, res, url.searchParams, asset);
  }
  // ?export: the board for an AI to look at: every picture at full size (originals, never the 1600 px copies), numbered
  // in reading order, plus board.md with its notes, links, songs and arrows. Formats an AI can't open (RAW, PSD, AI,
  // TIFF, HEIC) go in as full-size JPEGs.
  if (sub === 'export' && req.method === 'GET') {
    const tmp = await mkdtemp(join(os.tmpdir(), 'sk-board-'));
    const assets = join(DATA, 'boards', id, 'assets');
    const all = [...b.items.values()];
    const cards = all.filter((i) => i.type !== 'edge').sort((p, q) => p.y - q.y || p.x - q.x);
    const num = new Map(cards.map((c, n) => [c.id, String(n + 1).padStart(2, '0')]));
    const lines = [
      `# ${b.meta.name}`,
      '',
      `Moodboard exported ${new Date().toISOString().slice(0, 10)}. Cards are numbered top to bottom, left to right; each picture is in this zip under its number.`,
      '',
    ];
    const files = [];
    try {
      for (const c of cards) {
        const n = num.get(c.id);
        const label = c.name || basename((c.src || '').split('?')[0]);
        if (c.type === 'image' && c.src) {
          let src;
          if (c.src.startsWith(`/api/boards/${id}/assets/`)) {
            const file = safeName(decodeURIComponent(c.src.split('?')[0].split('/').pop()));
            const uuid = file.replace(/\.webp$/i, '');
            const orig = (await readdir(assets).catch(() => [])).find((f) => f.startsWith(`${uuid}-original.`));
            src = join(assets, orig || file);
          } else if (c.src.startsWith('/api/files/')) {
            // A team file: fetched as this member, so their rights on that space still apply
            src = join(tmp, `.src-${n}${extname(c.src.split('?')[0])}`);
            const r = await liteApi(req, c.src.split('?')[0]).catch(() => null);
            if (!r) {
              lines.push(`${n}. Picture "${label}" (couldn't be read: drive offline or no access)`, '');
              continue;
            }
            await pipeline(Readable.fromWeb(r.body), createWriteStream(src));
          } else continue;
          const ext = extname(src).toLowerCase();
          const base = `${n}-${(c.name || 'picture')
            .replace(/\.\w+$/, '')
            .replace(/[^\w.-]+/g, '-')
            .slice(0, 40)}`;
          let out = base + ext;
          if (['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) await cp(src, join(tmp, out));
          else {
            out = base + '.jpg';
            await (await imageInput(src, (await stat(src)).size)).rotate().jpeg({ quality: 95 }).toFile(join(tmp, out));
          }
          files.push(out);
          lines.push(`${n}. Picture: ${out}${c.name ? ` (originally ${c.name})` : ''}`);
        } else if (c.type === 'note' || c.type === 'text')
          lines.push(`${n}. ${c.type === 'note' ? 'Note' : 'Heading'}: ${(c.text || '').trim()}`);
        else if (c.type === 'link') lines.push(`${n}. Link: ${c.text || c.name || ''} ${c.url}`.replace(/  +/g, ' '));
        else if (c.type === 'file')
          lines.push(`${n}. ${/\.(mp3|wav|m4a|aac|flac|ogg|aiff?)$/i.test(label) ? 'Song' : 'File'}: ${label} (not included)`);
        else continue;
        if (c.text && (c.type === 'image' || c.type === 'file')) lines.push(`   Caption: ${c.text.trim()}`);
        lines.push('');
      }
      const edges = all.filter((e) => e.type === 'edge' && num.has(e.from) && num.has(e.to));
      if (edges.length) lines.push('## Arrows', '', ...edges.map((e) => `- ${num.get(e.from)} → ${num.get(e.to)}`), '');
      await writeFile(join(tmp, 'board.md'), lines.join('\n'));
    } catch (err) {
      await rm(tmp, { recursive: true, force: true });
      throw err;
    }
    return sendZip(res, b.meta.name, 0, Promise.resolve(0), () => {}, '', tmp, [{ cd: tmp }, 'board.md', ...files]);
  }
  if (sub === 'shares') {
    if (b.meta.owner !== user.username && !user.admin) fail(403, 'Only the creator or an admin can share a board outside the team');
    const all = await loadBoardLinks();
    if (req.method === 'GET')
      return json(
        res,
        Object.entries(all)
          .filter(([, l]) => l.board === id)
          .map(([t, l]) => boardLinkView(t, l))
          .reverse(),
      );
    if (req.method === 'POST') {
      const q = await jsonBody(req);
      const days = LINK_DAYS.includes(Number(q.days)) ? Number(q.days) : fail(400, 'Bad expiry');
      const password = String(q.password || '');
      if (password && password.length < 4) fail(400, 'Use a password of at least 4 characters');
      const t = randomBytes(24).toString('base64url');
      all[t] = {
        board: id,
        level: q.level === 'comment' ? 'comment' : 'view',
        createdBy: user.username,
        created: new Date().toISOString(),
        expires: days ? new Date(Date.now() + days * 864e5).toISOString() : null,
        password: password ? hashPassword(password) : null,
        views: 0,
      };
      saveBoardLinks();
      return json(res, boardLinkView(t, all[t]));
    }
    if (req.method === 'DELETE') {
      const l = own(all, file);
      if (l?.board !== id) fail(404, 'No such link');
      l.revoked = true;
      saveBoardLinks();
      for (const [conn, c] of b.clients) if (c.link === file) (c.res.end(), b.clients.delete(conn)); // guests on it leave now
      return json(res, boardLinkView(file, l));
    }
  }
  if (sub === 'feature' && req.method === 'POST') {
    // CITIES' moodboard of the month (/cities/moodboard): its pictures and clips are served through its own view-only link, so turning that
    // link off in "Public link..." takes the month down again. Featuring another board for a month replaces it.
    if (!user.admin) fail(403, 'Only admins can feature a moodboard');
    if (b.meta.kind === 'kanban') fail(400, 'Only moodboards can be featured');
    const q = await jsonBody(req);
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(q.month) ? q.month : fail(400, 'Give the month as YYYY-MM');
    const all = await loadBoardLinks();
    const t = randomBytes(24).toString('base64url');
    all[t] = {
      board: id,
      level: 'view',
      createdBy: user.username,
      created: new Date().toISOString(),
      expires: null,
      password: null,
      views: 0,
    };
    saveBoardLinks();
    const db = await loadBlog();
    (db.moodboards ??= {})[month] = {
      board: id,
      token: t,
      note: String(q.note || '')
        .trim()
        .slice(0, 300),
      by: user.username,
      at: new Date().toISOString(),
    };
    saveBlog();
    return json(res, { month, url: `/cities/moodboard/${month}` });
  }
  fail(404, 'Unknown board action');
}

// ── /b/<token>: a board shown to anyone with the link, no account needed (phone or computer) ──
// Links live in data/board-links.json, never in the board's meta (which every member's window receives).
// Levels: "view", or "comment" (a guest pins a signed note). Editing stays with members. A guest can also ask for
// an account and access: that lands in Admin Panel > Front page as a join request naming the board, and notifies
// the board's owner and the admins (admins make the account, the owner adds them to the board).
let boardLinks = null;
let boardLinksSaved = Promise.resolve();
const loadBoardLinks = async () => (boardLinks ??= await readJson('board-links.json', {}));
const saveBoardLinks = () => (boardLinksSaved = boardLinksSaved.then(() => saveJson('board-links.json', boardLinks)).catch(console.error));
const boardLinkView = (token, l) => ({
  token,
  url: `/b/${token}`,
  level: l.level,
  createdBy: l.createdBy,
  created: l.created,
  expires: l.expires,
  password: !!l.password,
  revoked: !!l.revoked,
  views: l.views,
});
/** The board behind a live share link, or a 404/410 that says why not. */
async function sharedBoard(token) {
  const l = (/^[\w-]{32}$/.test(token) && own(await loadBoardLinks(), token)) || fail(404, 'This link does not exist');
  if (l.revoked) fail(410, 'This link has been turned off');
  if (l.expires && Date.parse(l.expires) < Date.now()) fail(410, 'This link has expired');
  return { l, b: await loadBoard(l.board) };
}
const BOARD_PAGE = new URL('./board.html', import.meta.url);
const guestNotes = new Map(); // "<token>|<ip>" -> { n, since }
async function publicBoard(req, res, url) {
  res.setHeader('x-robots-tag', 'noindex, nofollow');
  res.setHeader('referrer-policy', 'no-referrer'); // the token is in the URL
  const [, , token = '', action = '', file = ''] = url.pathname.split('/'); // /b/<token>/<info|unlock|live|asset|note>
  if (!action) {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy':
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; media-src 'self'",
    });
    return pipeline(createReadStream(BOARD_PAGE), res);
  }
  const { l, b } = await sharedBoard(token);
  const id = l.board;
  const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
  const cookieName = `sk_board_${token.slice(0, 10)}`;
  const pass = l.password ? createHmac('sha256', process.env.CLERK_SECRET_KEY).update(`${token}:${l.password}`).digest('base64url') : null;
  const unlocked = !l.password || (req.headers.cookie || '').split(/;\s*/).includes(`${cookieName}=${pass}`);

  if (action === 'unlock' && req.method === 'POST') {
    const k = `b${token}|${ip}`;
    const t = unlockTries.get(k);
    const tries = t && Date.now() - t.since < 15 * 60_000 ? t : { n: 0, since: Date.now() };
    if (tries.n >= 10) fail(429, 'Too many wrong passwords. Try again in 15 minutes.');
    if (!l.password || !passwordOk((await jsonBody(req)).password || '', l.password)) {
      unlockTries.set(k, { ...tries, n: tries.n + 1 });
      fail(403, 'Wrong password');
    }
    unlockTries.delete(k);
    const secure = /https/.test(req.headers['cf-visitor'] || '') ? '; Secure' : '';
    res.setHeader('set-cookie', `${cookieName}=${pass}; Path=/b/${token}; HttpOnly; SameSite=Lax; Max-Age=${12 * 3600}${secure}`);
    return json(res, { ok: true });
  }
  if (action === 'info') {
    if (!unlocked) return json(res, { name: 'Protected board', locked: true });
    l.views++;
    saveBoardLinks();
    count('linkOpens');
    return json(res, { name: b.meta.name, level: l.level, locked: false, sharedBy: l.createdBy });
  }
  if (!unlocked) fail(401, 'This link needs a password');

  if (action === 'live' && req.method === 'GET') {
    const conn = randomUUID();
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' });
    res.write(`event: init\ndata: ${JSON.stringify({ items: [...b.items.values()] })}\n\n`);
    // Guests get item changes only: no cursors, and not the meta (it names the board's members)
    const guest = { write: (m) => /^event: (ops|deleted)\n/.test(m) && res.write(m), end: () => res.end() };
    b.clients.set(conn, { res: guest, user: { username: 'Guest', guest: true }, color: '#808080', link: token });
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => (clearInterval(ping), b.clients.delete(conn)));
    return;
  }
  if (action === 'asset' && req.method === 'GET') {
    const asset = join(DATA, 'boards', id, 'assets', safeName(file));
    if (url.searchParams.has('view') && THUMBABLE.has(extname(asset).toLowerCase()) && !asset.endsWith('.gif'))
      return thumb(res, asset, 1600);
    return stream(req, res, url.searchParams, asset);
  }
  if (action === 'note' && req.method === 'POST') {
    if (l.level !== 'comment') fail(403, 'This link is view only');
    const k = `${token}|${ip}`;
    const t = guestNotes.get(k);
    const tries = t && Date.now() - t.since < 60 * 60_000 ? t : { n: 0, since: Date.now() };
    if (tries.n >= 20) fail(429, 'That is a lot of comments. Try again in a while.');
    guestNotes.set(k, { ...tries, n: tries.n + 1 });
    const q = await jsonBody(req);
    const name =
      String(q.name || '')
        .trim()
        .slice(0, 60) || fail(400, 'Add your name');
    const text =
      String(q.text || '')
        .trim()
        .slice(0, 1000) || fail(400, 'Write a comment');
    const at = (v) => (Number.isFinite(v) ? Math.max(-1e6, Math.min(1e6, v)) : 0);
    const note = {
      id: randomUUID().slice(0, 12),
      type: 'note',
      x: at(q.x),
      y: at(q.y),
      w: 220,
      h: 120,
      z: Math.max(0, ...[...b.items.values()].map((i) => i.z || 0)) + 1,
      color: '#ffffff',
      text: `💬 ${name}: ${text}`,
    };
    b.items.set(note.id, note);
    Object.assign(b.meta, { updated: new Date().toISOString(), updatedBy: `${name} (guest)` });
    saveBoardSoon(id, b);
    broadcast(b, 'ops', { conn: null, ops: [{ put: note }] });
    await notify(b.meta.owner, `${name} commented on the board "${b.meta.name}" from a share link.`, {});
    return json(res, note);
  }
  fail(404, 'Not found');
}

// ── /api/admin/*: admin panel ──────────────────────────────────────────
async function admin(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  if (!user.admin) fail(403, 'Administrators only');
  const action = url.pathname.split('/')[3];

  if (req.method === 'GET' && action === 'state') {
    const [r, inv] = await Promise.all([
      clerk('/users?limit=100&order_by=-created_at'),
      clerk('/invitations?status=pending&limit=100').catch(() => null),
    ]);
    const invList = inv?.ok ? await inv.json() : [];
    const invitations = (Array.isArray(invList) ? invList : invList.data || []).map((i) => ({
      id: i.id,
      email: i.email_address,
      created: i.created_at,
    }));
    const users = r.ok
      ? (await r.json()).map((u) => ({
          id: u.id,
          username: u.username,
          email: u.email_addresses?.[0]?.email_address || null,
          hasPassword: u.password_enabled,
          lastSignIn: u.last_sign_in_at,
          created: u.created_at,
        }))
      : [];
    return json(res, {
      config: cfg,
      status: await readJson('status.json', null),
      backup: await readJson('backup.json', null),
      users,
      invitations,
    });
  }
  if (req.method === 'GET' && action === 'health') return json(res, await health());
  if (req.method === 'GET' && action === 'usage') return json(res, await usageReport());
  if (req.method === 'GET' && action === 'log') {
    const lines = (await readFile(join(DATA, 'transfers.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    return json(
      res,
      lines
        .slice(-500)
        .map((l) => JSON.parse(l))
        .reverse(),
    );
  }
  if (req.method === 'GET' && action === 'folders') {
    // Browse a connected drive's folders, to pick which part of it a space shares
    const root = driveDir(cfg, await loadStatus(), url.searchParams.get('drive')) || fail(503, 'That drive is not connected');
    const path = url.searchParams.get('path') || '';
    const dir = resolve(root, path);
    if (/[:\x00-\x1f]/.test(path) || !inside(resolve(root), dir)) fail(400, 'Bad path');
    const entries = (await readdir(dir, { withFileTypes: true }).catch(() => null)) || fail(404, 'No such folder');
    return json(res, {
      folders: entries
        .filter((e) => e.isDirectory() && !HIDDEN.test(e.name))
        .map((e) => e.name)
        .sort(),
    });
  }
  if (req.method === 'PUT' && action === 'config') {
    const next = validateConfig(await jsonBody(req), user);
    await saveJson('config.json', next);
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && action === 'users') {
    const { username, password, email } = await jsonBody(req);
    const r = await clerk('/users', {
      method: 'POST',
      body: JSON.stringify({ username, password, ...(email ? { email_address: [email] } : {}) }),
    });
    const out = await r.json();
    if (!r.ok) fail(400, out.errors?.[0]?.long_message || out.errors?.[0]?.message || 'Clerk refused');
    return json(res, { ok: true, id: out.id });
  }
  // Invitations: Clerk emails a sign-up link (works while sign-up is Restricted). With no redirect_url the link opens
  // Clerk's hosted sign-up page, where they pick their nickname and access code.
  if (req.method === 'POST' && action === 'invitations') {
    const { email } = await jsonBody(req);
    const r = await clerk('/invitations', {
      method: 'POST',
      body: JSON.stringify({ email_address: String(email || '').trim(), notify: true }),
    });
    const out = await r.json();
    if (!r.ok) fail(400, out.errors?.[0]?.long_message || out.errors?.[0]?.message || 'Clerk refused');
    return json(res, { ok: true, id: out.id });
  }
  if (req.method === 'DELETE' && action === 'invitations') {
    const id = url.pathname.split('/')[4] || '';
    if (!/^inv_\w+$/.test(id)) fail(400, 'Bad invitation');
    const r = await clerk(`/invitations/${id}/revoke`, { method: 'POST' });
    if (!r.ok) fail(400, 'Clerk refused');
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && action === 'backup') {
    await writeFile(join(DATA, 'backup-now'), '');
    return json(res, { ok: true });
  }
  fail(404, 'Unknown admin action');
}

function validateConfig(c, user) {
  const ok = (cond, msg) => cond || fail(400, msg);
  ok(c && Array.isArray(c.admins) && c.admins.includes(user.username), "You can't remove yourself as an admin");
  ok(c.drives && typeof c.drives === 'object' && Array.isArray(c.spaces) && c.members && typeof c.members === 'object', 'Bad config');
  const ids = new Set();
  for (const s of c.spaces) {
    ok(/^[a-z0-9-]{1,40}$/.test(s.id) && s.id !== 'me' && !ids.has(s.id), `Bad or duplicate space id "${s.id}"`);
    ids.add(s.id);
    const folders = foldersOf(s);
    ok(
      s.name && folders.length <= 20 && folders.every((f) => c.drives[f.drive]),
      `Space "${s.name || s.id}" needs a name and known drives`,
    );
    for (const f of folders) {
      ok(
        !String(f.path || '')
          .split(/[\\/]/)
          .includes('..') && !/[:\x00-\x1f]/.test(f.path || ''),
        `Bad folder path in "${s.name}"`,
      );
      ok(!f.label || (/^[^\\/:*?"<>|\x00-\x1f]{1,60}$/.test(f.label) && !/^\.+$/.test(f.label)), `Bad folder name in "${s.name}"`);
    }
    ok(
      RANK[s.everyone || 'none'] !== undefined &&
        Object.values(s.access || {}).every((r) => RANK[r] !== undefined) &&
        Object.entries(s.groups || {}).every(([g, r]) => c.groups?.[g] && RANK[r] !== undefined),
      `Bad rights in "${s.name}"`,
    );
  }
  for (const [id, g] of Object.entries(c.groups || {}))
    ok(
      /^[a-z0-9-]{1,40}$/.test(id) &&
        typeof g.name === 'string' &&
        g.name.length <= 60 &&
        Array.isArray(g.members) &&
        g.members.every((u) => /^[\w.-]{1,64}$/.test(u)),
      `Bad group "${id}"`,
    );
  for (const [name, m] of Object.entries(c.members)) ok(!m.drive || c.drives[m.drive], `Unknown drive for ${name}`);
  ok(c.backup && Number.isInteger(c.backup.hour) && c.backup.hour >= 0 && c.backup.hour < 24, 'Backup hour must be 0-23');
  ok(!c.cacheDrive || c.drives[c.cacheDrive], 'Unknown drive for the preview cache');
  return c;
}

/** GET /healthz: 200 when the server can read its data (ops/deploy.ps1 checks it after each deploy; outside uptime
 * monitors can watch it too). Says nothing else about the server. */
async function healthz(req, res) {
  await loadConfig();
  res.setHeader('cache-control', 'no-store');
  return json(res, { ok: true });
}

// ── Alerts: admins get a notification (and a push) once per problem, instead of finding out by accident ──
// A deploy that failed or was rolled back, a backup more than 30 hours old, the photo editor's engine not answering.
// data/alerts.json remembers what was already sent, so restarts don't repeat them.
async function checkAlerts() {
  const cfg = await loadConfig();
  const sent = await readJson('alerts.json', {});
  const alert = async (key, text) => {
    if (sent[key]) return;
    sent[key] = new Date().toISOString();
    await saveJson('alerts.json', sent);
    for (const a of cfg.admins) await notify(a, text, {});
  };
  const deploy = await readJson('deploy.json', null);
  if (deploy && !deploy.ok) alert(`deploy:${deploy.commit}`, `Sanktuary: ${String(deploy.message).split(/\r?\n/)[0].slice(0, 200)}`);
  if (cfg.backup?.drive) {
    const b = await readJson('backup.json', null);
    const last = Date.parse(b?.finished || b?.started || 0);
    if (Date.now() - last > 30 * 3.6e6)
      alert(`backup:${localDate()}`, 'Sanktuary: the nightly backup is more than 30 hours old. Is the backup drive plugged in?');
    else if (b?.results?.some((r) => !r.ok))
      alert(`backup-failed:${b.finished}`, 'Sanktuary: the last backup had problems. See Admin Panel > Backups.');
  }
  if (existsSync(join(RAW_UI, 'index.html'))) {
    const raw = await rawHealth();
    if (!raw.ok && !/updating/.test(raw.note)) alert(`rapidraw:${localDate()}`, `Sanktuary: the photo editor isn't working (${raw.note}).`);
  }
}
setTimeout(() => checkAlerts().catch(console.error), 60_000).unref(); // a minute after start (lets a deploy settle)
setInterval(() => checkAlerts().catch(console.error), 5 * 60_000).unref();

/** Admin Panel > Health: is the photo editor's engine answering, which fork commit is built, is an update running. */
async function rawHealth() {
  const home = dirname(RAW_UI);
  const read = (f) =>
    readFile(join(home, f), 'utf8').then(
      (t) => t.trim(),
      () => '',
    );
  const [built, tried, log] = await Promise.all([read('built.txt'), read('update-tried.txt'), read('update.log')]);
  const up = await fetch(RAW_BRIDGE + '/invoke/get_supported_file_types', {
    method: 'POST',
    headers: { 'x-bridge-token': process.env.RAPIDRAW_TOKEN || '' },
    body: '{}',
    signal: AbortSignal.timeout(3000),
  }).then(
    (r) => r.ok,
    () => false,
  );
  const updating = !!tried && tried !== built;
  const lastLine = log.split(/\r?\n/).filter(Boolean).pop() || '';
  const note = !existsSync(join(RAW_UI, 'index.html'))
    ? 'not installed: run ops\\rapidraw\\setup.ps1 on this PC'
    : `${up ? 'engine answers' : 'engine not answering'}${built ? ` · built ${built.slice(0, 7)}` : ' · build date unknown (run setup once)'}${
        updating ? ` · updating to ${tried.slice(0, 7)}: ${lastLine.slice(0, 120)}` : ''
      }`;
  return { ok: up && !updating, note };
}

async function health() {
  const check = async (fn) => {
    const t = Date.now();
    try {
      const extra = await fn();
      return { ok: true, ms: Date.now() - t, ...extra };
    } catch (e) {
      return { ok: false, ms: Date.now() - t, note: e.message };
    }
  };
  const timeout = { signal: AbortSignal.timeout(8000) };
  const [clerkApi, tunnel, publicSite] = await Promise.all([
    check(async () => {
      const r = await clerk('/users?limit=1', timeout);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return {};
    }),
    check(async () => {
      const r = await (await fetch(TUNNEL_READY, timeout)).json();
      if (!r.readyConnections) throw new Error('no connections to Cloudflare');
      return { note: `${r.readyConnections} connections` };
    }),
    check(async () => {
      const r = await fetch('https://sanktuary.studio/manifest.webmanifest', timeout);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return {};
    }),
  ]);
  const status = await readJson('status.json', null);
  return {
    server: { ok: true, uptimeHours: +((Date.now() - started) / 3.6e6).toFixed(1), memMB: Math.round(process.memoryUsage().rss / 1048576) },
    clerk: clerkApi,
    tunnel,
    publicSite,
    watcher: { ok: !!status && Date.now() - Date.parse(status.updated) < 3 * 60_000, lastSeen: status?.updated || null },
    deploy: await readJson('deploy.json', null),
    rapidraw: await rawHealth(),
    host: os.hostname(),
  };
}

// ── Plumbing ───────────────────────────────────────────────────────────
// The request body as text, at most `max` bytes: past that nothing more is kept (the rest is read and thrown away,
// so the "Too large" answer still reaches the sender; Cloudflare caps a request at 100 MB). Decoded once at the
// end, so an é split between two chunks stays an é.
function body(req, max = 1e6, binary = false) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= max) return chunks.push(c);
      chunks = [];
      reject(new HttpError(413, 'Too large'));
    });
    req.on('end', () => resolve(binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function jsonBody(req) {
  try {
    return JSON.parse((await body(req)) || '{}');
  } catch {
    fail(400, 'Bad JSON');
  }
}

// The Y2K Console (built in the SANKHQBUILD repo, copied into public/console/ by ops/console-sync.sh).
// Served from this origin so it can read /api/public/* without CORS.
function consolePage(req, res, url) {
  if (url.pathname === '/console') return res.writeHead(301, { location: '/console/' }).end();
  if (url.pathname === '/console/') return staticFile(req, res, new URL('/console/index.html', url));
  return staticFile(req, res, url);
}

function staticFile(req, res, url) {
  let file = normalize(join(DIST, decodeURIComponent(url.pathname)));
  if (!inside(DIST, file)) fail(403, 'Forbidden'); // not a plain prefix check: that would let ../dist-next through
  if (!existsSync(file) || !url.pathname.includes('.')) file = join(DIST, 'index.html'); // SPA fallback
  if (MEDIA.video.test(file)) return stream(req, res, new URLSearchParams(), file); // byte ranges, which Safari needs to play video
  // The page is always re-checked so browsers pick up new builds; built assets have content hashes in their
  // names, so they can be cached forever; icons, sounds etc. for an hour, so a redrawn icon shows up the same day.
  const cache =
    file.endsWith('index.html') || file.endsWith('sw.js')
      ? 'no-cache'
      : url.pathname.startsWith('/assets/')
        ? 'public, max-age=31536000, immutable'
        : 'public, max-age=3600';
  res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': cache });
  return pipeline(createReadStream(file), res);
}

function json(res, value) {
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function send(res, status, text) {
  res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(text);
}

// ── /api/live: one server-sent event stream per browser tab ────────────
// Carries presence (who's online), chat messages, typing, profile changes, comments and activity.
const liveClients = new Map(); // conn -> { res, user }
const tabs = new Map(); // username -> open tabs

function emit(event, data, canSee = () => true) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of liveClients.values()) if (canSee(c.user)) c.res.write(msg);
}
const onlineList = () => [...tabs.keys()];

async function live(req, res, url) {
  const user = await currentUser(req, url, await loadConfig());
  const conn = randomUUID();
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  liveClients.set(conn, { res, user });
  tabs.set(user.username, (tabs.get(user.username) || 0) + 1);
  res.write(`event: hello\ndata: ${JSON.stringify({ you: user.username, online: onlineList() })}\n\n`);
  if (tabs.get(user.username) === 1) emit('presence', { online: onlineList() });
  const ping = setInterval(() => res.write(': ping\n\n'), 25_000); // Cloudflare drops idle streams after 100 s
  req.on('close', () => {
    clearInterval(ping);
    liveClients.delete(conn);
    const left = tabs.get(user.username) - 1;
    if (left > 0) tabs.set(user.username, left);
    else {
      tabs.delete(user.username);
      emit('presence', { online: onlineList() });
    }
  });
}

// ── Activity feed: data/activity.jsonl ─────────────────────────────────
// ponytail: whole file is re-read for the feed; rotate it if it ever grows past a few MB.
/** Can this member see this activity entry? (space rights, private boards) */
function activityVisible(entry, username, cfg) {
  const admin = cfg.admins.includes(username);
  if (entry.boardMembers && !admin && !entry.boardMembers.includes(username)) return false;
  return !entry.space || spacesFor({ username, admin }, cfg, { drives: [] }).some((s) => s.id === entry.space);
}

async function logActivity(user, action, details = {}) {
  const entry = { id: randomUUID().slice(0, 12), at: new Date().toISOString(), user: user.username, action, ...details };
  await appendFile(join(DATA, 'activity.jsonl'), JSON.stringify(entry) + '\n').catch(console.error);
  const cfg = await loadConfig();
  emit('activity', entry, (u) => activityVisible(entry, u.username, cfg));
}

async function activity(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const lines = (await readFile(join(DATA, 'activity.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const entries = lines.map((l) => JSON.parse(l)).filter((e) => activityVisible(e, user.username, cfg));
  return json(res, entries.slice(-150).reverse());
}

// ── /api/chat: channels + DMs, stored as data/chat/<id>.jsonl ──────────
// DM ids are "dm~<user>~<user>" (sorted), readable only by those two. Channels are public unless private,
// in which case only their members (creator included) can see them.
const CHAT = () => join(DATA, 'chat');
const REF_KINDS = new Set(['file', 'folder', 'board', 'plan', 'attachment']); // attachment: uploaded into the chat itself
const canRead = (channel, username, channels = []) => {
  if (channel.startsWith('dm~')) return channel.split('~').slice(1).includes(username);
  const c = channels.find((x) => x.id === channel);
  return !!c && (!c.private || c.members?.includes(username));
};
const cleanMembers = (list, creator) =>
  [...new Set([creator, ...(Array.isArray(list) ? list : []).map(String)])].filter((u) => /^[\w.-]{1,64}$/.test(u));

async function loadChannels() {
  const saved = await readJson('chat/channels.json', null);
  if (saved) return saved;
  const first = {
    channels: [{ id: 'general', name: 'general', topic: 'Everything Sanktuary', createdBy: 'system', created: new Date().toISOString() }],
  };
  await mkdir(CHAT(), { recursive: true });
  await saveJson('chat/channels.json', first);
  return first;
}

async function readMessages(channel) {
  const lines = (await readFile(join(CHAT(), `${channel}.jsonl`), 'utf8').catch(() => '')).split('\n').filter(Boolean);
  const deleted = new Set();
  const msgs = [];
  for (const l of lines) {
    const m = JSON.parse(l);
    if (m.del) deleted.add(m.del);
    else msgs.push(m);
  }
  return msgs.filter((m) => !deleted.has(m.id));
}

async function chat(req, res, url) {
  const user = await currentUser(req, url, await loadConfig());
  const [, , , channel, sub, file] = url.pathname.split('/'); // /api/chat/<channel>/<typing|msgId|files>/<file>
  const { channels } = await loadChannels();

  if (!channel && req.method === 'GET') {
    await mkdir(CHAT(), { recursive: true });
    const files = await readdir(CHAT()).catch(() => []);
    const last = async (id) => {
      const s = await stat(join(CHAT(), `${id}.jsonl`)).catch(() => null);
      return s ? s.mtime.toISOString() : null;
    };
    const dms = files
      .filter((f) => f.startsWith('dm~') && f.endsWith('.jsonl'))
      .map((f) => f.slice(0, -6))
      .filter((id) => canRead(id, user.username));
    return json(res, {
      channels: await Promise.all(
        channels.filter((c) => canRead(c.id, user.username, channels)).map(async (c) => ({ ...c, lastAt: await last(c.id) })),
      ),
      dms: await Promise.all(
        dms.map(async (id) => ({
          id,
          with:
            id
              .split('~')
              .slice(1)
              .find((n) => n !== user.username) || user.username,
          lastAt: await last(id),
        })),
      ),
    });
  }
  if (!channel && req.method === 'POST') {
    const { name, topic, private: isPrivate, members } = await jsonBody(req);
    const id =
      String(name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 30) || fail(400, 'Give the channel a name');
    if (channels.some((c) => c.id === id)) fail(409, 'That channel already exists');
    const c = {
      id,
      name: id,
      topic: String(topic || '').slice(0, 200),
      createdBy: user.username,
      created: new Date().toISOString(),
      ...(isPrivate ? { private: true, members: cleanMembers(members, user.username) } : {}),
    };
    const all = [...channels, c];
    await saveJson('chat/channels.json', { channels: all });
    emit('channel', c, (u) => canRead(c.id, u.username, all));
    return json(res, c);
  }

  const isDm = channel?.startsWith('dm~');
  if (isDm) {
    const names = channel.split('~').slice(1);
    if (names.length !== 2 || !names.every((n) => /^[\w.-]{1,64}$/.test(n)) || [...names].sort().join('~') !== names.join('~'))
      fail(400, 'Bad DM id');
    if (!names.includes(user.username)) fail(403, 'Not your conversation');
  } else if (!canRead(channel, user.username, channels)) fail(404, 'No such channel');
  const audience = (u) => canRead(channel, u.username, channels);

  // Files sent from a phone or computer straight into the conversation (data/chat/files/<channel>/).
  // Only people who can read the conversation can fetch them. Pictures get a compressed copy to show.
  if (sub === 'files') {
    const dir = join(CHAT(), 'files', channel);
    if (req.method === 'GET' && file) return stream(req, res, url.searchParams, join(dir, safeName(file)));
    if (req.method === 'PUT' && !file) {
      if (Number(req.headers['content-length'] || 0) > MAX_CHUNK)
        fail(413, 'Files sent in chat must be under 95 MB: put bigger ones in a space and share that');
      const name = safeName(url.searchParams.get('name'));
      const ext = extname(name).toLowerCase();
      const id = randomUUID();
      await mkdir(dir, { recursive: true });
      const saved = join(dir, id + (/^\.\w{1,8}$/.test(ext) ? ext : ''));
      await pipeline(req, createWriteStream(saved, BIG_BUFFER));
      const base = `/api/chat/${channel}/files/`;
      if (THUMBABLE.has(ext) && ext !== '.gif') {
        try {
          const img = await imageInput(saved, (await stat(saved)).size);
          await img
            .rotate()
            .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 82 })
            .toFile(join(dir, `${id}-view.webp`));
          return json(res, { url: `${base}${id}-view.webp`, original: base + basename(saved), name, image: true });
        } catch {} // not a readable picture: send it as a plain file
      }
      return json(res, { url: base + basename(saved), name, image: ext === '.gif' });
    }
    fail(405, 'Not allowed');
  }

  if (!sub && req.method === 'PATCH' && !isDm) {
    const c = channels.find((x) => x.id === channel);
    if (c.createdBy !== user.username && !user.admin) fail(403, 'Only the creator or an admin can change this channel');
    const input = await jsonBody(req);
    if (input.topic !== undefined) c.topic = String(input.topic).slice(0, 200);
    if (input.members !== undefined && c.private) c.members = cleanMembers(input.members, c.createdBy);
    await saveJson('chat/channels.json', { channels });
    emit('channel', c, (u) => canRead(c.id, u.username, channels));
    return json(res, c);
  }

  if (!sub && req.method === 'GET') {
    const before = url.searchParams.get('before');
    const msgs = (await readMessages(channel)).filter((m) => !before || m.at < before);
    return json(res, msgs.slice(-100));
  }
  if (!sub && req.method === 'POST') {
    const input = await jsonBody(req);
    const text = String(input.text || '').slice(0, 4000);
    const refs = (Array.isArray(input.refs) ? input.refs : [])
      .slice(0, 10)
      .filter((r) => r && REF_KINDS.has(r.kind))
      .map((r) => ({
        kind: r.kind,
        title: String(r.title || '').slice(0, 200),
        app: r.app,
        dir: Array.isArray(r.dir) ? r.dir.map(String) : undefined,
        name: r.name,
        boardId: r.boardId,
        // Only this conversation's own uploads can be attached, so a message can't point anywhere else
        ...(r.kind === 'attachment' &&
        typeof r.url === 'string' &&
        new RegExp(`^/api/chat/${channel.replace(/[^\w~-]/g, '')}/files/[\\w-]+\\.\\w{1,8}$`).test(r.url)
          ? { url: r.url, image: !!r.image }
          : {}),
      }))
      .filter((r) => r.kind !== 'attachment' || r.url);
    if (!text.trim() && !refs.length) fail(400, 'Empty message');
    const msg = { id: randomUUID().slice(0, 12), channel, user: user.username, at: new Date().toISOString(), text, refs };
    await mkdir(CHAT(), { recursive: true });
    await appendFile(join(CHAT(), `${channel}.jsonl`), JSON.stringify(msg) + '\n');
    emit('message', msg, audience);
    // A DM also reaches the other person's phone when they don't have Sanktuary open
    const other =
      isDm &&
      channel
        .split('~')
        .slice(1)
        .find((n) => n !== user.username);
    if (other && !tabs.has(other))
      push(other, { title: `Message from ${user.username}`, body: text.slice(0, 200) || 'Sent you a file', tag: channel }).catch(
        console.error,
      );
    return json(res, msg);
  }
  if (sub === 'typing' && req.method === 'POST') {
    emit('typing', { channel, user: user.username }, (u) => audience(u) && u.username !== user.username);
    return json(res, { ok: true });
  }
  if (sub && req.method === 'DELETE') {
    const msg = (await readMessages(channel)).find((m) => m.id === sub) || fail(404, 'No such message');
    if (msg.user !== user.username) fail(403, 'You can only delete your own messages');
    await appendFile(
      join(CHAT(), `${channel}.jsonl`),
      JSON.stringify({ del: sub, by: user.username, at: new Date().toISOString() }) + '\n',
    );
    emit('unmessage', { channel, id: sub }, audience);
    return json(res, { ok: true });
  }
  fail(404, 'Unknown chat action');
}

// ── /api/profiles: display name, status (away message), role, bio, links, avatar (internal) and photo (public) ──
const PROFILE_FIELDS = {
  displayName: 60,
  status: 140,
  role: 60,
  bio: 1000,
  pro: 80, // roster: "BMI · IPI 123456789" (members only, never public)
  rates: 1000, // roster: rate card / availability (members only, never public)
  ...Object.fromEntries(Object.keys(PROFILE_LINKS).map((k) => [k, 200])),
};

async function profiles(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const [, , , who, sub, blockId] = url.pathname.split('/'); // /api/profiles/<username|me>/<avatar|photo|portfolio/<id>>

  if (!who && req.method === 'GET') {
    const r = await clerk('/users?limit=100&order_by=-created_at');
    const users = r.ok ? (await r.json()).filter((u) => u.username) : [];
    const online = new Set(onlineList());
    return json(
      res,
      await Promise.all(
        users.map(async (u) => ({
          username: u.username,
          admin: cfg.admins.includes(u.username),
          online: online.has(u.username),
          lastSignIn: u.last_sign_in_at,
          ...(await readJson(`profiles/${u.username}.json`, {})),
        })),
      ),
    );
  }
  const name = who === 'me' ? user.username : who;
  if (!/^[\w.-]{1,64}$/.test(name || '')) fail(400, 'Bad username');

  if ((sub === 'avatar' || sub === 'photo') && req.method === 'GET')
    return stream(req, res, url.searchParams, join(DATA, 'profiles', sub === 'avatar' ? 'avatars' : 'photos', `${name}.webp`));
  if (who !== 'me') fail(403, 'You can only change your own profile');

  // A photo block's picture on your portfolio: /api/profiles/me/portfolio/<block id>
  if (sub === 'portfolio' && req.method === 'PUT') {
    const id = /^[a-z0-9]{4,16}$/.test(blockId || '') ? blockId : fail(400, 'Bad block');
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 25 * 1024 * 1024) fail(413, 'Picture must be under 25 MB');
      chunks.push(c);
    }
    await mkdir(dirname(blockFile(name, id)), { recursive: true });
    await writeFile(
      blockFile(name, id),
      await sharp(Buffer.concat(chunks))
        .rotate()
        .resize(1600, 1600, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer(),
    );
    return json(res, { ok: true });
  }

  // avatar: the small picture inside Sanktuary; photo: the one on the public profile and portfolio
  if ((sub === 'avatar' || sub === 'photo') && req.method === 'PUT') {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 10 * 1024 * 1024) fail(413, 'Picture must be under 10 MB');
      chunks.push(c);
    }
    const folder = sub === 'avatar' ? 'avatars' : 'photos';
    const px = sub === 'avatar' ? 160 : 480;
    await mkdir(join(DATA, 'profiles', folder), { recursive: true });
    await writeFile(
      join(DATA, 'profiles', folder, `${name}.webp`),
      await sharp(Buffer.concat(chunks)).rotate().resize(px, px, { fit: 'cover' }).webp({ quality: 80 }).toBuffer(),
    );
    const profile = { ...(await readJson(`profiles/${name}.json`, {})), [sub]: Date.now() };
    await mkdir(join(DATA, 'profiles'), { recursive: true });
    await saveJson(`profiles/${name}.json`, profile);
    emit('profile', { username: name, ...profile });
    return json(res, profile);
  }
  if (!sub && req.method === 'PUT') {
    const input = await jsonBody(req);
    const profile = { ...(await readJson(`profiles/${name}.json`, {})) };
    for (const [k, max] of Object.entries(PROFILE_FIELDS)) if (k in input) profile[k] = String(input[k] ?? '').slice(0, max);
    if ('listed' in input) profile.listed = input.listed === true; // shown in the public directory (My Computer)
    if ('bookable' in input) profile.bookable = input.bookable === true;
    if (input.portfolio && typeof input.portfolio === 'object') {
      profile.portfolio = cleanPortfolio(input.portfolio);
      // pictures of photo blocks that were removed
      const keep = new Set(profile.portfolio.blocks.map((b) => `${b.id}.webp`));
      for (const f of await readdir(join(DATA, 'profiles', 'portfolio', name)).catch(() => []))
        if (!keep.has(f)) await rm(join(DATA, 'profiles', 'portfolio', name, f), { force: true });
    }
    profile.updated = new Date().toISOString();
    await mkdir(join(DATA, 'profiles'), { recursive: true });
    await saveJson(`profiles/${name}.json`, profile);
    emit('profile', { username: name, ...profile });
    return json(res, profile);
  }
  fail(404, 'Unknown profile action');
}

// ── /api/comments: timestamped feedback on team files (e.g. "vocals clip at 1:32") ──
// Keyed by space + path, stored in data/comments/<sha1>.json.
// ponytail: comments follow the path, so renaming/moving a file leaves its thread behind.
async function comments(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const q = url.searchParams;
  const space = spacesFor(user, cfg, { drives: [] }).find((s) => s.id === q.get('space')) || fail(404, 'No such space');
  const path = String(q.get('path') || '');
  if (!path || path.split('/').includes('..')) fail(400, 'Bad path');
  const key = space.id === 'me' ? `me:${user.username}|${path}` : `${space.id}|${path}`;
  const file = `comments/${createHash('sha1').update(key).digest('hex')}.json`;
  const thread = await readJson(file, { key, comments: [] });
  const audience = (u) => (space.id === 'me' ? u.username === user.username : true);

  if (req.method === 'GET') return json(res, thread.comments);
  if (req.method === 'POST' && q.has('heard')) {
    // Someone asked for feedback has listened (the player reports it after 30 s)
    const c = thread.comments.find((x) => x.id === q.get('id') && x.ask?.to.includes(user.username)) || fail(404, 'No such request');
    if (!c.ask.heard[user.username]) {
      c.ask.heard[user.username] = new Date().toISOString();
      await saveJson(file, thread);
      emit('comment', { space: space.id, path, comment: c }, (u) => audience(u));
    }
    return json(res, c);
  }
  if (req.method === 'POST') {
    const input = await jsonBody(req);
    const text =
      String(input.text || '')
        .trim()
        .slice(0, 2000) || fail(400, 'Empty comment');
    const t = Number.isFinite(input.t) && input.t >= 0 ? Math.round(input.t * 10) / 10 : null;
    const c = { id: randomUUID().slice(0, 12), user: user.username, at: new Date().toISOString(), t, text };
    // A feedback request: "listen by Friday: is the vocal too loud?" to named people who can open this file.
    // They're notified with a link to the file; their comments are the answers; listening is recorded (?heard).
    if (input.ask && space.id !== 'me') {
      const [members, status] = [await currentMembers(), await loadStatus()];
      const canOpen = (u) =>
        u !== user.username &&
        members.has(u) &&
        spacesFor({ username: u, admin: cfg.admins.includes(u) }, cfg, status).some((s) => s.id === space.id);
      const to = [...new Set((Array.isArray(input.ask.to) ? input.ask.to : []).map(String))].filter(canOpen).slice(0, 20);
      if (!to.length) fail(400, 'Pick at least one person who can open this file');
      c.ask = { to, due: input.ask.due ? dateOrNull(input.ask.due) : null, heard: {} };
    }
    thread.comments.push(c);
    await mkdir(join(DATA, 'comments'), { recursive: true });
    await saveJson(file, thread);
    emit('comment', { space: space.id, path, comment: c }, (u) => audience(u));
    if (space.id !== 'me') logActivity(user, 'commented on', { space: space.id, spaceName: space.name, path, text: text.slice(0, 120), t });
    const parts = path.split('/');
    for (const u of c.ask?.to || [])
      await notify(
        u,
        `${user.username} asks for your ears on ${parts[parts.length - 1]}${c.ask.due ? ` (by ${c.ask.due})` : ''}: "${text.slice(0, 140)}"`,
        {
          open: { space: space.id, dir: parts.slice(0, -1), name: parts[parts.length - 1] },
        },
      );
    return json(res, c);
  }
  if (req.method === 'DELETE') {
    const c = thread.comments.find((x) => x.id === q.get('id')) || fail(404, 'No such comment');
    if (c.user !== user.username && !user.admin) fail(403, 'You can only delete your own comments');
    thread.comments = thread.comments.filter((x) => x.id !== c.id);
    await saveJson(file, thread);
    emit('uncomment', { space: space.id, path, id: c.id }, (u) => audience(u));
    return json(res, { ok: true });
  }
  fail(405, 'Not allowed');
}

// ── /api/video: the quick video editor's renders ──
// The editor (in the browser) sends: a clip and an optional song from the drives, the part to use, a format, how the
// clip fills it, a look, and its captions already drawn as transparent PNGs (so they match the preview exactly).
// ffmpeg renders an MP4 into the chosen folder, one render at a time, and the editor of it gets a notification.
// Only fixed filter snippets and checked numbers go into the ffmpeg command; nothing typed by a person does.
const VIDEO_FORMATS = { '9:16': [1080, 1920], '4:5': [1080, 1350], '1:1': [1080, 1080], '16:9': [1920, 1080] };
const VIDEO_IN = { '.mp4': 'mov', '.m4v': 'mov', '.mov': 'mov', '.webm': 'matroska' };
const VIDEO_LOOKS = {
  none: 'null',
  lux: 'eq=contrast=1.12:saturation=1.5,unsharp=7:7:1.0,colorbalance=rs=0.06:gs=0.02:bs=-0.08:rm=0.05:bm=-0.07,vignette=PI/4',
  faded: "curves=all='0/0.12 1/0.93',eq=saturation=0.9,colorbalance=rh=0.05:bh=-0.05",
  bw: 'hue=s=0,eq=contrast=1.3',
  cold: "colorbalance=rs=-0.1:bs=0.14:rm=-0.08:bm=0.1,eq=contrast=0.88:saturation=0.6,curves=all='0/0.1 1/0.9',noise=alls=6:allf=t",
  tungsten: 'eq=brightness=-0.06:saturation=0.75:gamma=0.85,colorbalance=rs=0.15:gs=0.02:bs=-0.2:rm=0.12:bm=-0.15,vignette=PI/3.2',
  club: 'colorbalance=rs=0.04:gs=-0.08:bs=0.16,eq=contrast=1.15:saturation=1.2,vignette=PI/4',
  film: "curves=all='0/0.08 1/0.95',eq=saturation=0.8,colorbalance=rh=0.06:bh=-0.06,noise=alls=12:allf=t",
  vhs: 'rgbashift=rh=-4:bh=4,eq=contrast=0.85:saturation=1.3,gblur=sigma=0.8,noise=alls=8:allf=t',
};
// "4:3 picture" / "Widescreen bars": the largest box of that shape that fits the frame, in even pixels (as the editor)
const videoBox = (W, H, aspect) => {
  const w = Math.min(W, H * aspect);
  return [2 * Math.round(w / 2), 2 * Math.round(w / aspect / 2)];
};
// ── Lyric timing: a speech model on this PC (Whisper, run locally, nothing leaves the server) hears when each word
// of the song is sung. Pasted lyrics are lined up with what it heard, so a misheard word still gets the right time.
let asr = null; // the model, loading or loaded (downloaded once into data/models)
let asrError = '';
let asrSince = 0; // when the current load started, so a load that stalls (a dropped download) is started over
let wordsQueue = Promise.resolve();
// What the job being worked on is doing right now, for the editor's status line ("Downloading the letter model: 40%")
let wordsNow = null;
const stage = (text) => wordsNow && (wordsNow.stage = text);
/** A model download's progress callback for transformers.js: the bytes of every file it fetches, as one percentage. */
function downloading(what) {
  const files = new Map();
  return (p) => {
    if (p.status !== 'progress' || !p.total) return;
    files.set(p.file, [p.loaded, p.total]);
    const [got, all] = [...files.values()].reduce(([a, b], [x, y]) => [a + x, b + y], [0, 0]);
    stage(`Downloading the ${what} (first time only): ${Math.floor((100 * got) / all)}%`);
  };
}
// small hears lyrics far better than base (fewer wrong words, tighter word times); base is the fallback if small won't load
const WHISPER = process.env.SK_WHISPER_MODEL || 'onnx-community/whisper-small_timestamped';
const WHISPER_FALLBACK = 'onnx-community/whisper-base_timestamped';
const WHISPER_LANGUAGE = process.env.SK_WHISPER_LANGUAGE || 'english'; // set, so a quiet or sung intro isn't heard as another language
const plainWord = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** When each lyric word is sung: lyric words matched in order to the heard words (longest common run), the
 * unmatched ones placed evenly between their matched neighbours. Null if almost nothing matched. */
function alignLyrics(lyrics, heard, duration) {
  const a = lyrics.map(plainWord);
  const b = heard.map((h) => plainWord(h.w));
  const L = Array.from({ length: a.length + 1 }, () => new Int32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) L[i][j] = a[i] && a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const times = new Array(a.length).fill(null);
  for (let i = 0, j = 0; i < a.length && j < b.length;)
    if (a[i] && a[i] === b[j] && L[i][j] === L[i + 1][j + 1] + 1) times[i++] = heard[j++].t;
    else if (L[i + 1][j] >= L[i][j + 1]) i++;
    else j++;
  const known = times.map((t, i) => (t === null ? -1 : i)).filter((i) => i >= 0);
  if (known.length < Math.max(2, a.length * 0.2)) return null;
  const first = known[0];
  const last = known[known.length - 1];
  // before the first and after the last heard word: a word every 0.3 s, and none at all past the clip's ends (a
  // whole song's lyrics pasted for a short clip)
  for (let i = 0; i < first; i++) times[i] = times[first] - (first - i) * 0.3 >= 0 ? times[first] - (first - i) * 0.3 : null;
  for (let i = last + 1; i < a.length; i++) times[i] = times[last] + (i - last) * 0.3 <= duration ? times[last] + (i - last) * 0.3 : null;
  for (let k = 0; k + 1 < known.length; k++) {
    const [p, q] = [known[k], known[k + 1]];
    for (let i = p + 1; i < q; i++) times[i] = times[p] + ((times[q] - times[p]) * (i - p)) / (q - p);
  }
  return { times: times.map((t) => (t === null ? null : Math.round(t * 100) / 100)), known };
}

/** The speech model, loading it the first time (or after a stalled load); a 503 while it isn't ready. */
async function listener() {
  if (asr && asrSince && Date.now() - asrSince > 10 * 60e3) {
    console.error('Lyric listener: the load stalled for 10 minutes, starting it over');
    asr = null;
  }
  if (!asr) {
    asrError = '';
    const began = Date.now();
    asrSince = began;
    console.log(`Lyric listener: loading ${WHISPER}`);
    const load = import('@huggingface/transformers')
      .then(({ pipeline, env }) => {
        env.cacheDir = join(DATA, 'models');
        return pipeline('automatic-speech-recognition', WHISPER, { progress_callback: downloading('lyric listener') }).catch((e) => {
          if (WHISPER === WHISPER_FALLBACK) throw e;
          console.error(`Lyric listener: ${WHISPER} failed to load (${e.message}), using ${WHISPER_FALLBACK}`);
          return pipeline('automatic-speech-recognition', WHISPER_FALLBACK, { progress_callback: downloading('lyric listener') });
        });
      })
      .then((m) => {
        if (asr === load) asrSince = 0;
        console.log(`Lyric listener: ready in ${Math.round((Date.now() - began) / 1000)} s`);
        return m;
      })
      .catch((e) => {
        console.error('Lyric listener failed to load:', e);
        if (asr === load) {
          asr = null; // a stale load that gave up doesn't undo the newer one
          asrError = String(e.message || e).slice(0, 200);
        }
        throw e;
      });
    asr = load;
    load.catch(() => {}); // a failed load is reported on the next try, not as an unhandled rejection
  }
  // From the files already on this PC the model is ready in seconds, so wait a little before saying "not yet"
  const model = await Promise.race([asr.catch(() => null), new Promise((r) => setTimeout(r, 20e3, null))]);
  if (!model)
    fail(503, asrError || 'The lyric listener is getting ready (the first time it downloads its model, a few minutes). Try again shortly.');
  return model;
}

// The tests' stand-in for the model: SK_FAKE_WORDS is [{ w, t }] over the whole audio; each window gets the words inside it
let fakeAt = 0;
const fakeListener = () => (pcm) => {
  const len = pcm.length / 16000;
  const words = JSON.parse(process.env.SK_FAKE_WORDS).filter((h) => h.t >= fakeAt && h.t < fakeAt + len);
  return { chunks: words.map((h) => ({ text: ' ' + h.w, timestamp: [h.t - fakeAt, h.t - fakeAt + 0.2] })) };
};

/** Whisper stuck in a loop: the same short phrase over and over (text that zips far smaller than speech does, as
 * OpenAI's check, set higher so a chorus sung four times
 * in a row is kept), or more words a second than anyone sings. */
const zipRatio = (words) => {
  const text = words.join(' ').toLowerCase();
  return text.length / deflateRawSync(Buffer.from(text)).length;
};
function looped(words, seconds, limit = () => 4) {
  if (words.length < 8) return false;
  return zipRatio(words.map((h) => h.w)) > limit(words.length) || words.length / Math.max(seconds, 1) > 6;
}
/** How repetitive the song's own lyrics get, over as many words as a window heard: a chorus that really is one
 * line eight times in a row isn't a loop, so the check allows that much and a bit more. */
function loopLimit(lyrics) {
  const seen = new Map();
  return (n) => {
    if (!seen.has(n)) {
      let most = 0;
      for (let i = 0; i + 8 <= lyrics.length; i += 3) most = Math.max(most, zipRatio(lyrics.slice(i, i + n)));
      seen.set(n, Math.max(4, most + 1));
    }
    return seen.get(n);
  };
}

const WINDOW = 20; // seconds heard at a time: a loop can't run on for long
const OVERLAP = 2; // heard twice where windows meet, so a word on the line isn't cut in half

/** Every word heard, with its time: window by window, a window that loops heard again more loosely, and dropped
 * if it still loops. */
async function hear(pcm, vocal, limit = () => 4) {
  const model = process.env.SK_FAKE_WORDS ? fakeListener() : await listener();
  const rate = 16000;
  const total = pcm.length / rate;
  const loudness = (a) => Math.sqrt(a.reduce((n, x) => n + x * x, 0) / Math.max(a.length, 1));
  const overall = loudness(pcm);
  const heard = [];
  let dropped = 0;
  for (let at = 0; at < total; at += WINDOW) {
    const end = Math.min(total, at + WINDOW + OVERLAP);
    const part = pcm.subarray(Math.floor(at * rate), Math.floor(end * rate));
    // with the vocal on its own, a stretch with next to no voice is an instrumental: nothing to hear (Whisper
    // would make words up there)
    if (vocal && loudness(part) < overall * 0.05) continue; // 5%: the cleaner split leaves quiet lines above it
    const listen = async (loose) => {
      fakeAt = at;
      const out = await model(part, {
        return_timestamps: 'word',
        language: WHISPER_LANGUAGE,
        task: 'transcribe',
        ...(loose ? { do_sample: true, temperature: 0.5, top_k: 20 } : {}),
      });
      return (out.chunks || [])
        .filter((c) => c.text.trim())
        .map((c) => ({ w: c.text.trim(), t: Math.round((at + (c.timestamp[0] ?? 0)) * 100) / 100 }))
        .filter((h) => h.t >= at && (h.t < at + WINDOW || end >= total) && h.t <= end); // the overlap belongs to the next window
    };
    let words = await listen(false);
    if (looped(words, end - at, limit)) {
      words = await listen(true);
      if (looped(words, end - at, limit)) {
        console.error(`Lyric listener: ${at}-${Math.round(end)} s kept looping, left out`);
        words = [];
        dropped++;
      }
    }
    heard.push(...words);
  }
  return { heard, dropped };
}

// ── Lining up pasted lyrics with the sound (forced alignment): a letter-by-letter speech model (wav2vec2, run on
// this PC) scores every letter at every 20 ms, and the lyrics are laid along that in order. It can't invent or
// skip words, and lands each word within about a tenth of a second. Whisper still finds which lines are sung.
// MMS-300m forced aligner (Meta, trained for exactly this; CC-BY-NC-4.0, non-commercial), 8-bit (about 340 MB);
// the smaller wav2vec2-base (read audiobooks) if it won't load
const ALIGN_MODEL = process.env.SK_ALIGN_MODEL || 'onnx-community/mms-300m-1130-forced-aligner-ONNX';
const ALIGN_FALLBACK = 'Xenova/wav2vec2-base-960h';
let alignLoad = null;
let alignFailed = 0;

/** { vocab, run(pcm, at) -> { logp, T, V, step } }, or null when it won't load (then Whisper's times are used). */
function aligner() {
  if (process.env.SK_ALIGNER === 'off') return null;
  if (process.env.SK_FAKE_WORDS) return fakeAligner();
  if (!alignLoad && Date.now() - alignFailed > 10 * 60e3) {
    console.log(`Lyric aligner: loading ${ALIGN_MODEL}`);
    alignLoad = import('@huggingface/transformers')
      .then(async ({ AutoModelForCTC, AutoTokenizer, Tensor, env }) => {
        env.cacheDir = join(DATA, 'models');
        const load = (name, dtype) =>
          Promise.all([
            AutoModelForCTC.from_pretrained(name, { dtype, progress_callback: downloading('letter model') }),
            AutoTokenizer.from_pretrained(name),
          ]);
        const [model, tokenizer] = await load(ALIGN_MODEL, process.env.SK_ALIGN_DTYPE || 'q8')
          .catch((e) => {
            console.error(`Lyric aligner: ${ALIGN_MODEL} 8-bit failed to load (${e.message}), trying full size`);
            return load(ALIGN_MODEL, 'fp32');
          })
          .catch((e) => {
            if (ALIGN_MODEL === ALIGN_FALLBACK) throw e;
            console.error(`Lyric aligner: ${ALIGN_MODEL} failed to load (${e.message}), using ${ALIGN_FALLBACK}`);
            return load(ALIGN_FALLBACK, 'fp32');
          });
        const v = tokenizer.get_vocab();
        const vocab = v instanceof Map ? v : new Map(Object.entries(v));
        console.log('Lyric aligner: ready');
        return {
          vocab,
          async run(pcm) {
            const rows = [];
            let V = 0;
            const PIECE = 20 * 16000; // the model's attention grows with the square of the length: 20 s at a time
            for (let at = 0; at < pcm.length; at += PIECE) {
              const part = pcm.slice(at, at + PIECE);
              if (part.length < 1600) break; // under a tenth of a second: nothing to score
              const mean = part.reduce((n, x) => n + x, 0) / part.length;
              const sd = Math.sqrt(part.reduce((n, x) => n + (x - mean) ** 2, 0) / part.length) || 1;
              for (let i = 0; i < part.length; i++) part[i] = (part[i] - mean) / sd;
              const { logits } = await model({ input_values: new Tensor('float32', part, [1, part.length]) });
              const [, T, n] = logits.dims;
              V = n;
              const d = logits.data;
              for (let t = 0; t < T; t++) {
                const row = new Float32Array(d.buffer, d.byteOffset + t * V * 4, V).slice();
                let max = -Infinity;
                for (const x of row) max = Math.max(max, x);
                let sum = 0;
                for (const x of row) sum += Math.exp(x - max);
                const log = max + Math.log(sum);
                for (let k = 0; k < V; k++) row[k] -= log;
                rows.push(row);
              }
            }
            const logp = new Float32Array(rows.length * V);
            rows.forEach((r, t) => logp.set(r, t * V));
            return { logp, T: rows.length, V, step: 320 / 16000 };
          },
        };
      })
      .catch((e) => {
        console.error(`Lyric aligner unavailable (${e.message}), using the listener's times`);
        alignLoad = null;
        alignFailed = Date.now();
        return null;
      });
  }
  return alignLoad;
}

// The tests' stand-in: every SK_FAKE_WORDS word spelled out a letter every 40 ms from its time, sung 0.05 s
// later than the listener heard it (so a test can tell whose times came back)
const FAKE_VOCAB = new Map(['<pad>', '|', ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ'"].map((c, i) => [c, i]));
const fakeAligner = () => ({
  vocab: FAKE_VOCAB,
  run(pcm, at) {
    const V = FAKE_VOCAB.size;
    const T = Math.floor(pcm.length / 320);
    const best = new Uint8Array(T); // blank everywhere but where a word is sung
    for (const h of JSON.parse(process.env.SK_FAKE_WORDS)) {
      let f = Math.round((h.t + 0.05 - at) * 50);
      for (const c of h.w.toUpperCase().replace(/[^A-Z']/g, '') + '|') {
        if (f >= 0 && f < T) best[f] = FAKE_VOCAB.get(c);
        f += 2; // a blank after each letter, as the real model gives between two of the same letter
      }
    }
    const logp = new Float32Array(T * V).fill(-10);
    for (let t = 0; t < T; t++) logp[t * V + best[t]] = 0;
    return { logp, T, V, step: 0.02 };
  },
});

/** Where each word starts, in frames: the words' letters (a word gap between words) laid along the letter scores
 * by the most likely path, blanks allowed between any two letters. The path may start at any word and end after
 * any word (a clip holds only part of a song's lyrics); words it doesn't reach are null. Null if it can't fit. */
function ctcAlign({ logp, T, V }, words, vocab) {
  const blank = vocab.get('<blank>') ?? vocab.get('<pad>') ?? 0; // MMS has both; its blank is <blank>
  const gap = vocab.get('|'); // wav2vec2's word gap (MMS has none)
  const lower = vocab.has('a'); // MMS spells in lowercase, wav2vec2 in capitals
  const tokens = [];
  const wordAt = []; // index in tokens of each word's first letter, or -1 for a word with no letters
  const wordEnd = [];
  words.forEach((w, i) => {
    const letters = [...(lower ? w.toLowerCase() : w.toUpperCase())].map((c) => vocab.get(c)).filter((id) => id !== undefined);
    if (i && gap !== undefined && letters.length && tokens.length) tokens.push(gap);
    wordAt.push(letters.length ? tokens.length : -1);
    tokens.push(...letters);
    if (letters.length) wordEnd.push(tokens.length - 1);
  });
  const L = tokens.length;
  const S = 2 * L + 1; // blank, letter, blank, letter, ..., blank
  if (!L || T * S > 60e6) return null;
  const label = (s) => (s % 2 ? tokens[(s - 1) >> 1] : blank);
  let prev = new Float32Array(S).fill(-Infinity);
  let cur = new Float32Array(S);
  const back = new Uint8Array(T * S); // 0 stayed, 1 came from the state before, 2 skipped a blank
  for (const k of wordAt) if (k >= 0) [prev[2 * k], prev[2 * k + 1]] = [logp[blank], logp[label(2 * k + 1)]]; // start at any word
  for (let t = 1; t < T; t++) {
    const row = t * V;
    for (let s = 0; s < S; s++) {
      let best = prev[s];
      let from = 0;
      if (s > 0 && prev[s - 1] > best) [best, from] = [prev[s - 1], 1];
      if (s > 1 && s % 2 && tokens[(s - 1) >> 1] !== tokens[(s - 3) >> 1] && prev[s - 2] > best) [best, from] = [prev[s - 2], 2];
      cur[s] = best + logp[row + label(s)];
      back[t * S + s] = from;
    }
    [prev, cur] = [cur, prev];
  }
  let s = -1; // end after any word: on its last letter or the blank after it
  for (const e of wordEnd) for (const c of [2 * e + 1, 2 * e + 2]) if (s < 0 || prev[c] > prev[s]) s = c;
  if (s < 0 || !Number.isFinite(prev[s])) return null;
  const first = new Int32Array(L).fill(-1); // the first frame of each letter
  for (let t = T - 1; t >= 0; t--) {
    if (s % 2) first[(s - 1) >> 1] = t;
    s -= back[t * S + s];
  }
  return wordAt.map((k) => (k < 0 || first[k] < 0 ? null : first[k]));
}

/** Pasted lyrics laid on the clip's sound: the whole of them, or the part around what was heard when they're too
 * long for that; words not sung in the clip get no time. Null to keep the listener's times. */
async function tighten(lyrics, lined, heard, pcm) {
  const model = await aligner();
  if (!model) return null;
  const em = await model.run(pcm, 0);
  let from = 0;
  let starts = ctcAlign(em, lyrics, model.vocab);
  if (!starts && lined) {
    from = Math.max(0, lined.known[0] - 60);
    starts = ctcAlign(em, lyrics.slice(from, lined.known[lined.known.length - 1] + 61), model.vocab);
  }
  if (!starts) return null;
  const out = new Array(lyrics.length).fill(null);
  starts.forEach((f, i) => f !== null && (out[from + i] = Math.round(f * em.step * 100) / 100));
  const sung = out.map((t, i) => (t === null ? -1 : i)).filter((i) => i >= 0);
  if (!sung.length) return null;
  for (let i = sung[0] + 1; i < sung[sung.length - 1]; i++) out[i] ??= out[i - 1]; // a word with no letters, like "&"
  if (!heard) return out; // lyrics only: no listener to check against
  // a check against the listener: most words it heard should have the same word placed near them. (A chorus sung
  // several times can land on any of its copies in the lyrics; the words are the same either way.)
  const placed = sung.map((i) => ({ w: plainWord(lyrics[i]), t: out[i] }));
  const near = heard.filter((h) => placed.some((p) => p.w === plainWord(h.w) && Math.abs(p.t - h.t) < 1.5)).length;
  if (near < heard.length * 0.4) {
    console.error(`Lyric aligner: only ${near} of ${heard.length} heard words line up, using the listener's times`);
    return null;
  }
  return out;
}

/** A stretch of a song or clip as raw samples (interleaved when stereo). */
function decode(song, at, duration, rate, channels, fromClip) {
  return new Promise((done, bad) => {
    const ff = spawn(
      ffmpegPath,
      [
        '-nostdin',
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-ss',
        String(at),
        '-t',
        String(duration),
        '-f',
        song.fmt,
        '-i',
        song.abs,
      ].concat(['-vn', '-ac', String(channels), '-ar', String(rate), '-f', 'f32le', 'pipe:1']),
      { windowsHide: true },
    );
    const parts = [];
    ff.stdout.on('data', (d) => parts.push(d));
    ff.on('error', bad);
    ff.on('close', (c) => {
      if (c) return bad(new Error(fromClip ? "Couldn't read the clip's sound (does it have any?)" : "Couldn't read the song"));
      const buf = Buffer.concat(parts);
      done(new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length - (buf.length % 4))));
    });
  });
}

// ── Vocal splitter: the singing pulled out of the beat (run on this PC, nothing leaves the server) before the
// listener hears it. UVR MDX-Net Voc_FT, a model made for vocals (cleaner than Spleeter: less beat bleeding
// through, so quiet lines survive), falling back to Spleeter when it can't be fetched or won't start.
// SK_SPLITTER=off turns it off, SK_SPLITTER=spleeter keeps Spleeter; SK_SPLITTER_DIR is a folder with vocals.onnx
// and accompaniment.onnx (Spleeter) to use instead of the downloaded ones.
const SPLITTER_URL = 'https://huggingface.co/csukuangfj/sherpa-onnx-spleeter-2stems-fp16/resolve/main/';
const UVR_MODEL = 'UVR-MDX-NET-Voc_FT.onnx'; // its own stem (stems[0]) is the vocal: Inst models would be the beat
const UVR_URLS = [
  `https://github.com/k2-fsa/sherpa-onnx/releases/download/source-separation-models/${UVR_MODEL}`,
  `https://huggingface.co/k2-fsa/sherpa-onnx-models/resolve/main/source-separation-models/${UVR_MODEL}`,
];
let splitterLoad = null;
let splitterFailed = 0; // when it last failed to start, so every press doesn't try the download again
let splitterKind = 'none'; // which one is running: its vocals are cached apart

async function fetchTo(path, urls, what) {
  let last;
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60e3) });
      if (!res.ok) throw new Error(`download failed (${res.status})`);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(path + '.part'));
      return await rename(path + '.part', path);
    } catch (e) {
      last = e;
      console.error(`${what}: ${url} failed (${e.message})`);
    }
  }
  throw last;
}

/** [kind, ...model paths] for the splitter, downloading the models the first time. */
async function splitterFiles(kind) {
  if (process.env.SK_SPLITTER_DIR)
    return ['spleeter', join(process.env.SK_SPLITTER_DIR, 'vocals.onnx'), join(process.env.SK_SPLITTER_DIR, 'accompaniment.onnx')];
  if (kind === 'uvr') {
    const dir = join(DATA, 'models', 'uvr');
    await mkdir(dir, { recursive: true });
    const path = join(dir, UVR_MODEL);
    if (!existsSync(path)) {
      console.log(`Vocal splitter: downloading ${UVR_MODEL} (about 64 MB)`);
      stage('Downloading the vocal splitter (first time only, about 64 MB)');
      await fetchTo(path, UVR_URLS, 'Vocal splitter');
    }
    return ['uvr', path];
  }
  const dir = join(DATA, 'models', 'spleeter-2stems-fp16');
  await mkdir(dir, { recursive: true });
  const files = [];
  for (const stem of ['vocals', 'accompaniment']) {
    const path = join(dir, `${stem}.fp16.onnx`);
    files.push(path);
    if (existsSync(path)) continue;
    console.log(`Vocal splitter: downloading ${stem}.fp16.onnx (about 19 MB)`);
    stage('Downloading the vocal splitter (first time only, about 38 MB)');
    await fetchTo(path, [SPLITTER_URL + `${stem}.fp16.onnx`], 'Vocal splitter');
  }
  return ['spleeter', ...files];
}

/** A splitter process for these models, once it has loaded them. */
function startSplitter(args) {
  return new Promise((ready, bad) => {
    const worker = fork(fileURLToPath(new URL('./splitter-worker.mjs', import.meta.url)), args, {
      serialization: 'advanced', // the samples go across as typed arrays, not JSON
      windowsHide: true,
    });
    worker.once('message', () => ready(worker)); // its first message: the model is loaded
    worker.on('exit', (code) => {
      if (splitterLoad && code) console.error(`Vocal splitter stopped (exit ${code})`);
      splitterLoad = null;
      bad(new Error(`the splitter stopped (exit ${code})`));
    });
    worker.on('error', (e) => console.error('Vocal splitter:', e.message));
    worker.unref();
    worker.channel?.unref();
  });
}

/** The splitter's process, started the first time; null when it's off or won't start (then the full mix is heard). */
function splitter() {
  if (process.env.SK_SPLITTER === 'off' || (process.env.SK_FAKE_WORDS && !process.env.SK_SPLITTER_DIR)) return null;
  if (!splitterLoad && Date.now() - splitterFailed > 10 * 60e3) {
    const tryKind = async (kind) => {
      const args = await splitterFiles(kind);
      const w = await startSplitter(args);
      splitterKind = args[0];
      console.log(`Vocal splitter: ready (${args[0]})`);
      return w;
    };
    splitterLoad = (process.env.SK_SPLITTER === 'spleeter' ? tryKind('spleeter') : tryKind('uvr'))
      .catch((e) => {
        if (process.env.SK_SPLITTER === 'spleeter' || process.env.SK_SPLITTER_DIR) throw e;
        console.error(`Vocal splitter: UVR unavailable (${e.message}), using Spleeter`);
        return tryKind('spleeter');
      })
      .catch((e) => {
        console.error(`Vocal splitter unavailable (${e.message}), listening to the full mix`);
        splitterLoad = null;
        splitterFailed = Date.now();
        return null;
      });
  }
  return splitterLoad;
}

let splitSeq = 0;
function splitVocal(worker, left, right) {
  const id = ++splitSeq;
  return new Promise((ok, bad) => {
    const gone = () => bad(new Error('the splitter stopped'));
    const on = (m) => {
      if (m.id !== id) return;
      worker.off('message', on).off('exit', gone);
      if (m.error) bad(new Error(m.error));
      else ok(m.vocal);
    };
    worker.on('message', on).once('exit', gone);
    worker.send({ id, left, right });
  });
}

/** A file's fingerprint from its size and its first and last megabyte: the same song keeps it when it's moved,
 * renamed or copied, without reading a whole video. */
async function fingerprint(abs) {
  const f = await open(abs, 'r');
  try {
    const { size } = await f.stat();
    const buf = Buffer.alloc(Math.min(size, 2 ** 20));
    const hash = createHash('sha1').update(String(size));
    await f.read(buf, 0, buf.length, 0);
    hash.update(buf);
    await f.read(buf, 0, buf.length, Math.max(0, size - buf.length));
    return hash.update(buf).digest('hex');
  } finally {
    await f.close();
  }
}

const WHOLE_MAX = 15 * 60; // seconds: a file longer than this is split a stretch at a time instead
const SPLIT_PIECE = 60; // seconds decoded and split at a time

/** The whole file's vocal (16 kHz mono, raw samples) in the cache, split once per song: moving "Clip from" or the
 * edit's length only reads a different part of it. Null for a file too long to split whole. */
async function wholeVocal(worker, song, fromClip) {
  // per splitter: a cleaner one's vocal isn't mixed up with the old one's
  const out = join(await cacheDir(), `${await fingerprint(song.abs)}${splitterKind === 'spleeter' ? '' : '.' + splitterKind}.vocal`);
  if (existsSync(out)) return out;
  await mkdir(dirname(out), { recursive: true });
  const part = `${out}.${process.pid}.part`;
  await writeFile(part, '');
  const began = Date.now();
  try {
    for (let at = 0; ; at += SPLIT_PIECE) {
      if (at >= WHOLE_MAX) return null;
      stage(`Pulling the vocal out of the beat (once per song): ${Math.floor(at / 60)} min done`);
      const both = await decode(song, at, SPLIT_PIECE, 44100, 2, fromClip);
      const n = both.length >> 1;
      if (!n) break;
      const left = new Float32Array(n);
      const right = new Float32Array(n);
      for (let i = 0; i < n; i++) [left[i], right[i]] = [both[2 * i], both[2 * i + 1]];
      const full = n >= SPLIT_PIECE * 44100;
      // every piece but the last is exactly a minute long, so a time in the file lands on the same sample
      const vocal = await splitVocal(worker, left, right);
      const exact = new Float32Array(full ? SPLIT_PIECE * 16000 : Math.round((n * 16000) / 44100));
      exact.set(vocal.subarray(0, exact.length));
      await appendFile(part, Buffer.from(exact.buffer));
      if (!full) break;
    }
    await rename(part, out);
    console.log(`Vocal splitter: ${basename(song.abs)} split in ${((Date.now() - began) / 1000).toFixed(1)} s`);
    return out;
  } finally {
    await rm(part, { force: true });
  }
}

/** What the listener hears, as 16 kHz mono: the vocal alone when the splitter runs (split once per song and kept),
 * else the full mix. */
async function soundFor(song, at, duration, fromClip) {
  const worker = await splitter();
  if (worker) {
    try {
      const whole = await wholeVocal(worker, song, fromClip);
      if (whole) {
        const f = await open(whole, 'r');
        try {
          const buf = Buffer.alloc(Math.round(duration * 16000) * 4);
          const { bytesRead } = await f.read(buf, 0, buf.length, Math.round(at * 16000) * 4);
          return { pcm: new Float32Array(buf.buffer, buf.byteOffset, bytesRead >> 2), vocal: true };
        } finally {
          await f.close();
        }
      }
      // too long to split whole: just this stretch
      stage('Pulling the vocal out of the beat');
      const both = await decode(song, at, duration, 44100, 2, fromClip);
      const left = new Float32Array(both.length >> 1);
      const right = new Float32Array(both.length >> 1);
      for (let i = 0; i < left.length; i++) [left[i], right[i]] = [both[2 * i], both[2 * i + 1]];
      return { pcm: await splitVocal(worker, left, right), vocal: true };
    } catch (e) {
      if (/Couldn't read/.test(e.message)) throw e;
      console.error(`Vocal splitter: couldn't split (${e.message}), listening to the full mix`);
    }
  }
  return { pcm: await decode(song, at, duration, 16000, 1, fromClip), vocal: false };
}

async function songWords(file, input) {
  // the added song, or else the clip's own sound (someone talking or singing on camera)
  const fromClip = !input.song;
  const song = fromClip ? file(input.clip || fail(400, 'Pick a clip or add a song'), VIDEO_IN) : file(input.song, CLIP_FORMATS);
  if (!song.fmt) fail(400, fromClip ? 'Pick a video (MP4, MOV, M4V or WebM)' : 'Pick a song (WAV, AIFF, FLAC, MP3, M4A or OGG)');
  if (!(await stat(song.abs).catch(() => null))?.isFile()) fail(404, fromClip ? 'That video is gone' : 'That song is gone');
  const num = (v, min, max, name) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : fail(400, `Bad ${name}`);
  };
  const songAt = num((fromClip ? input.clipAt : input.songAt) ?? 0, 0, 36000, 'start');
  const duration = num(input.duration, 1, 180, 'length');
  const lyrics = String(input.lyrics || '')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .split(/\s+/)
    .filter((w) => w && w !== '/')
    .slice(0, 2000);
  const lyricsOnly = !!input.lyricsOnly && lyrics.length > 0;
  const job = wordsQueue.then(async () => {
    wordsNow = input.job || null;
    const { pcm, vocal } = await soundFor(song, songAt, duration, fromClip);
    if (lyricsOnly) {
      // straight onto the sound, letter by letter: no listening, so no check against what was heard
      stage('Lining your lyrics up with the vocal');
      const times = await tighten(lyrics, null, null, pcm);
      if (!times) fail(422, "Couldn't line the lyrics up with the sound. Check the song part, or tap the timing.");
      return { heard: [], times, aligned: true, lyricsOnly: true, dropped: 0, vocal };
    }
    stage('Listening for the words');
    const { heard: all, dropped } = await hear(pcm, vocal, lyrics.length ? loopLimit(lyrics) : undefined);
    const heard = all.filter((h) => h.t >= 0 && h.t <= duration);
    if (!heard.length)
      fail(
        422,
        dropped
          ? `It kept hearing the same line over and over (the beat throws it off), so nothing was kept. Tap the timing instead.`
          : `No words heard in that part of the ${fromClip ? 'clip' : 'song'}. Tap the timing instead.`,
      );
    if (!lyrics.length) return { heard, times: null, dropped, vocal };
    const lined = alignLyrics(lyrics, heard, duration);
    stage('Lining your lyrics up with the vocal');
    const tight = await tighten(lyrics, lined, heard, pcm).catch((e) => {
      console.error(`Lyric aligner: couldn't line them up (${e.message}), using the listener's times`);
      return null;
    });
    if (!tight && !lined)
      fail(
        422,
        `The words heard don't match the lyrics. Check the ${fromClip ? 'clip' : 'song'} part, or clear the lyrics to write down what is said.`,
      );
    return { heard, times: tight || lined.times, aligned: !!tight, dropped, vocal };
  });
  const done = job.finally(() => (wordsNow = null));
  wordsQueue = done.catch(() => {});
  return done;
}

const videoJobs = new Map(); // id -> job (until the server restarts)
// Rendering on the graphics card (NVIDIA, Intel or AMD) when this PC has one ffmpeg can use: several times faster
// than the processor. Tried once with a tiny test video; SK_VIDEO_ENCODER=libx264 keeps it on the processor.
const HW = Symbol('hw decode');
const ENCODERS = {
  h264_nvenc: ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '21', '-b:v', '0', '-pix_fmt', 'yuv420p'],
  h264_qsv: ['-c:v', 'h264_qsv', '-preset', 'faster', '-global_quality', '21', '-pix_fmt', 'nv12'],
  h264_amf: ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '22', '-pix_fmt', 'yuv420p'],
  libx264: ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20'],
};
let encoderPick = null;
const videoEncoder = () =>
  (encoderPick ??= (async () => {
    const want = process.env.SK_VIDEO_ENCODER;
    for (const enc of want && ENCODERS[want] ? [want] : Object.keys(ENCODERS)) {
      if (enc === 'libx264') break;
      const args = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=640x360:d=0.5',
        ...ENCODERS[enc],
        '-f',
        'null',
        '-',
      ];
      const ok = await new Promise((done) => {
        const ff = spawn(ffmpegPath, args, { windowsHide: true, stdio: 'ignore' });
        const timer = setTimeout(() => ff.kill(), 15_000);
        ff.on('error', () => done(false));
        ff.on('close', (c) => (clearTimeout(timer), done(c === 0)));
      });
      if (ok) {
        console.log(`video render: using ${enc}`);
        return enc;
      }
    }
    return 'libx264';
  })());
// Listening to a whole video can outlast a web request (Cloudflare gives up at 100 s), so it runs as a job the editor checks on
const wordsJobs = new Map(); // id -> { by, at, done, result?, status?, error? }
const pendingWords = (res, job) => {
  res.writeHead(202, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ job: job.id, pending: true, stage: job.stage || 'Waiting for the one before it to finish' }));
};
let videoQueue = Promise.resolve();
// A long lyric video has hundreds of caption pictures: more than one request can carry, so they come in a few
// requests first, and the render names the upload
const captionUploads = new Map(); // id -> { by, at, pngs: Buffer[] }
const pngOf = (data) => {
  const png = Buffer.from(String(data || '').replace(/^data:image\/png;base64,/, ''), 'base64');
  if (png.length > 3e6 || png.length < 24 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
    fail(400, 'Captions must be PNG pictures');
  return png;
};

async function videoApi(req, res, url) {
  const cfg = await loadConfig();
  const user = await currentUser(req, url, cfg);
  const [, , , what] = url.pathname.split('/');
  if (req.method === 'GET' && !what)
    return json(
      res,
      [...videoJobs.values()]
        .filter((j) => j.by === user.username)
        .slice(-40)
        .reverse(),
    );
  if (req.method === 'GET' && what === 'words') {
    const job = wordsJobs.get(url.pathname.split('/')[4] || '');
    if (!job || job.by !== user.username) fail(404, 'No such listening job');
    if (!job.done) return pendingWords(res, job);
    if (job.error) fail(job.status, job.error);
    return json(res, job.result);
  }
  if (req.method === 'POST' && what === 'captions') {
    const id = url.searchParams.get('upload') || '';
    if (!/^[\w-]{8,40}$/.test(id)) fail(400, 'Bad caption upload');
    for (const [k, u] of captionUploads) if (Date.now() - u.at > 3.6e6) captionUploads.delete(k); // an hour to render
    let up = captionUploads.get(id);
    if (up && up.by !== user.username) fail(403, 'Not your caption upload');
    let pics;
    try {
      pics = JSON.parse((await body(req, 40e6)) || '{}').pngs;
    } catch {
      fail(400, 'Bad JSON');
    }
    if (!Array.isArray(pics)) fail(400, 'Send the caption pictures');
    const pngs = pics.map(pngOf);
    if (!up) captionUploads.set(id, (up = { by: user.username, at: Date.now(), pngs: [] }));
    up.pngs.push(...pngs);
    if (up.pngs.length > 600) {
      captionUploads.delete(id);
      fail(400, 'Too many caption changes for one video (600 at most)');
    }
    return json(res, { count: up.pngs.length });
  }
  // Each video's edit (lyrics, caption timings, look, song...) saved for everyone who can see the clip, so reopening
  // it on any device brings it back: data/video-drafts/<sha1 of space/path>.json
  if (what === 'draft' && (req.method === 'GET' || req.method === 'PUT')) {
    const input = req.method === 'PUT' ? await jsonBody(req) : null;
    const ref = input ? input.clip : { space: url.searchParams.get('space'), path: url.searchParams.get('path') };
    const space = spacesFor(user, cfg, await loadStatus()).find((s) => s.id === String(ref?.space || '')) || fail(404, 'No such space');
    if (RANK[space.rights] < RANK.view) fail(403, `You can't see ${space.name}`);
    locateIn(space, String(ref.path || '')); // the path is safe and not in a sealed folder
    const file = `video-drafts/${createHash('sha1').update(`${space.id}/${ref.path}`).digest('hex')}.json`;
    if (!input) return json(res, await readJson(file, null));
    const draft = input.draft && typeof input.draft === 'object' ? input.draft : fail(400, 'Nothing to save');
    if (JSON.stringify(draft).length > 300_000) fail(413, 'That edit is too big to save');
    await mkdir(join(DATA, 'video-drafts'), { recursive: true });
    const saved = { draft, by: user.username, updated: new Date().toISOString() };
    await saveJson(file, saved);
    return json(res, saved);
  }
  if (!(req.method === 'POST' && (what === 'render' || what === 'words'))) fail(404, 'Unknown video action');

  // captions can come as pictures: a bigger request than usual
  const raw = await body(req, 40e6);
  let input;
  try {
    input = JSON.parse(raw || '{}');
  } catch {
    fail(400, 'Bad JSON');
  }
  const spaces = spacesFor(user, cfg, await loadStatus());
  const file = (ref, kinds, level = 'view') => {
    const space = spaces.find((s) => s.id === String(ref?.space || '')) || fail(404, 'No such space');
    if (!space.online) fail(503, 'Drive offline');
    if (RANK[space.rights] < RANK[level]) fail(403, `You need ${level} rights in ${space.name}`);
    const { abs } = locateIn(space, ref.path);
    const fmt = kinds[extname(abs).toLowerCase()];
    return { space, abs, fmt };
  };
  if (what === 'words') {
    for (const [id, j] of wordsJobs) if (Date.now() - j.at > 3.6e6) wordsJobs.delete(id); // an hour to collect a result
    const job = { id: randomUUID(), by: user.username, at: Date.now(), done: false };
    wordsJobs.set(job.id, job);
    const run = songWords(file, { ...input, job }).then(
      (r) => Object.assign(job, { done: true, result: r }),
      (e) => Object.assign(job, { done: true, status: e.status || 500, error: e.status ? e.message : "Couldn't listen to it" }),
    );
    // short ones answer straight away; long ones answer with the job to check on
    await Promise.race([run, new Promise((r) => setTimeout(r, 25e3))]);
    if (!job.done) return pendingWords(res, job);
    if (job.error) fail(job.status, job.error);
    return json(res, job.result);
  }
  const clip = file(input.clip, VIDEO_IN);
  if (!clip.fmt) fail(400, 'Pick a video (MP4, MOV, M4V or WebM)');
  if (!(await stat(clip.abs).catch(() => null))?.isFile()) fail(404, 'That video is gone');
  const song = input.song ? file(input.song, CLIP_FORMATS) : null;
  if (song && !song.fmt) fail(400, 'Pick a song (WAV, AIFF, FLAC, MP3, M4A or OGG)');
  if (song && !(await stat(song.abs).catch(() => null))?.isFile()) fail(404, 'That song is gone');
  const num = (v, min, max, name) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 1000) / 1000 : fail(400, `Bad ${name}`);
  };
  const start = num(input.start ?? 0, 0, 36000, 'start');
  const duration = num(input.duration, 1, 180, 'length (up to 3 minutes)');
  const songAt = song ? num(input.songAt ?? 0, 0, 36000, 'song start') : 0;
  // Beat cuts: the edit is a run of pieces from several clips (each from a point, for a length) that add up to it.
  // Without them it is one piece of the one clip.
  let pieces = [{ src: clip, from: start, len: duration }];
  if (Array.isArray(input.segments) && input.segments.length) {
    if (input.segments.length > 200) fail(400, 'Too many cuts (200 at most)');
    const seen = new Map();
    pieces = [];
    for (const g of input.segments) {
      const key = `${g?.clip?.space}/${g?.clip?.path}`;
      if (!seen.has(key)) {
        const f = file(g.clip, VIDEO_IN);
        if (!f.fmt) fail(400, 'Every cut needs a video (MP4, MOV, M4V or WebM)');
        if (!(await stat(f.abs).catch(() => null))?.isFile()) fail(404, 'One of the clips is gone');
        seen.set(key, f);
      }
      pieces.push({ src: seen.get(key), from: num(g.from, 0, 36000, 'cut start'), len: num(g.len, 0.05, 180, 'cut length') });
    }
    if (Math.abs(pieces.reduce((a, g) => a + g.len, 0) - duration) > 0.1) fail(400, "The cuts don't add up to the length");
  }
  const [W, H] = own(VIDEO_FORMATS, input.format) || fail(400, 'Pick a format');
  const fit = ['crop', 'fit', 'stretch', 'duo', 'film', 'scope'].includes(input.fit)
    ? input.fit
    : fail(400, 'Pick how the clip fills the frame');
  const look = own(VIDEO_LOOKS, input.look) || fail(400, 'Pick a look');
  // captions: a run of pictures in time order, each covering a stretch where nothing on screen changes
  let lastTo = 0;
  const upload = input.upload ? captionUploads.get(String(input.upload)) : null;
  if (input.upload && upload?.by !== user.username) fail(400, 'The caption pictures are gone (over an hour old): render again');
  const captions = (Array.isArray(input.captions) ? input.captions : []).slice(0, 600).map((c) => {
    // the picture itself, or its number in the upload sent before
    const png = upload ? upload.pngs[Number(c?.n)] || fail(400, 'A caption picture is missing') : pngOf(c?.png);
    const from = num(c.start, lastTo, duration, 'caption start (captions must be in order, not overlapping)');
    // a picture of just the words, with where it goes on the frame (older editors send the whole frame)
    const at = c.x === undefined ? null : [Math.round(num(c.x, 0, W, 'caption x')), Math.round(num(c.y, 0, H, 'caption y'))];
    // the picture's size from its PNG header: it has to sit inside the frame
    if (at && (at[0] + png.readUInt32BE(16) > W || at[1] + png.readUInt32BE(20) > H)) fail(400, 'A caption picture goes off the frame');
    return { png, at, from, to: (lastTo = num(c.end, from, duration, 'caption end')) };
  });
  if (upload) captionUploads.delete(String(input.upload));
  // Where it goes: a folder you can add to, named after the clip unless you say otherwise
  const out = file({ space: input.out?.space, path: input.out?.dir ?? '' }, { '': true }, 'upload');
  if (!(await stat(out.abs).catch(() => null))?.isDirectory()) fail(404, 'That folder is gone');
  // a batch's versions go together in a new folder inside it
  const sub = String(input.out?.folder || '')
    .slice(0, 120)
    .split('/')
    .filter(Boolean)
    .slice(0, 2)
    .map((x) => safeName(x));
  if (sub.length) {
    out.abs = join(out.abs, ...sub);
    if (!existsSync(out.abs)) {
      await mkdir(out.abs, { recursive: true });
      await setOwner(out.space, out.abs, user);
    }
  }
  const from = input.from && !input.batch ? fileRef(input.from) : null; // the project clip this is an edit of
  const name = freeName(
    out.abs,
    `${safeName(
      String(input.name || basename(clip.abs, extname(clip.abs)) + ' edit')
        .replace(/\.mp4$/i, '')
        .slice(0, 100),
    )}.mp4`,
  );
  // a batch of versions queues up to 24 at once; single renders 3
  const most = input.batch ? 24 : 3;
  if ([...videoJobs.values()].filter((j) => j.by === user.username && ['Waiting', 'Rendering'].includes(j.status)).length >= most)
    fail(429, `You already have ${most} videos rendering. Wait for one to finish.`);

  const outDir = relative(resolve(out.space.root), out.abs).split(sep).filter(Boolean);
  const job = {
    id: randomUUID().slice(0, 10),
    by: user.username,
    name,
    status: 'Waiting',
    pct: 0,
    error: null,
    space: out.space.id,
    path: [...outDir, name].join('/'), // where the video lands, for the batch's keep wall
    batch: /^[\w-]{1,20}$/.test(String(input.batch || '')) ? String(input.batch) : null,
  };
  videoJobs.set(job.id, job);
  videoQueue = videoQueue.then(async () => {
    job.status = 'Rendering';
    const tmp = await mkdtemp(join(os.tmpdir(), 'sk-render-'));
    const part = join(out.abs, `.sk-render-${job.id}.mp4`);
    try {
      // The captions become one picture track: a concat list of the pictures and how long each shows, with a
      // see-through picture for the gaps between them
      if (captions.length) {
        await sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
          .png()
          .toFile(join(tmp, 'gap.png'));
        const list = ['ffconcat version 1.0'];
        let at = 0;
        for (const [i, c] of captions.entries()) {
          if (c.at)
            await sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
              .composite([{ input: c.png, left: c.at[0], top: c.at[1] }])
              .png({ compressionLevel: 1 })
              .toFile(join(tmp, `c${i}.png`));
          else await writeFile(join(tmp, `c${i}.png`), c.png);
          if (c.from > at) list.push('file gap.png', `duration ${(c.from - at).toFixed(3)}`);
          list.push(`file c${i}.png`, `duration ${(c.to - c.from).toFixed(3)}`);
          at = c.to;
        }
        list.push('file gap.png', `duration ${Math.max(0.1, duration - at).toFixed(3)}`, 'file gap.png'); // the last entry needs repeating
        await writeFile(join(tmp, 'captions.txt'), list.join('\n'));
      }
      const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', '-protocol_whitelist', 'file'];
      // HW: where the graphics card may decode the clip (a phone's 4K HEVC is most of the work)
      for (const g of pieces) args.push(HW, '-ss', String(g.from), '-t', String(g.len), '-f', g.src.fmt, '-i', g.src.abs);
      if (song) args.push('-ss', String(songAt), '-t', String(duration), '-f', song.fmt, '-i', song.abs);
      if (captions.length) args.push('-f', 'concat', '-i', join(tmp, 'captions.txt'));
      const songIn = pieces.length;
      const capsIn = pieces.length + (song ? 1 : 0);
      const [bw, bh] = fit === 'film' || fit === 'scope' ? videoBox(W, H, fit === 'film' ? 4 / 3 : 2.39) : [W, H];
      const fitChain =
        fit === 'film' || fit === 'scope'
          ? `scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`
          : fit === 'crop'
            ? `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`
            : fit === 'fit'
              ? `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black`
              : fit === 'stretch'
                ? `scale=${W}:${H}`
                : `scale=${W / 2}:${H},setsar=1,split[dA][dB];[dA][dB]hstack=inputs=2`; // the "stretch duo"
      // each piece fills the frame the same way and is cut to its exact length, then they play one after another
      const graph = pieces.map(
        (g, i) =>
          `[${i}:v]fps=30,${fitChain.replace(/\[d([AB])\]/g, `[d$1${i}]`)},setsar=1,trim=duration=${g.len},setpts=PTS-STARTPTS[p${i}]`,
      );
      graph.push(`${pieces.map((_, i) => `[p${i}]`).join('')}concat=n=${pieces.length}:v=1:a=0,${look}[v0]`);
      if (captions.length) graph.push(`[v0][${capsIn}:v]overlay=0:0:eof_action=pass[v1]`);
      graph.push(`[v${captions.length ? 1 : 0}]format=yuv420p[vout]`);
      args.push('-filter_complex', graph.join(';'), '-map', '[vout]');
      if (song) args.push('-map', `${songIn}:a:0`);
      else if (pieces.length === 1) args.push('-map', '0:a:0?');
      args.push('-af', `afade=t=out:st=${Math.max(0, duration - 1)}:d=1`);
      args.push('-t', String(duration), '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-f', 'mp4', '-y', part);
      const run = (enc) =>
        new Promise((done) => {
          const full = [...args.slice(0, -1), ...ENCODERS[enc], args[args.length - 1]].flatMap((a) =>
            a !== HW ? [a] : enc === 'libx264' ? [] : ['-hwaccel', 'auto'],
          );
          const ff = spawn(ffmpegPath, full, { windowsHide: true });
          const timer = setTimeout(() => ff.kill(), 15 * 60_000);
          let err = '';
          ff.stderr.on('data', (d) => (err = (err + d).slice(-400)));
          ff.stdout.on('data', (d) => {
            const us = Number(String(d).match(/out_time_us=(\d+)/)?.[1]);
            if (us) job.pct = Math.min(99, Math.floor(us / 1e4 / duration));
          });
          ff.on('error', () => done(-1));
          ff.on('close', (c) => {
            clearTimeout(timer);
            if (c) job.error = err.trim().split('\n').pop()?.slice(0, 200) || null;
            done(c);
          });
        });
      // the graphics card first when this PC has one that works; anything wrong with it, the processor does it
      const enc = await videoEncoder();
      let code = await run(enc);
      if (code !== 0 && enc !== 'libx264') {
        console.error(`video render: ${enc} failed (${job.error}), redoing it on the processor`);
        Object.assign(job, { pct: 0, error: null });
        code = await run('libx264');
      }
      if (code !== 0) throw new Error(job.error || "The render didn't finish");
      await rename(part, join(out.abs, name));
      forgetSizes();
      await setOwner(out.space, join(out.abs, name), user);
      Object.assign(job, { status: 'Done', pct: 100 });
      // an edit of a project's clip: a new Edited version on the project's footage, next to the clip
      if (from) await attachRender(out.space.id, job.path, from).catch(console.error);
      await notify(user.username, `Your video "${name}" is ready.`, { open: { space: out.space.id, dir: outDir, name } });
    } catch (e) {
      await rm(part, { force: true });
      Object.assign(job, { status: 'Failed', error: String(e.message || e).slice(0, 200) });
      await notify(user.username, `The video "${name}" didn't render: ${job.error}`, {}).catch(() => {});
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
  res.writeHead(202, { 'content-type': 'application/json' });
  return res.end(JSON.stringify(job));
}

// ── /api/mail: the mailing list (Resend) — data/mail.json ──
// Double opt-in: signing up sends a confirmation link; only confirmed people get mail. Every email has a one-click
// unsubscribe link (and List-Unsubscribe headers mail apps show as a button) and the postal address the law asks for;
// nothing sends until that address is set. Drips: day-N emails after someone confirms. Broadcasts: one email to all.
// Needs RESEND_API_KEY and MAIL_FROM ("Sanktuary <hello@sanktuary.studio>", a domain verified in Resend).
const RESEND = process.env.RESEND_API_URL || 'https://api.resend.com';
const mailReady = () => !!(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
let mailDb = null;
let mailSaved = Promise.resolve();
const loadMail = async () =>
  (mailDb ??= await readJson('mail.json', {
    subscribers: {},
    sequence: [],
    broadcasts: [],
    settings: {
      address: '',
      offerTitle: 'Free guides from Sanktuary',
      offerText: 'Mixing tips, release checklists and first looks at new music. Straight to your inbox, now and then.',
    },
  }));
const saveMail = () => (mailSaved = mailSaved.then(() => saveJson('mail.json', mailDb)).catch(console.error));
const mailTries = new Map(); // address -> { n, since }
const unsubSig = (id) => sign(`unsub:${id}`);
const mailEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A small page for the confirm / unsubscribe links (no scripts). */
function mailPage(res, title, body) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
  });
  res.end(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${mailEsc(title)}</title>` +
      `<body style="font:16px/1.5 Arial,sans-serif;background:#008080;margin:0;padding:40px 16px"><div style="max-width:460px;margin:auto;background:#c0c0c0;border:2px outset #fff;padding:20px">` +
      `<h1 style="font-size:20px;margin:0 0 10px">${mailEsc(title)}</h1>${body}<p><a href="/">Go to Sanktuary</a></p></div>`,
  );
}

/** One email through Resend: plain text plus a simple HTML copy, with the unsubscribe link and the postal address. */
async function sendMail(sub, subject, text, origin) {
  const settings = (await loadMail()).settings;
  // No subscriber id = a one-to-one email (an artist's welcome), not list mail: no unsubscribe footer
  const unsub = sub.id && `${origin}/api/mail/unsubscribe?id=${sub.id}&sig=${unsubSig(sub.id)}`;
  const body = String(text).replace(/\{name\}/g, sub.name || 'there');
  const foot = unsub ? `\n\n—\nYou get this because you signed up at ${origin}.\nUnsubscribe: ${unsub}\n${settings.address}` : '';
  const html =
    `<div style="font:15px/1.55 Arial,sans-serif;color:#111;max-width:560px">${mailEsc(body).replace(/\n/g, '<br>')}` +
    (unsub
      ? `<p style="color:#777;font-size:12px;margin-top:28px">You get this because you signed up at ${mailEsc(origin)}.<br>` +
        `<a href="${mailEsc(unsub)}">Unsubscribe</a> · ${mailEsc(settings.address)}</p>`
      : '') +
    `</div>`;
  const r = await fetch(`${RESEND}/emails`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      from: process.env.MAIL_FROM,
      to: [sub.email],
      subject: String(subject)
        .replace(/[\r\n]+/g, ' ')
        .slice(0, 150),
      text: body + foot,
      html,
      ...(sub.replyTo ? { reply_to: sub.replyTo } : {}),
      headers: unsub ? { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {},
    }),
  });
  if (!r.ok) throw new Error(`Resend refused the email (${r.status})`);
}

/** Sends due drip emails (each step only to people who reach it after the step existed), paced for Resend's limits. */
let mailRunning = false;
async function mailDrips(origin) {
  if (mailRunning || !mailReady()) return;
  const db = await loadMail();
  if (!db.settings.address) return;
  mailRunning = true;
  try {
    let n = 0;
    for (const sub of Object.values(db.subscribers)) {
      if (sub.status !== 'confirmed') continue;
      for (const step of [...db.sequence].sort((a, b) => a.day - b.day)) {
        const due = Date.parse(sub.confirmed) + step.day * 864e5;
        if (sub.sent?.[step.id] || due > Date.now() || due < Date.parse(step.created) - 864e5) continue;
        if (n++ >= 100) return; // the rest go next hour
        (sub.sent ??= {})[step.id] = new Date().toISOString();
        saveMail();
        await sendMail(sub, step.subject, step.body, origin).catch((e) => console.error('drip', e.message));
        await new Promise((r) => setTimeout(r, 550));
      }
    }
  } finally {
    mailRunning = false;
  }
}
setInterval(() => mailDrips(SITE_ORIGINS[0] || 'https://sanktuary.studio').catch(console.error), 3.6e6).unref();

async function mailApi(req, res, url) {
  const [, , , what, id] = url.pathname.split('/');
  const db = await loadMail();
  const q = url.searchParams;
  const origin = siteOrigin(req);
  if (req.method === 'GET' && !what) return json(res, { open: mailReady(), title: db.settings.offerTitle, text: db.settings.offerText });

  if (req.method === 'POST' && what === 'subscribe') {
    // Visitors: 5 tries an hour per address, a honeypot, a real-looking email and a ticked consent box
    const ip = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
    const t = mailTries.get(ip);
    const tries = t && Date.now() - t.since < 60 * 60_000 ? t : { n: 0, since: Date.now() };
    if (tries.n >= 5) fail(429, 'Too many tries. Try again in an hour.');
    if (mailTries.size > 5000) for (const [k, x] of mailTries) if (Date.now() - x.since > 60 * 60_000) mailTries.delete(k);
    mailTries.set(ip, { ...tries, n: tries.n + 1 });
    const input = await jsonBody(req);
    const done = () => json(res, { ok: true }); // the same answer whether or not they were already on the list
    if (input.website) return done();
    if (!mailReady()) fail(503, 'The mailing list opens soon.');
    const email = String(input.email || '')
      .trim()
      .toLowerCase()
      .slice(0, 200);
    if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) fail(400, 'That email address looks wrong');
    if (input.consent !== true) fail(400, 'Tick the box to say we can email you');
    let sub = Object.values(db.subscribers).find((s) => s.email === email);
    if (sub?.status === 'confirmed') return done();
    if (sub && sub.status === 'pending' && Date.now() - Date.parse(sub.asked || 0) < 10 * 60_000) return done();
    sub ??= { id: randomUUID().slice(0, 12), email, created: new Date().toISOString() };
    Object.assign(sub, {
      name: String(input.name || '')
        .trim()
        .slice(0, 60),
      source: String(input.source || 'site').slice(0, 40),
      status: 'pending',
      token: randomBytes(24).toString('base64url'),
      asked: new Date().toISOString(),
      consent: new Date().toISOString(), // when they ticked the box (kept as the record of consent)
    });
    db.subscribers[sub.id] = sub;
    saveMail();
    await sendMail(
      sub,
      'Confirm you want Sanktuary emails',
      `Hi {name},\n\nConfirm your email to get ${db.settings.offerTitle.toLowerCase()}:\n${origin}/api/mail/confirm?token=${sub.token}\n\nIf this wasn't you, ignore this email and nothing happens.`,
      origin,
    ).catch((e) => console.error('confirm mail', e.message));
    return done();
  }
  if (req.method === 'GET' && what === 'confirm') {
    const sub = Object.values(db.subscribers).find((s) => s.token && s.token === q.get('token'));
    if (!sub) return mailPage(res, 'That link has expired', '<p>Sign up again on the site to get a fresh one.</p>');
    Object.assign(sub, { status: 'confirmed', confirmed: sub.confirmed || new Date().toISOString(), token: null });
    saveMail();
    mailDrips(origin).catch(console.error); // the welcome email goes now
    return mailPage(res, "You're in", '<p>Thanks for confirming. The first email is on its way.</p>');
  }
  if (what === 'unsubscribe') {
    // The link from every email: GET shows a button (link scanners never unsubscribe anyone), POST unsubscribes
    // (mail apps' one-click unsubscribe POSTs here too)
    const sub = own(db.subscribers, q.get('id') || '');
    const sig = String(q.get('sig') || '');
    const okSig =
      !!sub &&
      Buffer.byteLength(sig) === Buffer.byteLength(unsubSig(sub.id)) &&
      timingSafeEqual(Buffer.from(sig), Buffer.from(unsubSig(sub.id)));
    if (!okSig) return mailPage(res, 'That link is broken', '<p>Reply to any of our emails and we will take you off the list.</p>');
    if (req.method === 'POST') {
      req.resume();
      Object.assign(sub, { status: 'unsubscribed', unsub: new Date().toISOString() });
      saveMail();
      return mailPage(res, "You're unsubscribed", `<p>${mailEsc(sub.email)} won't get any more emails from us.</p>`);
    }
    return mailPage(
      res,
      'Unsubscribe?',
      `<p>Stop emails to ${mailEsc(sub.email)}?</p><form method="post"><button style="font:inherit;padding:6px 16px">Unsubscribe</button></form>`,
    );
  }

  // Admins: the list, the drip sequence, broadcasts and settings
  const user = await currentUser(req, url, await loadConfig());
  if (!user.admin) fail(403, 'Administrators only');
  if (req.method === 'GET' && what === 'admin') {
    const subs = Object.values(db.subscribers);
    return json(res, {
      configured: mailReady(),
      settings: db.settings,
      counts: Object.fromEntries(['confirmed', 'pending', 'unsubscribed'].map((s) => [s, subs.filter((x) => x.status === s).length])),
      subscribers: subs
        .map(({ id, email, name, status, source, created, confirmed }) => ({ id, email, name, status, source, created, confirmed }))
        .sort((a, b) => b.created.localeCompare(a.created)),
      sequence: [...db.sequence].sort((a, b) => a.day - b.day),
      broadcasts: db.broadcasts.slice(-20).reverse(),
    });
  }
  if (req.method === 'PATCH' && what === 'settings') {
    const input = await jsonBody(req);
    for (const [k, max] of Object.entries({ address: 300, offerTitle: 80, offerText: 400 }))
      if (input[k] !== undefined) db.settings[k] = String(input[k] ?? '').slice(0, max);
    saveMail();
    return json(res, db.settings);
  }
  if (req.method === 'PUT' && what === 'sequence') {
    const input = await jsonBody(req);
    const steps = (Array.isArray(input.sequence) ? input.sequence : []).slice(0, 20).map((s) => {
      const old = s?.id && db.sequence.find((x) => x.id === s.id);
      const day = Math.floor(Number(s?.day));
      if (!(day >= 0 && day <= 365)) fail(400, 'Days go from 0 to 365');
      const subject =
        String(s?.subject || '')
          .replace(/[\r\n]+/g, ' ')
          .trim()
          .slice(0, 150) || fail(400, 'Every email needs a subject');
      return {
        id: old?.id || randomUUID().slice(0, 8),
        day,
        subject,
        body: String(s?.body || '').slice(0, 10000),
        created: old?.created || new Date().toISOString(),
      };
    });
    db.sequence = steps;
    saveMail();
    return json(res, steps);
  }
  if (req.method === 'POST' && what === 'broadcast') {
    const input = await jsonBody(req);
    if (!mailReady()) fail(503, 'Email isn’t set up on the server yet (RESEND_API_KEY / MAIL_FROM)');
    if (!db.settings.address) fail(400, 'Add the postal address first (the law asks for it in every email)');
    const subject =
      String(input.subject || '')
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .slice(0, 150) || fail(400, 'Give it a subject');
    const text = String(input.body || '').slice(0, 20000) || fail(400, 'Write something');
    if (input.testTo) {
      const to = String(input.testTo).trim().toLowerCase();
      if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(to)) fail(400, 'That test address looks wrong');
      await sendMail({ id: 'test', email: to, name: user.username }, `[Test] ${subject}`, text, origin);
      return json(res, { test: true });
    }
    const to = Object.values(db.subscribers).filter((s) => s.status === 'confirmed');
    const b = { id: randomUUID().slice(0, 8), subject, by: user.username, at: new Date().toISOString(), to: to.length, sent: 0, failed: 0 };
    db.broadcasts.push(b);
    saveMail();
    (async () => {
      for (const sub of to) {
        if (sub.status !== 'confirmed') continue; // unsubscribed while it was going out
        await sendMail(sub, subject, text, origin).then(
          () => b.sent++,
          () => b.failed++,
        );
        saveMail();
        await new Promise((r) => setTimeout(r, 550));
      }
      await notify(user.username, `Email "${subject}" sent to ${b.sent} people${b.failed ? ` (${b.failed} failed)` : ''}.`, {});
    })().catch(console.error);
    return json(res, b);
  }
  if (req.method === 'DELETE' && what === 'subscribers') {
    // Someone asked to be forgotten: removed completely (not just unsubscribed)
    own(db.subscribers, id || '') || fail(404, 'No such subscriber');
    delete db.subscribers[id];
    saveMail();
    return json(res, { ok: true });
  }
  fail(404, 'Unknown mail action');
}

// ── /api/youtube: post videos from the drives straight to the Sanktuary YouTube channel ──
// An admin connects the channel once (Google's own consent screen); the server keeps only the refresh token, in
// data/youtube.json, and never sends it to a browser. Uploads stream from the drive to YouTube in the background and
// the admin gets a notification with the link; with a release, the video goes on its public page.
// Needs GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET (Google Cloud > YouTube Data API v3 > OAuth client, web app,
// redirect URI https://sanktuary.studio/api/youtube/callback). The URLs can be pointed elsewhere for tests.
const GOOGLE_AUTH = process.env.GOOGLE_AUTH_URL || 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const YT_API = process.env.YOUTUBE_API_URL || 'https://www.googleapis.com/youtube/v3';
const YT_UPLOAD = process.env.YOUTUBE_UPLOAD_URL || 'https://www.googleapis.com/upload/youtube/v3/videos';
const ytReady = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const ytStates = new Map(); // one-time state for the consent screen -> { user, exp }
const ytJobs = new Map(); // upload id -> progress (kept until the server restarts)
const YT_VIDEO = new Set(['.mp4', '.m4v', '.mov', '.webm']);

/** The 11-character id from a YouTube link (or a bare id), else null. */
function youtubeId(v) {
  const s = String(v || '').trim();
  const m =
    s.match(/^[\w-]{11}$/) ||
    s.match(/^https:\/\/(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{11})(?:[?&#].*)?$/);
  return m ? m[1] || m[0] : null;
}

async function ytToken() {
  const saved = await readJson('youtube.json', null);
  if (!saved?.refresh_token) fail(409, 'Connect the YouTube channel first (Admin Panel > Front page)');
  const r = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: saved.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  const t = await r.json().catch(() => ({}));
  if (!r.ok || !t.access_token) fail(502, 'YouTube refused the saved connection: connect the channel again');
  return t.access_token;
}

async function youtubeApi(req, res, url) {
  const [, , , what] = url.pathname.split('/');
  const cfg = await loadConfig();
  if (what === 'callback') {
    // Google sends the admin back here with a one-time code: swap it for a refresh token and remember the channel
    const q = url.searchParams;
    const st = ytStates.get(q.get('state') || '');
    ytStates.delete(q.get('state') || '');
    const user = await currentUser(req, url, cfg).catch(() => null);
    const back = (ok) => (res.writeHead(303, { location: `/?youtube=${ok ? 'connected' : 'failed'}` }), res.end());
    if (!st || st.exp < Date.now() || !user || user.username !== st.user || !user.admin || !q.get('code')) return back(false);
    const r = await fetch(GOOGLE_TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: q.get('code'),
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${siteOrigin(req)}/api/youtube/callback`,
        grant_type: 'authorization_code',
      }),
    }).catch(() => null);
    const t = r?.ok ? await r.json().catch(() => ({})) : {};
    if (!t.refresh_token || !t.access_token) return back(false);
    const ch = await fetch(`${YT_API}/channels?part=snippet&mine=true`, { headers: { authorization: `Bearer ${t.access_token}` } })
      .then((x) => (x.ok ? x.json() : {}))
      .catch(() => ({}));
    const c = ch.items?.[0];
    await saveJson('youtube.json', {
      refresh_token: t.refresh_token,
      channel: c ? { id: String(c.id).slice(0, 40), title: String(c.snippet?.title || '').slice(0, 100) } : null,
      by: user.username,
      at: new Date().toISOString(),
    });
    return back(true);
  }
  const user = await currentUser(req, url, cfg);
  if (!user.admin) fail(403, 'Only admins post to the YouTube channel');
  if (req.method === 'GET' && !what) {
    const saved = await readJson('youtube.json', null);
    return json(res, {
      configured: ytReady(),
      connected: !!saved?.refresh_token,
      channel: saved?.channel || null,
      jobs: [...ytJobs.values()]
        .filter((j) => j.by === user.username)
        .slice(-10)
        .reverse(),
    });
  }
  if (req.method === 'GET' && what === 'connect') {
    if (!ytReady()) fail(503, 'YouTube isn’t set up on the server yet (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)');
    const state = randomBytes(24).toString('base64url');
    for (const [k, v] of ytStates) if (v.exp < Date.now()) ytStates.delete(k);
    ytStates.set(state, { user: user.username, exp: Date.now() + 10 * 60_000 });
    const to = new URL(GOOGLE_AUTH);
    to.search = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      redirect_uri: `${siteOrigin(req)}/api/youtube/callback`,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
      access_type: 'offline',
      prompt: 'consent',
      state,
    }).toString();
    res.writeHead(302, { location: to.href });
    return res.end();
  }
  if (req.method === 'DELETE' && !what) {
    await rm(join(DATA, 'youtube.json'), { force: true });
    return json(res, { ok: true });
  }
  if (req.method === 'POST' && what === 'upload') {
    const input = await jsonBody(req);
    const space = spacesFor(user, cfg, await loadStatus()).find((s) => s.id === String(input.space || '')) || fail(404, 'No such space');
    if (!space.online) fail(503, 'Drive offline');
    const { abs } = locateIn(space, input.path);
    if (!YT_VIDEO.has(extname(abs).toLowerCase())) fail(400, 'Only videos (MP4, MOV, M4V, WebM) go to YouTube');
    const s = (await stat(abs).catch(() => null)) || fail(404, 'That file is gone');
    if (!s.isFile()) fail(400, 'Pick a video file');
    const title =
      String(input.title || basename(abs, extname(abs)))
        .replace(/[<>]/g, '')
        .trim()
        .slice(0, 100) || fail(400, 'Give it a title');
    const description = String(input.description || '')
      .replace(/[<>]/g, '')
      .slice(0, 4900);
    const privacy = ['private', 'unlisted', 'public'].includes(input.privacy) ? input.privacy : 'unlisted';
    const tdb = await loadTracks();
    const rel = input.release ? own(tdb.releases, String(input.release)) : null;
    if (input.release && (!rel || rel.deleted || !canSeeRelease(user, rel))) fail(404, 'No such release');
    const access = await ytToken(); // fails now (not in the background) if the channel isn't connected
    const job = {
      id: randomUUID().slice(0, 10),
      by: user.username,
      file: basename(abs),
      title,
      status: 'Uploading',
      pct: 0,
      url: null,
      error: null,
    };
    ytJobs.set(job.id, job);
    // ponytail: one straight upload; a dropped connection means starting again (YouTube supports resuming if needed)
    (async () => {
      const init = await fetch(`${YT_UPLOAD}?uploadType=resumable&part=snippet,status`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${access}`,
          'content-type': 'application/json; charset=UTF-8',
          'x-upload-content-type': 'video/*',
          'x-upload-content-length': String(s.size),
        },
        body: JSON.stringify({
          snippet: { title, description, categoryId: '10' }, // Music
          status: { privacyStatus: privacy, selfDeclaredMadeForKids: false },
        }),
      });
      const where = init.headers.get('location');
      if (!init.ok || !where) throw new Error(`YouTube refused the upload (${init.status})`);
      const file = createReadStream(abs, BIG_BUFFER);
      let sent = 0;
      file.on('data', (c) => (job.pct = Math.floor(((sent += c.length) / s.size) * 100)));
      const up = await fetch(where, {
        method: 'PUT',
        headers: { 'content-length': String(s.size), 'content-type': 'video/*' },
        body: Readable.toWeb(file),
        duplex: 'half',
      });
      const v = await up.json().catch(() => ({}));
      if (!up.ok || !v.id) throw new Error(`YouTube didn't accept the video (${up.status})`);
      Object.assign(job, { pct: 100, url: `https://youtu.be/${v.id}` });
      if (rel) {
        rel.videoId = v.id;
        saveTracks();
      }
      const text = `On YouTube (${privacy}): "${title}" ${job.url}${rel ? ` · now on the ${rel.title} page` : ''}`;
      await notify(user.username, text, {}).catch(console.error);
      job.status = 'Done'; // after the notification is written, so whoever sees "Done" also finds it
    })().catch(async (e) => {
      Object.assign(job, { status: 'Failed', error: String(e.message).slice(0, 200) });
      await notify(user.username, `YouTube upload of "${title}" failed: ${job.error}`, {}).catch(() => {});
    });
    res.writeHead(202, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(job));
  }
  fail(404, 'Unknown YouTube action');
}

const routes = [
  ['/healthz', healthz],
  ['/api/files/', files],
  ['/api/me', me],
  ['/api/notes', notesApi],
  ['/api/state', stateApi],
  ['/api/foundry', foundryApi],
  ['/api/admin/', admin],
  ['/api/boards', boardsApi],
  ['/api/logout', logout],
  ['/api/live', live],
  ['/api/chat', chat],
  ['/api/profiles', profiles],
  ['/api/comments', comments],
  ['/api/activity', activity],
  ['/api/projects', projectsApi],
  ['/api/links', linksApi],
  ['/api/push', pushApi],
  ['/api/tracks', tracksApi],
  ['/api/timeline', timelineApi],
  ['/api/locations', locationsApi],
  ['/api/tiles/', tilesApi],
  ['/api/opportunities', opportunitiesApi],
  ['/api/outreach', outreachApi],
  ['/api/verses', versesApi],
  ['/api/library', libraryApi],
  ['/api/youtube', youtubeApi],
  ['/api/mail', mailApi],
  ['/api/video', videoApi],
  ['/api/business', businessApi],
  ['/api/blog', blogApi],
  ['/api/public', publicApi],
  ['/api/raw/', rawApi],
  ['/apps/rapidraw', rawUi],
  ['/api/pools', poolsApi],
  ['/api/shop', shopApi],
  ['/api/stripe/webhook', stripeWebhook],
  ['/pool/', storePage],
  ['/shop', storePage],
  ['/welcome', welcomePage],
  ['/prints', welcomePage],
  ['/cities', blogPage],
  ['/blog', blogPage],
  ['/write', writePage],
  ['/story/', storyPage],
  ['/release/', htmlPage(RELEASE_PAGE)],
  ['/portfolios', portfoliosPage], // before /portfolio, which would match it too
  ['/portfolio', htmlPage(PORTFOLIO_PAGE)],
  ['/magazine', magazinePage],
  ['/console', consolePage],
  ['/lite', litePage],
  ['/api/pair', pairApi],
  ['/api/stories', storiesApi],
  ['/s/', publicShare],
  ['/sign/', signPage],
  ['/invoice/', invoicePage],
  ['/b/', publicBoard],
  // Normally the service worker answers the phone's "Share to Sanktuary"; if it wasn't running, say so instead of 404
  ['/share-target', (req, res) => (req.resume(), res.writeHead(303, { location: '/?share=missed' }).end())],
];

http
  .createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'same-origin');
    res.setHeader('x-frame-options', 'SAMEORIGIN');
    if (/https/.test(req.headers['cf-visitor'] || '')) res.setHeader('strict-transport-security', 'max-age=31536000');
    // Internet Explorer can't run any of the site's pages, so its visitors go to the script-free /lite instead
    if (isOldIE(req) && req.method === 'GET' && !/^\/(lite|api)(\/|$)/.test(url.pathname) && !url.pathname.includes('.')) {
      const to = /^\/(cities|blog)(\/|$)/.test(url.pathname)
        ? '/lite' + url.pathname.replace(/^\/blog/, '/cities')
        : url.pathname.startsWith('/magazine')
          ? '/lite/magazine'
          : '/lite';
      return res.writeHead(302, { location: to, 'cache-control': 'no-store' }).end();
    }
    const handler = routes.find(([prefix]) => url.pathname.startsWith(prefix))?.[1] || staticFile;
    // new Promise catches handlers that throw synchronously too (a plain function calling fail())
    new Promise((ok) => ok(handler(req, res, url))).catch((err) => {
      if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') return; // viewer closed/seeked a media stream
      if (err instanceof URIError) err = Object.assign(new Error('Bad address'), { status: 400 }); // malformed %-escapes
      const status = err.status || { EEXIST: 409, ENOENT: 404, ENOTEMPTY: 409 }[err.code] || 500;
      if (status === 500) console.error(err);
      if (!res.headersSent)
        send(res, status, status === 500 ? 'Server error' : err.status ? err.message : { 409: 'Already exists', 404: 'Not found' }[status]);
      else res.destroy();
    });
  })
  .listen(PORT, HOST, () => console.log(`${new Date().toISOString()} sanktuary-os on ${HOST}:${PORT}`));
