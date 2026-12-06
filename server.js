// Local Jellyfin library optimizer.
// Defaults to 127.0.0.1 and has no login: anyone who can open its port can change settings
// and replace media files. Docker sets OPTIMIZER_HOST=0.0.0.0 but publishes to host loopback only.
// ffmpeg/ffprobe are spawned with argument arrays (never a shell).
// Saved settings pass through applyConfig, which drops unknown fields and rejects unsafe values.
const fs = require('fs'), path = require('path'), http = require('http');
const os = require('os');
const { spawn, execFile } = require('child_process');
const {
  AUDIO, ENC, explainFfmpegError, buildArgs, shouldSkip, presetMismatches,
  presetIssues, durationOk, savingsPct, shouldKeep, requiredDiskBytes, audios, videos,
  isInside, isOptimizerTemp, applyConfig, API_KEY_MASK
} = require('./lib');

const DATA_DIR = path.resolve(process.env.OPTIMIZER_DATA_DIR || __dirname);
const LISTEN_HOST = process.env.OPTIMIZER_HOST || '127.0.0.1';
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '::1', ...String(process.env.OPTIMIZER_ALLOWED_HOSTS || '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean)]);
if (!['127.0.0.1', '0.0.0.0', '::1', '::'].includes(LISTEN_HOST)) {
  throw new Error('OPTIMIZER_HOST must be 127.0.0.1, 0.0.0.0, ::1, or ::');
}
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
const CFG = path.join(DATA_DIR, 'config.json'), STATE = path.join(DATA_DIR, 'state.json');
const UI_DIR = path.resolve(__dirname, 'ui');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml'
};
const VIDEO = /\.(mkv|mp4|m4v|avi|mov|wmv|ts|m2ts|webm|mpg|mpeg)$/i;
const TRASH = '.optimizer-trash', TMP = '.optimizing.tmp';
const JF_FFMPEG = 'C:\\Program Files\\Jellyfin\\Server\\ffmpeg.exe';
const MAX_BODY = 1 << 20;
const JOB_STATUS = new Set(['queued', 'running', 'done', 'failed', 'cancelled']);

const DEFAULTS = {
  port: 8099, jellyfinUrl: 'http://localhost:8096', apiKey: '',
  ffmpegPath: fs.existsSync(JF_FFMPEG) ? JF_FFMPEG : 'ffmpeg',
  minSavingsPct: 10, keepPresetConversions: true, minFreeGb: 5, trashDays: 7,
  concurrency: 1, scheduleStart: '', scheduleEnd: '', autoScan: false,
  libraries: {}, disabledLocations: [],
  presets: {
    'Balanced H.265': { encoder: 'libx265', quality: 26, speed: 'medium', audioCodec: 'aac', audioBitrate: '128k', audioChannels: 'keep', maxHeight: 0, container: 'mkv' },
    'Small H.265': { encoder: 'libx265', quality: 29, speed: 'slow', audioCodec: 'aac', audioBitrate: '128k', audioChannels: 'stereo', maxHeight: 1080, container: 'mkv' },
    'GPU quick': { encoder: 'hevc_nvenc', quality: 28, speed: 'p5', audioCodec: 'aac', audioBitrate: '128k', audioChannels: 'stereo', maxHeight: 0, container: 'mkv' },
  },
};

// Document policy is what blocks inline scripts and framing. JSON responses carry the same headers.
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
};

function readJsonFile(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw;
  } catch {
    return null;
  }
}

// Replace-via-rename so a crash mid-write cannot leave a half-written config or state file.
function writeJson(file, value, pretty) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

let cfg;
try {
  cfg = applyConfig(DEFAULTS, readJsonFile(CFG) || {});
} catch (e) {
  console.error('Config validation failed:', e.message);
  process.exit(1);
}

function loadState() {
  const s = readJsonFile(STATE) || {};
  return {
    jobs: Array.isArray(s.jobs) ? s.jobs : [],
    done: s.done && typeof s.done === 'object' && !Array.isArray(s.done) ? s.done : {},
    history: Array.isArray(s.history) ? s.history : [],
    saved: Number(s.saved) || 0,
    trash: Array.isArray(s.trash) ? s.trash : []
  };
}

