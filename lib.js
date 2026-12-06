// Scan and transcode decisions only: skip rules, ffmpeg args, and whether a result is worth keeping.
// No filesystem or network, so the server can trust these checks and tests can run them directly.
const path = require('path');
const targetKbps = p => parseInt(p.audioBitrate, 10) || 128;
const kbps = s => Math.round((+s.bit_rate || +(s.tags && s.tags.BPS) || 0) / 1000);
const videos = probe => (probe.streams || []).filter(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
const audios = probe => (probe.streams || []).filter(s => s.codec_type === 'audio');
const tooTall = (v, p) => Boolean(p.maxHeight && v.height > p.maxHeight);
const videoOk = (v, p) => v.codec_name === (ENC[p.encoder] || {}).codec && !tooTall(v, p);

// Unknown bitrate on an AAC track counts as fine, so such files are not endlessly re-processed.
// name -> [ffprobe codec name, ffmpeg encoder]; 'copy' leaves audio alone; 'flac' is lossless.
const AUDIO = {
  aac: ['aac', 'aac'],
  opus: ['opus', 'libopus'],
  ac3: ['ac3', 'ac3'],
  eac3: ['eac3', 'eac3'],
  mp3: ['mp3', 'libmp3lame'],
  vorbis: ['vorbis', 'libvorbis'],
  flac: ['flac', 'flac']
};

const acodec = p => p.audioCodec || 'aac';

const audioOk = (s, p) => {
  const mode = acodec(p);
  if (mode === 'copy') return true;
  const spec = AUDIO[mode];
  if (!spec) return false;
  if (s.codec_name !== spec[0]) return false;
  if (p.audioChannels === 'stereo' && (s.channels || 0) > 2) return false;
  if (mode === 'flac') return true;
  const br = kbps(s);
  return !br || br <= targetKbps(p) * 1.1;
};

const containerOk = (probe, p, file) => {
  if (!file) return true;
  const ext = String(file).split('.').pop().toLowerCase();
  const formats = String(probe.format?.format_name || '').split(',').filter(Boolean);
  const expectedFmt = p.container === 'mp4' ? 'mp4' : 'matroska';
  return ext === p.container && (!formats.length || formats.some(f => f.includes(expectedFmt)));
};

const presetMismatches = (probe, p, file) => {
  const mismatches = [], v = videos(probe), a = audios(probe);
  const targetCodec = (ENC[p.encoder] || {}).codec;
  if (targetCodec && v.some(s => s.codec_name !== targetCodec)) mismatches.push('video codec');
  const mode = acodec(p);
  if (mode !== 'copy' && AUDIO[mode] && a.some(s => s.codec_name !== AUDIO[mode][0])) mismatches.push('audio codec');
  if (p.audioChannels === 'stereo' && a.some(s => (s.channels || 0) > 2)) mismatches.push('audio channels');
  if (!containerOk(probe, p, file)) mismatches.push('container');
  return mismatches;
};

const presetIssues = (probe, p, file) => {
  const issues = presetMismatches(probe, p, file);
  if (videos(probe).some(s => tooTall(s, p))) issues.push('resolution');
  const mode = acodec(p);
  if (mode !== 'copy' && mode !== 'flac' && audios(probe).some(s => kbps(s) > targetKbps(p) * 1.1)) {
    issues.push('audio bitrate');
  }
  return issues;
};

const X265 = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'];
const pickSpeed = (val, allowed, fallback) => allowed.includes(String(val)) ? String(val) : fallback;

// codec = what ffprobe calls the output, so files already in the target codec can be skipped.
const nv = (c, extra = []) => (p, q) => [
  '-c:v', c, '-rc', 'vbr', '-cq', String(q), '-b:v', '0',
  '-preset', pickSpeed(p.speed, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'], 'p5'),
  ...extra
];
const qsv = (c, extra = []) => (p, q) => [
  '-c:v', c, '-global_quality', String(q),
  '-preset', pickSpeed(p.speed, X265, 'medium'),
  ...extra
];
const amf = (c, extra = []) => (p, q) => [
  '-c:v', c, '-rc', 'cqp', '-qp_i', String(q), '-qp_p', String(q),
  ...extra
];

const ENC = {
  libx265: { codec: 'hevc', args: (p, q) => ['-c:v', 'libx265', '-crf', String(q), '-preset', pickSpeed(p.speed, X265, 'medium'), '-tag:v', 'hvc1'] },
  hevc_nvenc: { codec: 'hevc', args: nv('hevc_nvenc', ['-tag:v', 'hvc1']) },
  hevc_qsv: { codec: 'hevc', args: qsv('hevc_qsv', ['-tag:v', 'hvc1']) },
  hevc_amf: { codec: 'hevc', args: amf('hevc_amf', ['-tag:v', 'hvc1']) },
  libx264: { codec: 'h264', args: (p, q) => ['-c:v', 'libx264', '-crf', String(q), '-preset', pickSpeed(p.speed, X265, 'medium')] },
  h264_nvenc: { codec: 'h264', args: nv('h264_nvenc') },
  h264_qsv: { codec: 'h264', args: qsv('h264_qsv') },
  h264_amf: { codec: 'h264', args: amf('h264_amf') },
  libsvtav1: { codec: 'av1', args: (p, q) => ['-c:v', 'libsvtav1', '-crf', String(q), '-preset', pickSpeed(p.speed, ['2', '4', '5', '6', '7', '8', '10'], '6')] },
  libaom_av1: { codec: 'av1', args: (p, q) => ['-c:v', 'libaom-av1', '-crf', String(q), '-b:v', '0', '-cpu-used', pickSpeed(p.speed, ['2', '4', '5', '6', '8'], '6'), '-row-mt', '1'] },
  av1_nvenc: { codec: 'av1', args: nv('av1_nvenc') },
  av1_qsv: { codec: 'av1', args: qsv('av1_qsv') },
  av1_amf: { codec: 'av1', args: amf('av1_amf') },
  libvpx_vp9: { codec: 'vp9', args: (p, q) => ['-c:v', 'libvpx-vp9', '-crf', String(q), '-b:v', '0', '-row-mt', '1', '-cpu-used', pickSpeed(p.speed, ['0', '1', '2', '3', '4', '5'], '2')] },
};

// Turn raw ffmpeg output into a reason a person can act on; null = no idea, show the raw text.
function explainFfmpegError(text, enc = '') {
  const t = String(text || '');
  if (/ENOENT|not recognized as an internal|command not found/i.test(t)) return 'ffmpeg was not found. Check the ffmpeg path in Settings.';
  const un = /Unknown encoder '([^']+)'/.exec(t);
  if (un || /Encoder .* not found/i.test(t)) return `This ffmpeg build does not include ${un ? un[1] : enc}. Use a full ffmpeg build (or Jellyfin's bundled one), or pick another encoder.`;
  if (/nvenc/.test(enc) && /cuda|nvenc|OpenEncodeSession|driver|device/i.test(t)) return 'NVENC is unavailable: no NVIDIA GPU, a missing or outdated driver, or this GPU cannot encode this codec (AV1 needs an RTX 40-series or newer).';
  if (/qsv/.test(enc) && /mfx|vpl|qsv|device|hardware/i.test(t)) return 'Quick Sync is unavailable: no Intel GPU, a missing driver, or this GPU cannot encode this codec (AV1 needs Arc or 11th-gen+ graphics).';
  if (/amf/.test(enc) && /amf|device|DLL/i.test(t)) return 'AMF is unavailable: no AMD GPU, a missing driver, or this GPU cannot encode this codec (AV1 needs an RX 7000-series or newer).';
  if (/Permission denied|Access is denied/i.test(t)) return 'Could not write the file. Check that the user running the optimizer has write access to the media folder.';
  if (/No space left/i.test(t)) return 'The disk is full. The temp file is written next to the original, so that drive needs free space.';
  if (/Cannot allocate memory|out of memory/i.test(t)) return 'Out of memory. Try a faster/lighter speed setting, lower resolution, or fewer parallel jobs.';
  if (/Invalid argument|Unrecognized option|Error setting option|Error while opening encoder/i.test(t)) return `${enc} rejected a setting. Change the quality or speed for this preset, or pick another encoder.`;
  return null;
}

