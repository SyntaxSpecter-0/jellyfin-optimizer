// C is the unsaved settings draft. The server is polled every 2s for the queue, history, and log.
// Server text is escaped before it is inserted as HTML. Actions use data-action so the page
// can run under a script-src 'self' policy (no inline event handlers).
let C = null;
let savedSnapshot = null;
let isDirty = false;
let msgTimer = null;
let rawLogLines = [];
let activeTab = 'dashboard';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[c]));

const api = (p, method = 'GET', b) =>
  fetch('/api/' + p, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: b && JSON.stringify(b)
  }).then(async r => {
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    return j;
  });

const VIEW_META = {
  dashboard: ['Dashboard', 'Real-time transcode telemetry, console output, and recent conversions'],
  presets: ['Encoding Presets', 'Configure video encoders, quality targets, audio streams, and containers'],
  libraries: ['Libraries', 'Assign presets to Jellyfin libraries and control scanned mount paths'],
  history: ['Conversion History', 'Complete log of completed, skipped, and failed media conversions'],
  settings: ['Engine Settings', 'Jellyfin server credentials, storage guards, and active schedule windows']
};

function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.nav-link[data-tab]').forEach(btn => {
    const on = btn.dataset.tab === tab;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('.view-section').forEach(sec => {
    sec.classList.toggle('active', sec.id === 'tab-' + tab);
  });
  const [title, sub] = VIEW_META[tab] || ['Workspace', ''];
  $('viewTitle').textContent = title;
  $('viewSubtitle').textContent = sub;
  syncDirtyUI();
  document.querySelector('.workspace-scroll').scrollTop = 0;
}

const msg = (t, sticky = false) => {
  $('msg').textContent = t;
  clearTimeout(msgTimer);
  if (t && !sticky) msgTimer = setTimeout(() => { $('msg').textContent = ''; }, 4000);
};
const reportError = e => msg(e?.message || 'Unexpected error', true);

const syncDirtyUI = () => {
  const showSaveOnTab = ['presets', 'libraries', 'settings'].includes(activeTab);
  $('globalSaveBtn').hidden = !(isDirty || showSaveOnTab);
  $('globalSaveBtn').classList.toggle('dirty', isDirty);
  $('globalSaveBtn').textContent = isDirty ? 'Save Changes *' : 'Save Changes';
  $('revertBtn').hidden = !isDirty;
  $('dirtyDot').hidden = !isDirty;
  if ($('dirtyHint')) {
    $('dirtyHint').textContent = isDirty ? 'You have unsaved configuration changes.' : 'All changes saved.';
  }
};

const markDirty = () => {
  isDirty = true;
  syncDirtyUI();
};

const clearDirty = () => {
  isDirty = false;
  savedSnapshot = JSON.stringify(C);
  syncDirtyUI();
};

function revertChanges() {
  if (!savedSnapshot) return;
  C = JSON.parse(savedSnapshot);
  isDirty = false;
  syncDirtyUI();
  renderSettings();
  renderPresets();
  renderEncWarn();
  renderLibs();
  msg('Reverted unsaved changes');
}

window.addEventListener('beforeunload', e => {
  if (!isDirty) return;
  e.preventDefault();
  e.returnValue = '';
});

const gb = b => (b / 1e9).toFixed(2) + ' GB';
const fileSize = b => b == null ? '—' : b >= 1e9 ? gb(b) : (b / 1e6).toFixed(1) + ' MB';
const opts = (list, cur) => list.map(o => `<option${o === cur ? ' selected' : ''}>${o}</option>`).join('');
const HOURS = ['', ...Array.from({ length: 24 }, (_, h) => String(h).padStart(2, '0') + ':00')];