const state = loadState();
const saveState = () => writeJson(STATE, state);
const saveCfg = () => writeJson(CFG, cfg, true);
// config.json holds the Jellyfin API key. Tighten an existing file left world-readable by an older run.
for (const f of [CFG, STATE]) { try { fs.chmodSync(f, 0o600); } catch {} }
// A job that was running when the process died is no longer running. Put it back on the queue.
state.jobs.forEach(j => {
  if (j.status === 'running') {
    j.status = 'queued';
    j.progress = 0;
  }
});

let paused = false, nextId = Date.now();
const logs = [];
const log = m => {
  const l = '[' + new Date().toTimeString().slice(0, 8) + '] ' + m;
  console.log(l);
  logs.push(l);
  if (logs.length > 300) logs.shift();
};
const name = f => path.basename(f);

function serveUiFile(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!rel || rel.includes('\0')) return false;
  const full = path.resolve(UI_DIR, rel);
  const ext = path.extname(full).toLowerCase();
  // Allow-list plus a resolved-path check: rejects ../ and unknown types such as uploaded HTML.
  if (!MIME[ext] || !isInside(UI_DIR, full)) return false;
  let real;
  try { real = fs.realpathSync(full); } catch { return false; }
  if (!isInside(UI_DIR, real) || !fs.statSync(real).isFile()) return false;
  res.writeHead(200, { ...SECURITY, 'Content-Type': MIME[ext], 'Cache-Control': 'no-store' });
  fs.createReadStream(real).pipe(res);
  return true;
}

// Jellyfin API. Redirects are refused so a poisoned base URL cannot bounce the server elsewhere.
async function jf(p, opt = {}) {
  const base = cfg.jellyfinUrl.replace(/\/$/, '');
  let r;
  try {
    r = await fetch(base + p, {
      ...opt,
      redirect: 'manual',
      signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', 'X-Emby-Token': cfg.apiKey, ...(opt.headers || {}) },
    });
  } catch (e) {
    const timedOut = e.name === 'TimeoutError' || e.name === 'AbortError';
    throw Object.assign(new Error(timedOut ? 'Jellyfin request timed out' : 'Jellyfin unreachable'), { status: 502 });
  }
  if (r.status >= 300 && r.status < 400) {
    throw Object.assign(new Error('Jellyfin redirected the request'), { status: 502 });
  }
  if (!r.ok) throw Object.assign(new Error('Jellyfin ' + r.status + ' on ' + p), { status: 502 });
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

const probeBin = () => {
  if (/ffmpeg(?:\.exe)?$/i.test(cfg.ffmpegPath)) {
    return cfg.ffmpegPath.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
  }
  return 'ffprobe';
};

const ffprobe = f => new Promise((res, rej) => execFile(
  probeBin(),
  ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f],
  { maxBuffer: 1 << 26, timeout: 120000, windowsHide: true },
  (e, out) => e ? rej(new Error(explainFfmpegError(e.message) || e.message)) : res(JSON.parse(out))
));

// Blank start or end means always allowed. A window that crosses midnight (22:00–06:00) is inclusive of the late side.
function inWindow() {
  const m = s => { const [h, mi] = s.split(':').map(Number); return h * 60 + mi; };
  if (!cfg.scheduleStart || !cfg.scheduleEnd) return true;
  const n = new Date().getHours() * 60 + new Date().getMinutes(), s = m(cfg.scheduleStart), e = m(cfg.scheduleEnd);
  return s <= e ? n >= s && n < e : n >= s || n < e;
}