const shouldSkip = (probe, p, file) => {
  const v = videos(probe);
  return !v.length || (v.every(s => videoOk(s, p)) && audios(probe).every(s => audioOk(s, p)) && containerOk(probe, p, file));
};

function buildArgs(p, probe) {
  if (!ENC[p.encoder]) throw new Error('unknown encoder ' + p.encoder);
  const mode = acodec(p);
  if (mode !== 'copy' && !AUDIO[mode]) throw new Error('unknown audio codec ' + mode);
  const mp4 = p.container === 'mp4';
  // One argv entry per flag. Values are coerced here so a preset cannot smuggle an extra option.
  const q = String(Math.min(63, Math.max(0, Math.round(Number(p.quality)) || 0)));
  const height = Math.min(8192, Math.max(0, Math.round(Number(p.maxHeight)) || 0));
  const bitrate = /^\d{2,5}k$/i.test(p.audioBitrate || '') ? p.audioBitrate : '128k';
  const a = ['-map', '0:V', '-map', '0:a?', '-map', '0:s?'];
  if (!mp4) a.push('-map', '0:t?'); // attachments (fonts) only exist in mkv
  a.push('-map_chapters', '0', '-c', 'copy');
  if (!videos(probe).every(s => videoOk(s, p))) {
    a.push(...ENC[p.encoder].args(p, q));
    if (height) a.push('-vf', 'scale=-2:min(ih\\,' + height + ')');
  }
  audios(probe).forEach((s, i) => {
    if (audioOk(s, p)) return;
    a.push(`-c:a:${i}`, AUDIO[mode][1]);
    if (mode !== 'flac') a.push(`-b:a:${i}`, bitrate);
    if (p.audioChannels === 'stereo') a.push(`-ac:a:${i}`, '2');
  });
  if (mp4) a.push('-c:s', 'mov_text'); // shortcut: bitmap subs (PGS) fail in mp4, use mkv for those
  return a;
}