// General engine settings are rendered from one allow-list shared by the input handlers.
const FIELDS = [
  ['jellyfinUrl', 'Jellyfin URL', 'text'],
  ['apiKey', 'API key', 'password'],
  ['ffmpegPath', 'ffmpeg path', 'text'],
  ['minSavingsPct', 'Min savings % to keep a file', 'num', [0, 5, 10, 15, 20, 30]],
  ['keepPresetConversions', 'Keep codec/container fixes below min savings', 'bool'],
  ['minFreeGb', 'Free-space reserve (GB)', 'num', [0, 5, 10, 20, 50, 100]],
  ['trashDays', 'Days to keep originals', 'num', [0, 1, 3, 7, 14, 30]],
  ['concurrency', 'Parallel jobs', 'num', [1, 2, 3, 4]],
  ['scheduleStart', 'Run from (blank = any time)', 'str', HOURS],
  ['scheduleEnd', 'Run until', 'str', HOURS],
  ['autoScan', 'Auto-scan hourly', 'bool']
];

const show = v => v === '' ? 'any time' : v;

function renderSettings() {
  $('mConc').textContent = C.concurrency ?? 1;
  const presetCount = Object.keys(C.presets || {}).length;
  $('mPresets').textContent = presetCount;
  $('navPresetCount').textContent = presetCount;

  $('settings').innerHTML = FIELDS.map(([k, l, kind, list]) => {
    if (kind === 'text' || kind === 'password') {
      return `<div class="field"><label title="${esc(l)}">${l}</label><input data-k="${k}" type="${kind}" value="${esc(C[k])}"></div>`;
    }
    if (kind === 'bool') {
      return `<div class="field"><label>&nbsp;</label><label class="check-row" title="${esc(l)}"><input data-k="${k}" type="checkbox"${C[k] ? ' checked' : ''}><span>${l}</span></label></div>`;
    }
    const known = list.map(String).includes(String(C[k]));
    return `<div class="field"><label title="${esc(l)}">${l}</label><select data-k="${k}" data-pick="1">${list.map(o => `<option value="${o}"${String(o) === String(C[k]) ? ' selected' : ''}>${show(o)}</option>`).join('')}`
      + `<option value="__custom"${known ? '' : ' selected'}>custom…</option></select>`
      + `<input class="custom-input" data-k="${k}" type="${kind === 'num' ? 'number' : 'text'}" value="${esc(C[k])}"${known ? ' hidden' : ''}></div>`;
  }).join('');
}

function onSettingsInput(e) {
  const t = e.target, k = t.dataset.k;
  if (!k || t.tagName !== 'INPUT') return;
  const kind = FIELDS.find(f => f[0] === k)[2];
  if (kind === 'bool') return;
  C[k] = kind === 'num' ? +t.value : t.value;
  if (k === 'concurrency') $('mConc').textContent = C[k] || 1;
  markDirty();
}

function onSettingsChange(e) {
  const t = e.target, k = t.dataset.k;
  if (!k) return;
  const kind = FIELDS.find(f => f[0] === k)[2], inp = t.parentNode.querySelector('input[data-k]');
  markDirty();
  if (kind === 'bool') { C[k] = t.checked; return; }
  if (t.dataset.pick) {
    if (t.value === '__custom') {
      inp.hidden = false;
      inp.focus();
      return;
    }
    C[k] = kind === 'num' ? +t.value : t.value;
    inp.value = t.value;
    inp.hidden = true;
    if (k === 'concurrency') $('mConc').textContent = C[k] || 1;
    return;
  }
  C[k] = kind === 'num' ? +t.value : t.value;
  if (k === 'concurrency') $('mConc').textContent = C[k] || 1;
}

const NUM = new Set(['quality', 'maxHeight']);
const X265 = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'];
const CH = {
  quality: [18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 38, 40],
  audioBitrate: ['64k', '96k', '128k', '160k', '192k', '256k'],
  maxHeight: [0, 480, 720, 1080, 1440, 2160]
};
const ENCODERS = [
  'libx265', 'hevc_nvenc', 'hevc_qsv', 'hevc_amf',
  'libx264', 'h264_nvenc', 'h264_qsv', 'h264_amf',
  'libsvtav1', 'libaom_av1', 'av1_nvenc', 'av1_qsv', 'av1_amf',
  'libvpx_vp9'
];
const speedsFor = e => e.includes('nvenc') ? ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']
  : e.includes('amf') ? ['n/a']
  : e === 'libsvtav1' ? ['2', '4', '5', '6', '7', '8', '10']
  : e === 'libaom_av1' ? ['2', '4', '5', '6', '8']
  : e === 'libvpx_vp9' ? ['0', '1', '2', '3', '4', '5']
  : X265;
