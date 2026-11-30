'use strict';
const $ = id => document.getElementById(id);
const api = async (url, opts) => {
  const r = await fetch(url, opts);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
};
const fmt = t => `${t.toFixed(1)}s`;
const TYPE_LABEL = { dfisheye: '双鱼眼', equirect: '全景', flat: '普通' };

let list = [], cur = null, busy = false;

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 4000);
}

async function pollJob(jobId, onProgress) {
  for (;;) {
    const j = await api(`/api/jobs/${jobId}`);
    if (onProgress) onProgress(j.progress);
    if (j.status === 'done') return j.result;
    if (j.status === 'error') throw new Error(j.error);
    await new Promise(r => setTimeout(r, 700));
  }
}

// ---------- 素材库 ----------
async function refreshList() {
  list = await api('/api/media');
  const ul = $('mediaList');
  ul.innerHTML = '';
  for (const m of list) {
    const li = document.createElement('li');
    const status = m.status === 'ready' ? '' : m.status === 'error' ? ' ⚠ 失败' : ' ⏳ 处理中';
    const name = document.createElement('span');
    name.className = 'mname';
    name.textContent = m.name;
    const info = document.createElement('small');
    info.textContent = `${TYPE_LABEL[m.type]} · ${fmt(m.duration)} · ${m.width}×${m.height}${status}`;
    li.append(name, info);
    li.onclick = () => openMedia(m.id);
    const del = document.createElement('button');
    del.className = 'mini del'; del.textContent = '✕';
    del.onclick = async e => {
      e.stopPropagation();
      await api(`/api/media/${m.id}`, { method: 'DELETE' });
      if (cur && cur.id === m.id) { cur = null; $('editor').classList.add('hidden'); }
      refreshList();
    };
    li.appendChild(del);
    ul.appendChild(li);
  }
  if (list.some(m => m.status === 'processing')) setTimeout(refreshList, 2500);
}

// ---------- 编辑器 ----------
function openMedia(id) {
  const m = list.find(x => x.id === id);
  if (!m) return;
  if (m.status !== 'ready') { toast(m.status === 'error' ? `处理失败: ${m.error || ''}` : '素材仍在后端处理中'); return; }
  cur = m;
  $('editor').classList.remove('hidden');
  $('edTitle').textContent = `编辑：${m.name}`;
  $('proxyVideo').src = `/files/${m.id}/proxy.mp4`;
  $('resultVideo').removeAttribute('src');
  $('resultVideo').load();
  $('downloadLink').classList.add('hidden');
  $('exportHint').textContent = '';
  $('previewHint').textContent = '';

  const flat = m.type === 'flat';
  $('viewControls').classList.toggle('hidden', flat);
  $('modeRow').classList.toggle('hidden', flat);
  $('previewBtn').textContent = flat ? '渲染预览' : '渲染取景预览';
  $('exMode').querySelector('[value="360"]').disabled = flat;
  if (flat) $('exMode').value = 'flat';
  updateResRow();

  for (const r of ['inRange', 'outRange']) {
    $(r).max = m.duration; $(r).value = r === 'inRange' ? 0 : m.duration;
  }
  buildThumbs();
  updateTrim();
}

function buildThumbs() {
  const t = cur.thumbs, box = $('thumbs');
  box.innerHTML = '';
  const W = 80, H = 45;
  box.style.width = `${t.count * W}px`;
  for (let i = 0; i < t.count; i++) {
    const d = document.createElement('div');
    d.className = 'thumb';
    d.style.backgroundImage = `url(/files/${cur.id}/thumbs.jpg)`;
    d.style.backgroundSize = `${t.cols * W}px ${t.rows * H}px`;
    d.style.backgroundPosition = `-${(i % t.cols) * W}px -${Math.floor(i / t.cols) * H}px`;
    d.title = fmt(i * t.interval);
    d.onclick = () => { $('proxyVideo').currentTime = Math.min(i * t.interval, cur.duration - 0.05); };
    box.appendChild(d);
  }
}