const durationOk = (a, b) => a > 0 && b > 0 && Math.abs(a - b) / a <= 0.01;
const savingsPct = (orig, now) => orig > 0 ? ((orig - now) / orig) * 100 : 0;
const meetsSavings = (orig, now, minimumPct) => (orig - now) * 100 >= orig * Number(minimumPct);
const shouldKeep = (orig, now, minimumPct, keepPresetConversions, requiredChanges) =>
  meetsSavings(orig, now, minimumPct) || Boolean(keepPresetConversions && requiredChanges.length);
const requiredDiskBytes = (inputBytes, reserveGb) => Number(inputBytes) + Math.max(0, Number(reserveGb) || 0) * 1e9;
const isOptimizerTemp = file => /\.optimizing\.tmp\.(?:mkv|mp4)$/i.test(path.basename(String(file)));

// True when target is root or a path beneath it. Rejects siblings that only share a prefix (/media vs /media2).
function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

const API_KEY_MASK = '********';

function badConfig(message) {
  const err = new Error(message);
  err.status = 400;
  throw err;
}

const isPlain = o => !!o && typeof o === 'object' && !Array.isArray(o);
const clamp = (n, lo, hi, fallback) => {
  n = Number(n);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};
// Own-property names that would change the prototype chain if copied onto a config object.
const safeKey = (s, max) => typeof s === 'string' && s.length > 0 && s.length <= max
  && !/^(?:__proto__|constructor|prototype)$/.test(s)
  && !/[\u0000-\u001f]/.test(s);