const DEFSPEED = e => e.includes('nvenc') ? 'p5'
  : e.includes('amf') ? 'n/a'
  : e === 'libsvtav1' || e === 'libaom_av1' ? '6'
  : e === 'libvpx_vp9' ? '2'
  : 'medium';
const DEFQ = e => /av1|vp9/.test(e) ? 32 : /nvenc|qsv|amf/.test(e) ? 28 : e.includes('264') ? 23 : 26;
let ENCS = {};
const AUDIOS = ['aac', 'opus', 'ac3', 'eac3', 'mp3', 'vorbis', 'flac', 'copy'];

// Preset editor. Values remain a local draft until Save Changes succeeds.
const encOpt = (e, cur, label = e) => {
  const st = ENCS[e];
  const mark = !st ? '' : st.ok ? ' ✓' : ' ✗';
  return `<option value="${label}"${e === cur ? ' selected' : ''}${st && !st.ok ? ` title="${esc(st.reason)}"` : ''}>${label}${mark}</option>`;
};

function presetField(label, f, v, list) {
  const known = list.map(String).includes(String(v));
  return `<div class="field"><label>${label}</label><select data-f="${f}" data-pick="1">${list.map(o => `<option value="${o}"${String(o) === String(v) ? ' selected' : ''}>${f === 'maxHeight' && o === 0 ? 'no limit' : o}</option>`).join('')}`
    + `<option value="__custom"${known ? '' : ' selected'}>custom…</option></select>`
    + `<input class="custom-input" data-f="${f}" type="${NUM.has(f) ? 'number' : 'text'}" value="${esc(v)}"${known ? ' hidden' : ''}></div>`;
}

function commitRename(input) {
  const oldName = input.dataset.orig;
  const nextName = input.value.trim();
  if (!nextName || nextName === oldName) {
    input.value = oldName;
    return;
  }
  if (C.presets[nextName]) {
    input.value = oldName;
    msg('Preset "' + nextName + '" already exists');
    return;
  }
  const rebuilt = {};
  for (const [k, v] of Object.entries(C.presets)) {
    rebuilt[k === oldName ? nextName : k] = v;
  }
  C.presets = rebuilt;
  for (const [libId, assigned] of Object.entries(C.libraries || {})) {
    if (assigned === oldName) C.libraries[libId] = nextName;
  }
  markDirty();
  renderPresets();
  renderEncWarn();
  renderLibs();
}

function duplicatePreset(name) {
  const base = name + ' copy';
  let candidate = base, n = 2;
  while (C.presets[candidate]) candidate = `${base} ${n++}`;
  C.presets[candidate] = { ...C.presets[name] };
  markDirty();
  renderPresets();
  renderEncWarn();
  renderLibs();
}

function renderPresets() {
  const count = Object.keys(C.presets || {}).length;
  $('mPresets').textContent = count;
  $('navPresetCount').textContent = count;

  $('presets').innerHTML = Object.entries(C.presets).map(([n, p]) => `
    <article class="preset-card" data-n="${esc(n)}">
      <div class="preset-card-head">
        <input type="text" class="preset-name-input" data-rename="1" data-orig="${esc(n)}" value="${esc(n)}" title="Click to rename preset">
        <div class="preset-card-actions">
          <button type="button" class="icon-btn" data-action="dup-preset" title="Duplicate preset">⧉</button>
          <button type="button" class="icon-close" data-action="del-preset" title="Delete preset">✕</button>
        </div>
      </div>

      <div class="preset-fields">
        <div class="field">
          <label>Video Encoder</label>
          <select data-f="encoder">${ENCODERS.map(e => encOpt(e, p.encoder)).join('')}</select>
        </div>
        ${presetField('Quality (CRF / CQ)', 'quality', p.quality, CH.quality)}
        ${presetField('Encode Speed', 'speed', p.speed, speedsFor(p.encoder))}
        ${presetField('Max Resolution Height', 'maxHeight', p.maxHeight, CH.maxHeight)}
        <div class="field">
          <label>Audio Codec</label>
          <select data-f="audioCodec">${AUDIOS.map(a => encOpt('a:' + a, 'a:' + (p.audioCodec || 'aac'), a)).join('')}</select>
        </div>
        ${presetField('Audio Bitrate', 'audioBitrate', p.audioBitrate, CH.audioBitrate)}
        <div class="field">
          <label>Audio Channels</label>
          <select data-f="audioChannels">${opts(['keep', 'stereo'], p.audioChannels)}</select>
        </div>
        <div class="field">
          <label>Container Format</label>
          <select data-f="container">${opts(['mkv', 'mp4'], p.container)}</select>
        </div>
      </div>
    </article>
  `).join('') || '<div class="empty-state">No presets configured yet. Click "+ New Preset" to create one.</div>';
}