const encoders = {};
let testing = false;
// A short lavfi encode proves the encoder exists in this ffmpeg build before a real file is queued.
const testEncoder = enc => new Promise(res => execFile(
  cfg.ffmpegPath,
  enc.startsWith('a:')
    ? ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'sine=d=0.2', '-vn', '-c:a', AUDIO[enc.slice(2)][1], '-f', 'null', '-']
    : ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=256x256:d=0.2:r=10', '-an', ...ENC[enc].args({}, '28'), '-f', 'null', '-'],
  { timeout: 30000, windowsHide: true },
  (e, out, err) => res(e
    ? { ok: false, reason: explainFfmpegError(err + ' ' + e.message, enc) || (String(err).trim().split('\n').pop() || e.message) }
    : { ok: true })
));

async function testEncoders() {
  if (testing) return;
  testing = true;
  try {
    for (const enc of [...Object.keys(ENC), ...Object.keys(AUDIO).map(a => 'a:' + a)]) {
      encoders[enc] = await testEncoder(enc);
      if (!encoders[enc].ok) log('encoder ' + enc + ' unavailable: ' + encoders[enc].reason);
    }
  } finally {
    testing = false;
    log('encoder test finished');
  }
}

let scanning = false, scanProgress = { checked: 0, queued: 0, skipped: 0 };
async function scan() {
  if (scanning) return { added: 0 };
  scanning = true;
  scanProgress = { checked: 0, queued: 0, skipped: 0 };
  try { return await scanInner(); } finally { scanning = false; }
}

// Walk a library root. Directory links are followed only while they stay inside the root; file links are ignored.
async function getAllFiles(dir, rootReal, prefix, seen) {
  let realDir;
  try { realDir = await fs.promises.realpath(dir); } catch { return []; }
  if (!isInside(rootReal, realDir) || seen.has(realDir)) return [];
  seen.add(realDir);
  const files = [];
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
  catch { return files; }
  for (const entry of entries) {
    if (entry.name === TRASH) continue;
    const full = path.join(dir, entry.name);
    const relPath = path.join(prefix, entry.name);
    const descend = entry.isDirectory() || entry.isSymbolicLink();
    if (descend) {
      // File symlinks are not followed: replacing one would rewrite the link, not a library file.
      if (entry.isSymbolicLink()) {
        let st;
        try { st = await fs.promises.stat(full); } catch { continue; }
        if (!st.isDirectory()) continue;
      }
      const nested = await getAllFiles(full, rootReal, relPath, seen);
      for (const item of nested) files.push(item);
    } else files.push(relPath);
  }
  return files;
}

// Queue files whose saved fingerprint (size, mtime, preset, settings) does not match this preset.
async function scanInner() {
  const libs = await jf('/Library/VirtualFolders');
  const queued = new Set(state.jobs.map(j => j.path));
  const busy = new Set([...running.keys()].map(id => state.jobs.find(j => j.id === id)?.tmp).filter(Boolean));
  let added = 0;
  for (const l of libs) {
    const preset = cfg.libraries[l.ItemId];
    if (!preset || !cfg.presets[preset]) continue;
    const settings = JSON.stringify(cfg.presets[preset]);
    for (const root of l.Locations || []) {
      if ((cfg.disabledLocations || []).includes(root)) continue;
      let rootReal;
      try { rootReal = await fs.promises.realpath(root); }
      catch (e) { log('scan error ' + root + ': ' + e.message); continue; }
      let rels = [];
      try { rels = await getAllFiles(root, rootReal, '', new Set()); }
      catch (e) { log('scan error ' + root + ': ' + e.message); continue; }
      for (const rel of rels) {
        const f = path.join(root, rel);
        if (isOptimizerTemp(rel)) {
          if (!busy.has(f)) await fs.promises.rm(f, { force: true });
          continue;
        }
        if (!VIDEO.test(rel) || queued.has(f)) continue;
        let st;
        try { st = await fs.promises.stat(f); } catch { continue; }
        const d = state.done[f];
        if (d && d.size === st.size && d.mtimeMs === st.mtimeMs && d.preset === preset && d.settings === settings) continue;
        scanProgress.checked++;
        let analysis = [];
        try {
          const probe = await ffprobe(f), p = cfg.presets[preset];
          if (shouldSkip(probe, p, f)) {
            state.done[f] = { size: st.size, mtimeMs: st.mtimeMs, preset, settings, result: 'skipped' };
            scanProgress.skipped++;
            continue;
          }
          analysis = presetIssues(probe, p, f);
        } catch (e) {
          analysis = ['analysis failed'];
          log('analysis failed ' + f + ': ' + e.message);
        }
        state.jobs.push({ id: nextId++, path: f, root, preset, analysis, status: 'queued', progress: 0, note: '' });
        queued.add(f);
        scanProgress.queued++;
        added++;
      }
    }
  }
  saveState();
  log('scan: checked ' + scanProgress.checked + ', queued ' + added + ', already matched ' + scanProgress.skipped);
  return { added, skipped: scanProgress.skipped };
}