function updateTrim() {
  if (!cur) return;
  let a = parseFloat($('inRange').value), b = parseFloat($('outRange').value);
  if (b - a < 0.1) {
    if (document.activeElement === $('inRange')) { a = Math.max(0, b - 0.1); $('inRange').value = a; }
    else { b = Math.min(cur.duration, a + 0.1); $('outRange').value = b; }
  }
  $('inLabel').textContent = fmt(a);
  $('outLabel').textContent = fmt(b);
  const totalW = cur.thumbs.count * 80;
  const region = $('trimRegion');
  region.style.left = `${a / cur.duration * totalW}px`;
  region.style.width = `${(b - a) / cur.duration * totalW}px`;
}

function viewParams() {
  return {
    yaw: parseFloat($('yaw').value),
    pitch: parseFloat($('pitch').value),
    fov: parseFloat($('fov').value),
  };
}

function updateResRow() {
  $('resRow').classList.toggle('hidden', $('exMode').value === '360');
}

async function runJob(btn, post, body, barWrap, bar, hint, onDone) {
  if (busy || !cur) return;
  busy = true; btn.disabled = true;
  barWrap.classList.remove('hidden'); bar.style.width = '0%';
  try {
    const { jobId } = await api(post, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaId: cur.id, ...body }),
    });
    const result = await pollJob(jobId, p => {
      bar.style.width = `${Math.round(p * 100)}%`;
      if (hint) hint.textContent = `后端处理中… ${Math.round(p * 100)}%`;
    });
    if (hint) hint.textContent = '';
    onDone(result);
  } catch (e) { toast(e.message); if (hint) hint.textContent = ''; }
  busy = false; btn.disabled = false;
  setTimeout(() => barWrap.classList.add('hidden'), 800);
}

// ---------- 事件绑定 ----------
$('upType').onchange = () => $('fovRow').classList.toggle('hidden', $('upType').value !== 'dfisheye');
$('upFile').onchange = () => { $('upBtn').disabled = !$('upFile').files.length; };

$('upBtn').onclick = () => {
  const file = $('upFile').files[0];
  if (!file) return;
  $('upBtn').disabled = true;
  $('upBarWrap').classList.remove('hidden');
  $('upBar').style.width = '0%';
  const xhr = new XMLHttpRequest();
  const type = $('upType').value, fov = $('upFov').value;
  xhr.open('PUT', `/api/upload?type=${type}&fov=${fov}`);
  xhr.setRequestHeader('x-filename', encodeURIComponent(file.name));
  xhr.upload.onprogress = e => {
    if (e.lengthComputable) $('upBar').style.width = `${e.loaded / e.total * 50}%`;
  };
  xhr.onload = async () => {
    try {
      const j = JSON.parse(xhr.responseText);
      if (xhr.status !== 200) throw new Error(j.error || '上传失败');
      $('upHint').textContent = '上传完成，后端拼接/转码中…';
      await pollJob(j.jobId, p => {
        $('upBar').style.width = `${50 + p * 50}%`;
        $('upHint').textContent = `后端拼接/转码中… ${Math.round(p * 100)}%`;
      });
      $('upHint').textContent = '';
      await refreshList();
      openMedia(j.mediaId);
    } catch (e) { toast(e.message); $('upHint').textContent = ''; }
    $('upBtn').disabled = false;
    $('upBarWrap').classList.add('hidden');
  };
  xhr.onerror = () => { toast('上传网络错误'); $('upBtn').disabled = false; };
  xhr.send(file);
};

// ---------- 服务端文件浏览 ----------
let srvPath = '', srvSelected = null;