function onPresetChange(e) {
  const t = e.target, f = t.dataset.f;
  if (!f) return;
  const card = t.closest('.preset-card');
  const p = C.presets[card.dataset.n];
  const inp = t.closest('.field').querySelector('input[data-f]');
  markDirty();
  if (f === 'encoder') {
    p.encoder = t.value;
    p.speed = DEFSPEED(t.value);
    p.quality = DEFQ(t.value);
    renderEncWarn();
    return renderPresets();
  }
  if (f === 'audioCodec') {
    p[f] = t.value;
    renderEncWarn();
    return;
  }
  if (t.dataset.pick) {
    if (t.value === '__custom') {
      inp.hidden = false;
      inp.focus();
      return;
    }
    p[f] = NUM.has(f) ? +t.value : t.value;
    inp.value = t.value;
    inp.hidden = true;
    return;
  }
  p[f] = NUM.has(f) ? +t.value : t.value;
}

function toggleAdd(open) {
  $('addWrap').classList.toggle('open', open);
  $('addBtn').hidden = open;
  if (open) {
    $('newPresetName').value = '';
    $('newPresetName').focus();
  }
}

function confirmPreset() {
  const n = $('newPresetName').value.trim();
  if (!n) return toggleAdd(false);
  if (C.presets[n]) {
    msg('Preset "' + n + '" already exists');
    return;
  }
  C.presets[n] = {
    ...Object.values(C.presets)[0] || {
      encoder: 'libx265',
      quality: 26,
      speed: 'medium',
      audioCodec: 'aac',
      audioBitrate: '128k',
      audioChannels: 'keep',
      maxHeight: 0,
      container: 'mkv'
    }
  };
  toggleAdd(false);
  markDirty();
  renderPresets();
  renderLibs();
}

let LIBS = [];
// Jellyfin supplies libraries and their physical locations; the draft stores only assignments and disabled roots.
function renderLibs() {
  const disabled = new Set(C.disabledLocations || []);
  $('libs').innerHTML = LIBS.map(l => `
    <div class="library-card">
      <div class="library-head">
        <strong title="${esc(l.Name)}">${esc(l.Name)}</strong>
        <select data-id="${esc(l.ItemId)}">
          <option value="">off</option>
          ${Object.keys(C.presets).map(n => `<option${C.libraries[l.ItemId] === n ? ' selected' : ''}>${esc(n)}</option>`).join('')}
        </select>
      </div>
      <div class="location-list">
        ${(l.Locations || []).map(root => `
          <label class="check-row" title="${esc(root)}">
            <input type="checkbox" data-root="${esc(root)}"${disabled.has(root) ? '' : ' checked'}>
            <span>${esc(root)}</span>
          </label>
        `).join('')}
      </div>
    </div>
  `).join('') || '<div class="empty-state">No libraries loaded. Check your Jellyfin URL &amp; API key in Engine Settings.</div>';
}

function onLibChange(e) {
  if (e.target.dataset.root != null) {
    const disabled = new Set(C.disabledLocations || []), root = e.target.dataset.root;
    e.target.checked ? disabled.delete(root) : disabled.add(root);
    C.disabledLocations = [...disabled];
    return markDirty();
  }
  if (!e.target.dataset.id) return;
  if (e.target.value) C.libraries[e.target.dataset.id] = e.target.value;
  else delete C.libraries[e.target.dataset.id];
  markDirty();
}