// Progress lines come from ffmpeg -progress pipe:1. stderr is kept only for the failure reason.
function transcode(j, args, dur) {
  return new Promise((res, rej) => {
    const c = spawn(cfg.ffmpegPath, args, { windowsHide: true });
    const entry = running.get(j.id);
    if (entry) entry.child = c;
    try { os.setPriority(c.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    let err = '', buf = '';
    c.stdout.on('data', d => {
      const lines = (buf + d).split('\n');
      buf = lines.pop();
      for (const l of lines) {
        const m = /^out_time_us=(\d+)/.exec(l);
        if (m && dur) {
          j.progress = Math.min(99, Math.round(m[1] / 1e6 / dur * 100));
          if (j.progress >= (j.logged || 0) + 10) {
            j.logged = j.progress - j.progress % 10;
            log(name(j.path) + ': ' + j.progress + '%');
          }
        }
      }
    });
    c.stderr.on('data', d => { err = (err + d).slice(-2000); });
    c.on('error', e => rej(new Error(explainFfmpegError(e.message) || e.message)));
    c.on('close', code => {
      if (j.cancelled) return rej(new Error('cancelled'));
      if (code === 0) return res();
      const raw = err.trim().split('\n').slice(-3).join(' | ') || 'ffmpeg exit ' + code;
      const why = explainFfmpegError(err, cfg.presets[j.preset]?.encoder);
      rej(new Error(why ? why + ' [ffmpeg: ' + raw + ']' : raw));
    });
  });
}

// Write a temp file beside the original, verify it, then swap. The original is renamed into trash first
// so a failed final rename can be undone by moving it back.
async function runJob(j) {
  const p = cfg.presets[j.preset];
  if (!p) throw new Error('preset missing: ' + j.preset);
  const minSavingsPct = Number(cfg.minSavingsPct);
  const st0 = fs.statSync(j.path);
  j.originalBytes = st0.size;
  let disk;
  try { disk = fs.statfsSync(path.dirname(j.path)); }
  catch (e) { throw new Error('could not check free disk space: ' + e.message); }
  const freeBytes = disk.bavail * disk.bsize, neededBytes = requiredDiskBytes(st0.size, cfg.minFreeGb);
  if (freeBytes < neededBytes) {
    throw new Error('not enough free space: ' + (freeBytes / 1e9).toFixed(1) + ' GB available; ' + (neededBytes / 1e9).toFixed(1) + ' GB required (input plus reserve)');
  }
  const done = (result, extra = {}) => {
    state.done[extra.path || j.path] = {
      size: extra.size ?? st0.size,
      mtimeMs: extra.mtimeMs ?? st0.mtimeMs,
      preset: j.preset,
      settings: JSON.stringify(p),
      result
    };
    j.note = result;
  };
  const probe = await ffprobe(j.path);
  const requiredChanges = presetMismatches(probe, p, j.path);
  if (shouldSkip(probe, p, j.path)) return done('skipped');
  const dur = parseFloat(probe.format.duration);
  const ext = p.container === 'mp4' ? '.mp4' : '.mkv';
  const base = j.path.replace(/\.[^.\\/]+$/, '');
  j.tmp = base + TMP + ext;
  try {
    await transcode(j, ['-y', '-hide_banner', '-nostdin', '-progress', 'pipe:1', '-nostats', '-i', j.path, ...buildArgs(p, probe), j.tmp], dur);
    const out = await ffprobe(j.tmp);
    if (!durationOk(dur, parseFloat(out.format.duration)) || !videos(out).length || audios(out).length !== audios(probe).length) {
      throw new Error('verification failed (duration or stream count mismatch)');
    }
    const outputMismatches = presetMismatches(out, p, j.tmp);
    if (outputMismatches.length) throw new Error('verification failed (wrong ' + outputMismatches.join(', ') + ')');
    const newSize = fs.statSync(j.tmp).size, pct = savingsPct(st0.size, newSize);
    j.outputBytes = newSize;
    const required = Boolean(cfg.keepPresetConversions && requiredChanges.length);
    if (!shouldKeep(st0.size, newSize, minSavingsPct, cfg.keepPresetConversions, requiredChanges)) {
      return done('not-worth-it (' + pct.toFixed(1) + '% saved; ' + minSavingsPct + '% required)');
    }
    const current = fs.statSync(j.path);
    if (current.size !== st0.size || current.mtimeMs !== st0.mtimeMs) {
      throw new Error('source changed during encoding; original left untouched');
    }
    log('verified ' + name(j.path) + ': ' + (st0.size / 1e6).toFixed(0) + ' MB -> ' + (newSize / 1e6).toFixed(0) + ' MB');
    const tdir = path.join(path.dirname(j.path), TRASH), trash = path.join(tdir, path.basename(j.path));
    fs.mkdirSync(tdir, { recursive: true });
    fs.writeFileSync(path.join(tdir, '.ignore'), '');
    const final = base + ext;
    if (final !== j.path && fs.existsSync(final)) {
      throw new Error('target already exists: ' + final);
    }
    let trashed = trash, suffix = Date.now();
    while (fs.existsSync(trashed)) trashed = trash + '.' + suffix++;
    fs.renameSync(j.path, trashed);
    log('replacing ' + j.path + ' -> ' + final + ' (original kept in ' + trashed + ')');
    try { fs.renameSync(j.tmp, final); }
    catch (e) {
      if (!fs.existsSync(j.path)) fs.renameSync(trashed, j.path);
      throw e;
    }
    state.trash.push({ file: trashed, root: j.root, at: Date.now() });
    state.saved += st0.size - newSize;
    const st = fs.statSync(final);
    done('optimized', { path: final, size: st.size, mtimeMs: st.mtimeMs });
    j.note = 'saved ' + pct.toFixed(1) + '%' + (required ? ' (kept to fix ' + requiredChanges.join(', ') + ')' : '');
    j.savedBytes = st0.size - newSize;
    const updates = [{ Path: final, UpdateType: 'Modified' }];
    if (final !== j.path) updates.push({ Path: j.path, UpdateType: 'Deleted' });
    await jf('/Library/Media/Updated', { method: 'POST', body: JSON.stringify({ Updates: updates }) })
      .catch(e => { j.note += ' (Jellyfin refresh failed: ' + e.message + ')'; });
  } finally {
    if (j.tmp) fs.rmSync(j.tmp, { force: true });
  }
}

const running = new Map();

// Starts queued jobs up to cfg.concurrency. Does not wait for them, so calling it again from a
// job's finally handler cannot nest an encode; it only fills a free worker slot.
function tick() {
  if (paused || !inWindow()) return;
  const maxWorkers = Math.max(1, Math.min(8, Number(cfg.concurrency) || 1));
  while (running.size < maxWorkers) {
    const j = state.jobs.find(x => x.status === 'queued');
    if (!j) return;
    j.status = 'running';
    running.set(j.id, {});
    saveState();
    runJob(j).then(() => {
      j.status = 'done';
    }).catch(e => {
      j.status = j.cancelled ? 'cancelled' : 'failed';
      j.note = e.message;
    }).finally(() => {
      running.delete(j.id);
      j.progress = j.status === 'done' ? 100 : j.progress;
      state.jobs = state.jobs.filter(x => x !== j);
      state.history.unshift({
        id: j.id, path: j.path, root: j.root, preset: j.preset, analysis: j.analysis,
        status: j.status, note: j.note, originalBytes: j.originalBytes, outputBytes: j.outputBytes,
        savedBytes: j.savedBytes || 0, at: Date.now()
      });
      state.history.length = Math.min(state.history.length, 200);
      saveState();
      tick();
    });
  }
}

// Trash paths are persisted data, so resolve both ends before deleting. This also blocks a
// .optimizer-trash directory that was replaced with a symlink after the encode completed.
function rmTrash(entry) {
  if (!entry || typeof entry.file !== 'string' || !entry.file) return false;
  if (!fs.existsSync(entry.file)) return true;
  let root = entry.root;
  if (!root) {
    const mediaDir = path.dirname(path.dirname(entry.file));
    root = state.history.find(h => h.root && path.dirname(h.path || '') === mediaDir)?.root;
  }
  if (typeof root !== 'string' || !root) return false;
  let realRoot, realFile;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(entry.file);
  } catch { return false; }
  const dir = path.dirname(realFile);
  if (path.basename(dir) !== TRASH || !isInside(realRoot, realFile)) return false;
  fs.rmSync(realFile, { force: true });
  try { if (fs.readdirSync(dir).join() === '.ignore') fs.rmSync(dir, { recursive: true }); } catch {}
  return true;
}

function purgeTrash() {
  const cutoff = Date.now() - cfg.trashDays * 864e5;
  const keep = [];
  for (const t of state.trash) {
    if (t && t.at > cutoff) keep.push(t);
    else if (!rmTrash(t)) keep.push(t); // preserve an entry that could not be verified safely
  }
  state.trash = keep;
  saveState();
}

const masked = () => ({ ...cfg, apiKey: cfg.apiKey ? API_KEY_MASK : '' });

const numOrNull = v => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function pubJob(j) {
  return {
    id: Number(j.id) || 0,
    path: String(j.path || ''),
    root: String(j.root || ''),
    preset: String(j.preset || ''),
    analysis: Array.isArray(j.analysis) ? j.analysis.slice(0, 20).map(x => String(x)) : [],
    status: JOB_STATUS.has(j.status) ? j.status : 'failed',
    progress: Math.max(0, Math.min(100, Number(j.progress) || 0)),
    note: String(j.note || ''),
    originalBytes: numOrNull(j.originalBytes),
    outputBytes: numOrNull(j.outputBytes),
    savedBytes: numOrNull(j.savedBytes)
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, settled = false;
    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(new Error(message), { status }));
      req.destroy();
    };
    req.on('data', d => {
      size += d.length;
      if (size > MAX_BODY) return fail(413, 'body too large');
      chunks.push(d);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('invalid json'), { status: 400 })); }
    });
    req.on('error', e => {
      if (settled) return;
      settled = true;
      reject(e);
    });
  });
}