const fmtSize = n => n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(2)} GB` : `${(n / 2 ** 20).toFixed(1)} MB`;

async function browseServer(rel) {
  let j;
  try { j = await api(`/api/server-files?path=${encodeURIComponent(rel)}`); }
  catch (e) { toast(e.message); return; }
  srvPath = j.path; srvSelected = null;
  $('importBtn').disabled = true;
  $('srvPath').textContent = '/' + j.path;
  $('srvUp').disabled = j.parent === null;
  $('srvUp').onclick = () => browseServer(j.parent);
  const ul = $('srvList');
  ul.innerHTML = '';
  for (const d of j.dirs) {
    const li = document.createElement('li');
    li.className = 'dir';
    li.textContent = `📁 ${d.name}`;
    li.onclick = () => browseServer(d.path);
    ul.appendChild(li);
  }
  for (const f of j.files) {
    const li = document.createElement('li');
    li.className = 'file';
    const name = document.createElement('span');
    name.textContent = `🎬 ${f.name}`;
    const size = document.createElement('small');
    size.textContent = fmtSize(f.size);
    li.append(name, size);
    li.onclick = () => {
      srvSelected = f;
      ul.querySelectorAll('.file').forEach(x => x.classList.remove('selected'));
      li.classList.add('selected');
      $('importBtn').disabled = false;
    };
    ul.appendChild(li);
  }
  if (!j.dirs.length && !j.files.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = '（无子目录或视频文件）';
    ul.appendChild(li);
  }
}

$('importBtn').onclick = async () => {
  if (!srvSelected) return;
  $('importBtn').disabled = true;
  $('importBarWrap').classList.remove('hidden');
  $('importBar').style.width = '0%';
  try {
    const j = await api('/api/import', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: srvSelected.path, type: $('upType').value, fov: $('upFov').value }),
    });
    await pollJob(j.jobId, p => {
      $('importBar').style.width = `${Math.round(p * 100)}%`;
      $('importHint').textContent = `后端拼接/转码中… ${Math.round(p * 100)}%`;
    });
    $('importHint').textContent = '';
    await refreshList();
    openMedia(j.mediaId);
  } catch (e) { toast(e.message); $('importHint').textContent = ''; }
  $('importBtn').disabled = !srvSelected;
  $('importBarWrap').classList.add('hidden');
};

$('inRange').oninput = updateTrim;
$('outRange').oninput = updateTrim;
$('setIn').onclick = () => { $('inRange').value = $('proxyVideo').currentTime; updateTrim(); };
$('setOut').onclick = () => { $('outRange').value = $('proxyVideo').currentTime; updateTrim(); };

for (const [id, label, unit] of [['yaw', 'yawLabel', '°'], ['pitch', 'pitchLabel', '°'], ['fov', 'fovLabel', '°']]) {
  $(id).oninput = () => { $(label).textContent = $(id).value + unit; };
}

$('exMode').onchange = updateResRow;

$('previewBtn').onclick = () => runJob(
  $('previewBtn'), '/api/preview',
  { in: parseFloat($('inRange').value), out: parseFloat($('outRange').value), ...viewParams() },
  $('jobBarWrap'), $('jobBar'), $('previewHint'),
  result => {
    $('resultVideo').src = result.url;
    $('resultVideo').play().catch(() => {});
    $('previewHint').textContent = cur.type === 'flat'
      ? '预览渲染完成（低清，仅供确认剪辑点）'
      : '预览渲染完成（854×480 低清，仅供确认取景）';
  });

$('exportBtn').onclick = () => {
  const mode = $('exMode').value;
  const resVal = $('exRes').value;
  const [w, h] = resVal === 'source' ? [cur.width, cur.height] : resVal.split('x').map(Number);
  runJob(
    $('exportBtn'), '/api/export',
    {
      in: parseFloat($('inRange').value), out: parseFloat($('outRange').value),
      mode, width: mode === '360' ? cur.width : w, height: mode === '360' ? cur.height : h,
      ...viewParams(),
    },
    $('jobBarWrap'), $('jobBar'), $('exportHint'),
    result => {
      const a = $('downloadLink');
      a.href = result.url; a.download = result.name;
      a.classList.remove('hidden');
      $('resultVideo').src = result.url;
      $('exportHint').textContent = '导出完成，可下载或直接在右侧播放';
    });
};

refreshList();
browseServer('');