async function save() {
  const focusedRename = document.activeElement?.dataset?.rename ? document.activeElement : null;
  if (focusedRename) commitRename(focusedRename);
  try {
    C = await api('config', 'PUT', C);
    clearDirty();
    renderSettings();
    await loadLibs();
    msg('Settings saved');
  } catch (e) {
    msg(e.message, true);
  }
}

// Server commands. Errors bubble to the delegated click handler unless handled for a custom message.
async function loadLibs() {
  try {
    LIBS = await api('libraries');
  } catch (e) {
    LIBS = [];
    msg('Jellyfin: ' + e.message, true);
  }
  renderLibs();
}

function renderEncWarn() {
  $('encwarn').innerHTML = Object.entries(C.presets).filter(([, p]) => ENCS[p.encoder] && !ENCS[p.encoder].ok)
    .map(([n, p]) => `⚠ Preset “${esc(n)}” uses ${esc(p.encoder)}, which is unavailable here: ${esc(ENCS[p.encoder].reason)}`)
    .concat(Object.entries(C.presets).filter(([, p]) => ENCS['a:' + (p.audioCodec || 'aac')] && !ENCS['a:' + (p.audioCodec || 'aac')].ok)
      .map(([n, p]) => `⚠ Preset “${esc(n)}” uses audio codec ${esc(p.audioCodec || 'aac')}, which is unavailable here: ${esc(ENCS['a:' + (p.audioCodec || 'aac')].reason)}`)).join('<br>');
}

async function testEncs() {
  $('tenc').textContent = 'Testing…';
  await api('encoders/test', 'POST', {});
  refresh();
}

async function scan() {
  msg('Analyzing library files…', true);
  try {
    await api('scan', 'POST', {});
  } catch (e) {
    msg(e.message, true);
  }
  refresh();
}

let paused = false;
async function pause() {
  paused = !paused;
  $('pz').textContent = paused ? 'Resume' : 'Pause';
  $('liveStateText').textContent = paused ? 'Engine Paused' : 'Engine Active';
  $('liveState').classList.toggle('paused', paused);
  await api('pause', 'POST', { paused });
  refresh();
}

async function cancel(id, btn) {
  btn.closest('.job-card').classList.add('is-cancelling');
  await api('cancel/' + id, 'POST', {});
  refresh();
}

async function clearQueue() {
  if (!confirm('Remove all waiting jobs? The currently running job will continue.')) return;
  const { cleared } = await api('queue/clear', 'POST', {});
  msg('Cleared ' + cleared + ' waiting job' + (cleared === 1 ? '' : 's'));
  refresh();
}

async function retry(id, btn) {
  btn.disabled = true;
  try {
    await api('retry/' + id, 'POST', {});
    msg('Failed job queued again');
  } catch (e) {
    msg(e.message, true);
  }
  refresh();
}

function renderLog() {
  const logBox = $('log');
  if (!logBox) return;
  const q = $('logFilter')?.value.trim().toLowerCase() || '';
  const lines = q ? rawLogLines.filter(l => l.toLowerCase().includes(q)) : rawLogLines;
  const atEnd = logBox.scrollTop + logBox.clientHeight >= logBox.scrollHeight - 20;
  const next = lines.join('\n');
  if (logBox.textContent !== next) {
    logBox.textContent = next;
    if (atEnd) logBox.scrollTop = logBox.scrollHeight;
  }
}

function splitPath(fullPath) {
  const parts = String(fullPath).split(/[/\\]/);
  const file = parts.pop() || fullPath;
  const dir = parts.join('/');
  return { file, dir };
}