// Browsers send these on cross-site POSTs. Missing headers (curl on the same machine) stay allowed.
function browserAllowed(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === 'http://' + req.headers.host || origin === 'https://' + req.headers.host;
}

function hostAllowed(value) {
  try {
    const hostname = new URL('http://' + value).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return ALLOWED_HOSTS.has(hostname);
  } catch { return false; }
}

const send = (res, o, c = 200) => {
  res.writeHead(c, { ...SECURITY, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(o));
};

const server = http.createServer(async (req, res) => {
  try {
    if (!hostAllowed(req.headers.host || '')) return send(res, { error: 'bad host' }, 403);
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'GET' && serveUiFile(u.pathname, res)) return;
    if (req.method === 'GET' && u.pathname === '/api/state') {
      return send(res, {
        cfg: masked(), encoders, testing, scanning, scanProgress,
        jobCount: state.jobs.length,
        jobs: state.jobs.slice().sort((a, b) => (b.status === 'running') - (a.status === 'running')).slice(0, 100).map(pubJob),
        history: state.history.slice(0, 50).map(pubJob), saved: state.saved, paused, log: logs.slice(-150)
      });
    }
    if (req.method === 'GET' && u.pathname === '/api/libraries') return send(res, await jf('/Library/VirtualFolders'));
    if (req.method !== 'POST' && req.method !== 'PUT') return send(res, { error: 'not found' }, 404);
    if ((req.method === 'PUT') !== (u.pathname === '/api/config')) {
      return send(res, { error: 'method not allowed' }, 405);
    }
    if (!browserAllowed(req)) return send(res, { error: 'cross-site request blocked' }, 403);
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > MAX_BODY) return send(res, { error: 'body too large' }, 413);
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return send(res, { error: 'json only' }, 415);
    const b = await readBody(req);
    if (u.pathname === '/api/config') {
      const oldFf = cfg.ffmpegPath;
      cfg = applyConfig(cfg, b);
      saveCfg();
      if (cfg.ffmpegPath !== oldFf) testEncoders();
      return send(res, masked());
    }
    if (u.pathname === '/api/scan') {
      const started = !scanning;
      if (started) scan().catch(e => log('scan failed: ' + e.message));
      return send(res, { started });
    }
    if (u.pathname === '/api/encoders/test') {
      const started = !testing;
      if (started) testEncoders();
      return send(res, { started });
    }
    if (u.pathname === '/api/pause') { paused = !!b.paused; return send(res, { paused }); }
    if (u.pathname === '/api/queue/clear') {
      const before = state.jobs.length;
      state.jobs = state.jobs.filter(j => j.status !== 'queued');
      const cleared = before - state.jobs.length;
      saveState();
      log('queue: cleared ' + cleared + ' waiting job(s)');
      return send(res, { cleared });
    }
    const retry = /^\/api\/retry\/(\d+)$/.exec(u.pathname);
    if (retry) {
      const h = state.history.find(x => x.id === +retry[1]);
      if (!h || h.status !== 'failed') return send(res, { error: 'failed job not found' }, 404);
      if (!h.preset || !cfg.presets[h.preset]) return send(res, { error: 'this older job has no reusable preset information' }, 409);
      if (!fs.existsSync(h.path)) return send(res, { error: 'source file no longer exists' }, 409);
      if (state.jobs.some(j => j.path === h.path)) return send(res, { error: 'file is already queued' }, 409);
      state.jobs.push({ id: nextId++, path: h.path, root: h.root || path.dirname(h.path), preset: h.preset, analysis: h.analysis || [], status: 'queued', progress: 0, note: '' });
      saveState();
      log('retry queued: ' + name(h.path));
      tick();
      return send(res, { queued: true });
    }
    const m = /^\/api\/cancel\/(\d+)$/.exec(u.pathname);
    if (m) {
      const j = state.jobs.find(x => x.id === +m[1]);
      if (!j) return send(res, { error: 'no such job' }, 404);
      if (j.status === 'running') {
        j.cancelled = true;
        const entry = running.get(j.id);
        if (entry && entry.child) entry.child.kill('SIGKILL');
      } else {
        state.jobs = state.jobs.filter(x => x.id !== j.id);
      }
      saveState();
      log('cancel: ' + name(j.path));
      tick();
      return send(res, { cancelled: true });
    }
    return send(res, { error: 'not found' }, 404);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    return send(res, { error: status === 500 ? 'server error' : e.message }, status);
  }
});

// Keep a stalled local client from holding one of Node's HTTP connections indefinitely.
server.headersTimeout = 10000;
server.requestTimeout = 30000;
server.keepAliveTimeout = 5000;
server.maxHeadersCount = 100;
server.listen(cfg.port, LISTEN_HOST, () => {
  log('server listening on http://' + LISTEN_HOST + ':' + cfg.port);
});

purgeTrash();
testEncoders();
tick();
setInterval(tick, 1000);
setInterval(purgeTrash, 36e5);
setInterval(() => {
  if (cfg.autoScan && inWindow()) scan().catch(e => log('autoscan error: ' + e.message));
}, 36e5);