function checkJellyfinUrl(s) {
  if (typeof s !== 'string' || s.length > 300) badConfig('Invalid jellyfinUrl');
  let u;
  try { u = new URL(s); } catch { badConfig('Invalid jellyfinUrl'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') badConfig('jellyfinUrl must be http or https');
  if (u.username || u.password) badConfig('jellyfinUrl must not include credentials');
  if (u.search || u.hash) badConfig('Invalid jellyfinUrl');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '169.254.169.254' || host === 'metadata.google.internal' || host === '0.0.0.0') {
    badConfig('jellyfinUrl host is not allowed');
  }
  return u.origin + u.pathname.replace(/\/$/, '');
}

function checkApiKey(s) {
  if (typeof s !== 'string' || s.length > 256 || !/^[A-Za-z0-9+/=._:-]*$/.test(s)) badConfig('Invalid API key');
  return s;
}

function checkFfmpegPath(s) {
  if (typeof s !== 'string' || s.length < 1 || s.length > 300 || /[\u0000\r\n]/.test(s)) badConfig('Invalid ffmpeg path');
  return s;
}

function checkSchedule(s) {
  if (s == null || s === '') return '';
  if (typeof s !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) badConfig('Schedule times must be HH:MM or blank');
  return s;
}

// Keeps only the fields ffmpeg is built from, with ranges that cannot become extra arguments.
function normalizePreset(p) {
  if (!isPlain(p)) badConfig('Invalid preset');
  if (!ENC[p.encoder]) badConfig('Unknown encoder ' + p.encoder);
  const audioCodec = p.audioCodec || 'aac';
  if (audioCodec !== 'copy' && !AUDIO[audioCodec]) badConfig('Unknown audio codec ' + audioCodec);
  const channels = p.audioChannels || 'keep';
  if (channels !== 'keep' && channels !== 'stereo') badConfig('Invalid audio channels');
  const container = p.container || 'mkv';
  if (container !== 'mkv' && container !== 'mp4') badConfig('Container must be mkv or mp4');
  const bitrate = String(p.audioBitrate || '128k');
  if (!/^\d{2,5}k$/i.test(bitrate)) badConfig('Audio bitrate must look like 128k');
  const speed = typeof p.speed === 'string' && /^[\w./-]{1,20}$/.test(p.speed) ? p.speed : 'medium';
  return {
    encoder: p.encoder,
    quality: Math.round(clamp(p.quality, 0, 63, 28)),
    speed,
    audioCodec,
    audioBitrate: bitrate.toLowerCase(),
    audioChannels: channels,
    maxHeight: Math.round(clamp(p.maxHeight, 0, 8192, 0)),
    container
  };
}

// Trust boundary for config.json and PUT /api/config. Unknown fields are dropped, not copied.
function applyConfig(current, patch) {
  if (!isPlain(patch)) badConfig('config must be an object');
  const next = JSON.parse(JSON.stringify(current));
  if ('port' in patch) {
    if (!Number.isInteger(patch.port) || patch.port < 1 || patch.port > 65535) badConfig('Invalid port');
    next.port = patch.port;
  }
  if ('jellyfinUrl' in patch) next.jellyfinUrl = checkJellyfinUrl(patch.jellyfinUrl);
  if ('apiKey' in patch && patch.apiKey !== API_KEY_MASK) next.apiKey = checkApiKey(patch.apiKey);
  if ('ffmpegPath' in patch) next.ffmpegPath = checkFfmpegPath(patch.ffmpegPath);
  if ('minSavingsPct' in patch) next.minSavingsPct = clamp(patch.minSavingsPct, 0, 100, next.minSavingsPct);
  if ('keepPresetConversions' in patch) {
    if (typeof patch.keepPresetConversions !== 'boolean') badConfig('Invalid keepPresetConversions');
    next.keepPresetConversions = patch.keepPresetConversions;
  }
  if ('minFreeGb' in patch) next.minFreeGb = clamp(patch.minFreeGb, 0, 100000, next.minFreeGb);
  if ('trashDays' in patch) next.trashDays = Math.round(clamp(patch.trashDays, 0, 3650, next.trashDays));
  if ('concurrency' in patch) next.concurrency = Math.round(clamp(patch.concurrency, 1, 8, next.concurrency));
  if ('scheduleStart' in patch) next.scheduleStart = checkSchedule(patch.scheduleStart);
  if ('scheduleEnd' in patch) next.scheduleEnd = checkSchedule(patch.scheduleEnd);
  if ('autoScan' in patch) {
    if (typeof patch.autoScan !== 'boolean') badConfig('Invalid autoScan');
    next.autoScan = patch.autoScan;
  }
  if ('libraries' in patch) {
    if (!isPlain(patch.libraries)) badConfig('Invalid libraries');
    const entries = Object.entries(patch.libraries);
    if (entries.length > 200) badConfig('Too many libraries');
    const libs = {};
    for (const [id, name] of entries) {
      if (!safeKey(id, 128) || !safeKey(name, 80)) badConfig('Invalid library assignment');
      libs[id] = name;
    }
    next.libraries = libs;
  }
  if ('disabledLocations' in patch) {
    if (!Array.isArray(patch.disabledLocations) || patch.disabledLocations.length > 500) badConfig('Invalid disabledLocations');
    next.disabledLocations = patch.disabledLocations.map(loc => {
      if (typeof loc !== 'string' || !loc || loc.length > 1024 || /[\u0000]/.test(loc)) badConfig('Invalid library location');
      return loc;
    });
  }
  if ('presets' in patch) {
    if (!isPlain(patch.presets)) badConfig('Invalid presets');
    const entries = Object.entries(patch.presets);
    if (entries.length > 50) badConfig('Too many presets');
    const presets = {};
    for (const [name, preset] of entries) {
      if (!safeKey(name, 80)) badConfig('Invalid preset name');
      presets[name] = normalizePreset(preset);
    }
    next.presets = presets;
  }
  return next;
}

module.exports = {
  AUDIO, ENC, explainFfmpegError, shouldSkip, presetMismatches, presetIssues,
  buildArgs, durationOk, savingsPct, meetsSavings, shouldKeep, requiredDiskBytes,
  audios, videos, isInside, isOptimizerTemp, applyConfig, API_KEY_MASK
};