function renderHistoryTable(rows) {
  if (!rows.length) {
    return '<tbody><tr><td class="empty-state empty-cell">No completed jobs yet</td></tr></tbody>';
  }
  return '<thead><tr><th>File</th><th>Status</th><th>Details</th><th>Original</th><th>New</th><th>Saved</th><th></th></tr></thead><tbody>'
    + rows.map(h => `<tr>
      <td class="path-cell">${esc(h.path)}</td>
      <td><span class="badge ${esc(h.status)}">${esc(h.status)}</span></td>
      <td class="mut">${esc(h.note)}</td>
      <td class="num-cell">${fileSize(h.originalBytes)}</td>
      <td class="num-cell">${fileSize(h.outputBytes)}</td>
      <td class="num-cell">${h.savedBytes ? fileSize(h.savedBytes) : '—'}</td>
      <td class="action-cell">${h.status === 'failed' && h.id && h.preset ? `<button type="button" class="btn btn-secondary" data-action="retry" data-id="${Number(h.id) || 0}">Retry</button>` : ''}</td>
    </tr>`).join('')
    + '</tbody>';
}

let lastQueueSig = '', lastHistSig = '';

// Polling replaces only sections whose serialized data changed, preserving scroll and focus elsewhere.
async function refresh() {
  const s = await api('state');
  $('saved').textContent = gb(s.saved);
  paused = s.paused;
  $('tenc').textContent = s.testing ? 'Testing…' : 'Test Hardware & Software Encoders';
  $('scanBtn').disabled = s.scanning;
  $('scanBtn').textContent = s.scanning ? 'Analyzing…' : 'Scan Libraries';

  if (JSON.stringify(s.encoders) !== JSON.stringify(ENCS)) {
    ENCS = s.encoders;
    renderPresets();
  }
  renderEncWarn();

  $('pz').textContent = paused ? 'Resume' : 'Pause';
  $('liveStateText').textContent = paused ? 'Engine Paused' : 'Engine Active';
  $('liveState').classList.toggle('paused', paused);

  rawLogLines = s.log;
  renderLog();

  const totalJobs = s.jobCount ?? s.jobs.length;
  const runningCount = s.jobs.filter(j => j.status === 'running').length;
  const queuedCount = s.jobs.filter(j => j.status === 'queued').length;
  $('clearQueueBtn').disabled = queuedCount === 0;

  $('mJobs').textContent = totalJobs;
  $('kpiQueueState').textContent = runningCount > 0 ? `${runningCount} RUNNING` : totalJobs > 0 ? 'QUEUED' : 'IDLE';
  $('qn-dock').textContent = s.jobCount > s.jobs.length ? `${s.jobs.length}/${s.jobCount}` : totalJobs;

  const scanSummary = s.scanning
    ? `<span class="badge running">Scanning ${s.scanProgress.checked}</span><span>${s.scanProgress.skipped} matched</span>`
    : '';
  $('qSummary').innerHTML = (totalJobs
    ? `<span class="badge done">${runningCount} running</span><span class="badge skipped">${queuedCount} waiting</span><span>${paused ? 'Paused' : 'Active'}</span>`
    : '<span>No active or waiting jobs</span>') + scanSummary;

  if (s.scanning) {
    msg(`Analyzing files… ${s.scanProgress.checked} checked, ${s.scanProgress.queued} queued, ${s.scanProgress.skipped} already match`, true);
  } else if ($('msg').textContent.startsWith('Analyzing')) {
    msg('Scan complete');
  }

  const qSig = JSON.stringify(s.jobs);
  if (qSig !== lastQueueSig) {
    lastQueueSig = qSig;
    $('queueList').innerHTML = s.jobs.length
      ? s.jobs.map(j => {
          const { file, dir } = splitPath(j.path);
          const isRunning = j.status === 'running';
          return `
            <div class="job-card ${isRunning ? 'is-running' : ''}">
              <div class="job-top">
                <div class="job-file-wrap">
                  <span class="job-filename" title="${esc(j.path)}">${esc(file)}</span>
                  <span class="job-dir" title="${esc(dir)}">${esc(dir)}</span>
                </div>
                <button type="button" class="icon-close" data-action="cancel" data-id="${Number(j.id) || 0}" title="Cancel job">✕</button>
              </div>
              <div class="job-meta">
                <span class="badge">${esc(j.preset)}</span>
                ${(j.analysis?.length ? j.analysis : ['preset check']).map(x => `<span class="reason-tag">${esc(x)}</span>`).join('')}
              </div>
              ${isRunning
                ? `<div class="job-progress-row"><progress max="100" value="${Math.max(0, Math.min(100, Number(j.progress) || 0))}"></progress><span>${Math.round(Number(j.progress) || 0)}%</span></div>`
                : `<div><span class="badge ${esc(j.status)}">${esc(j.status)}</span></div>`}
            </div>
          `;
        }).join('')
      : '<div class="empty-state">Queue is empty.<br>Click "Scan Libraries" to analyze media.</div>';
  }

  const hSig = JSON.stringify(s.history);
  if (hSig !== lastHistSig) {
    lastHistSig = hSig;
    $('hist').innerHTML = renderHistoryTable(s.history);
    $('histPreview').innerHTML = renderHistoryTable(s.history.slice(0, 6));
  }
}

function openHelp(showModal) {
  $('helpOverlay').classList.toggle('open', showModal);
}

// One delegated handler covers static and dynamically-rendered controls without inline JavaScript.
function onAction(e) {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const act = t.dataset.action;
  if (act === 'pause') return pause();
  if (act === 'scan') return scan();
  if (act === 'tab') return switchTab(t.dataset.tab);
  if (act === 'help') return openHelp(t.dataset.help !== 'close');
  if (act === 'revert') return revertChanges();
  if (act === 'save') return save();
  if (act === 'test-enc') return testEncs();
  if (act === 'add-open') return toggleAdd(true);
  if (act === 'add-close') return toggleAdd(false);
  if (act === 'add-create') return confirmPreset();
  if (act === 'reload-libs') return loadLibs();
  if (act === 'clear-queue') return clearQueue();
  if (act === 'cancel') return cancel(t.dataset.id, t);
  if (act === 'retry') return retry(t.dataset.id, t);
  if (act === 'dup-preset') return duplicatePreset(t.closest('.preset-card').dataset.n);
  if (act === 'del-preset') {
    delete C.presets[t.closest('.preset-card').dataset.n];
    markDirty();
    renderPresets();
    renderEncWarn();
    renderLibs();
  }
}

let gChord = false, gTimer = null;
document.addEventListener('keydown', e => {
  if (e.target.dataset && e.target.dataset.rename) {
    if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); return; }
    if (e.key === 'Escape') { e.target.value = e.target.dataset.orig; e.target.blur(); return; }
  }
  if (e.target.id === 'newPresetName') {
    if (e.key === 'Enter') { confirmPreset(); return; }
    if (e.key === 'Escape') { toggleAdd(false); return; }
  }
  if (e.key === 'Escape') {
    openHelp(false);
    toggleAdd(false);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    save();
    return;
  }
  const tag = document.activeElement?.tagName;
  const typing = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
  if (typing || $('helpOverlay').classList.contains('open')) return;

  const k = e.key.toLowerCase();
  if (k === 'g') {
    gChord = true;
    clearTimeout(gTimer);
    gTimer = setTimeout(() => { gChord = false; }, 900);
    return;
  }
  if (gChord && k === 's') {
    gChord = false;
    scan();
    return;
  }
  if (e.code === 'Space') {
    e.preventDefault();
    pause().catch(reportError);
  } else if (e.key === '?') {
    e.preventDefault();
    openHelp(true);
  }
});

document.addEventListener('click', e => Promise.resolve(onAction(e)).catch(reportError));
document.addEventListener('focusout', e => {
  if (e.target.dataset && e.target.dataset.rename) commitRename(e.target);
});
$('helpOverlay').addEventListener('click', e => {
  if (e.target === e.currentTarget) openHelp(false);
});
$('logFilter').addEventListener('input', renderLog);
$('settings').addEventListener('input', onSettingsInput);
$('settings').addEventListener('change', onSettingsChange);
$('presets').addEventListener('change', onPresetChange);
$('libs').addEventListener('change', onLibChange);

async function poll() {
  try { await refresh(); } catch (e) { reportError(e); }
  setTimeout(poll, 2000);
}

(async () => {
  try {
    C = (await api('state')).cfg;
    savedSnapshot = JSON.stringify(C);
    renderSettings();
    renderPresets();
    loadLibs().catch(reportError);
    poll();
  } catch (e) { reportError(e); }
})();
