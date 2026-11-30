'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runFFmpeg, probe, JobQueue, clamp, reframeFilter, stitchFilter } = require('./ffmpeg');

const HOST = '127.0.0.1';
const PORT = 8300;
const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const FILES = path.join(DATA, 'files');
const PUBLIC = path.join(ROOT, 'public');
const STORE = path.join(DATA, 'media.json');
const BROWSE_ROOT = fs.realpathSync(process.env.MEDIA_ROOT || path.dirname(ROOT));
fs.mkdirSync(FILES, { recursive: true });

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILENAME_RE = /^[A-Za-z0-9_.-]+$/;
const EXT_OK = new Set(['.mp4', '.mov', '.mkv', '.webm', '.avi', '.insv']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.json': 'application/json',
};

let media = [];
try { media = JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch {}
const save = () => fs.writeFileSync(STORE, JSON.stringify(media, null, 2));
const queue = new JobQueue();
const mediaDir = id => path.join(FILES, id);
const findMedia = id => media.find(m => m.id === id);

function resolveBrowse(rel) {
  const abs = path.resolve(BROWSE_ROOT, String(rel || ''));
  if (abs !== BROWSE_ROOT && !abs.startsWith(BROWSE_ROOT + path.sep)) return null;
  let real;
  try { real = fs.realpathSync(abs); } catch { return null; }
  if (real !== BROWSE_ROOT && !real.startsWith(BROWSE_ROOT + path.sep)) return null;
  return real;
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', d => {
      buf += d;
      if (buf.length > limit) { reject(new Error('body too large')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(JSON.parse(buf || '{}')); } catch { reject(new Error('invalid json')); } });
    req.on('error', reject);
  });
}

function serveFile(req, res, file) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return json(res, 404, { error: 'not found' });
    const ext = path.extname(file).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };
    const range = req.headers.range;
    if (range) {
      const m = range.match(/^bytes=(\d*)-(\d*)$/);
      if (m) {
        let start = m[1] === '' ? st.size - parseInt(m[2], 10) : parseInt(m[1], 10);
        let end = m[1] === '' ? st.size - 1 : (m[2] === '' ? st.size - 1 : parseInt(m[2], 10));
        start = Math.max(0, start); end = Math.min(st.size - 1, end);
        if (start <= end) {
          res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(file, { start, end }).pipe(res);
        }
      }
    }
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- 媒体管线（全部计算在后端） ----------

async function ingest(m, onProgress) {
  const dir = mediaDir(m.id);
  const original = path.join(dir, m.originalName);
  const proxy = path.join(dir, 'proxy.mp4');
  const thumbs = path.join(dir, 'thumbs.jpg');

  let vf;
  if (m.type === 'dfisheye') vf = `${stitchFilter(m.fov)},scale=1280:640`;
  else if (m.type === 'equirect') vf = 'scale=1280:-2';
  else vf = "scale='min(960,iw)':-2";

  await runFFmpeg(
    ['-i', original, '-vf', vf, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
     '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', proxy],
    m.duration, p => onProgress(p * 0.85));

  const interval = Math.max(m.duration / 60, 0.2);
  await runFFmpeg(
    ['-i', proxy, '-vf', `fps=1/${interval.toFixed(3)},scale=160:-2,tile=10x6`,
     '-frames:v', '1', '-q:v', '5', thumbs],
    m.duration, p => onProgress(0.85 + p * 0.14));

  m.thumbs = { interval, cols: 10, rows: 6, count: Math.min(60, Math.ceil(m.duration / interval)) };
  m.status = 'ready';
  save();
  return { proxyUrl: `/files/${m.id}/proxy.mp4`, thumbsUrl: `/files/${m.id}/thumbs.jpg` };
}

async function registerMedia(id, rawName, type, fov) {
  const dir = mediaDir(id);
  const originalName = 'original' + path.extname(rawName).toLowerCase();
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });

  let info;
  try { info = await probe(path.join(dir, originalName)); }
  catch { cleanup(); throw new Error('无法解析视频文件'); }
  const vs = (info.streams || []).find(s => s.codec_type === 'video');
  if (!vs) { cleanup(); throw new Error('文件中没有视频流'); }

  const m = {
    id, name: path.basename(rawName).slice(0, 120), originalName, type, fov,
    duration: parseFloat(info.format.duration) || 0,
    width: vs.width, height: vs.height,
    hasAudio: (info.streams || []).some(s => s.codec_type === 'audio'),
    status: 'processing', createdAt: Date.now(),
  };
  media.push(m); save();
  const job = queue.create('ingest', { mediaId: id });
  queue.enqueue(job, prog => ingest(m, prog).catch(e => { m.status = 'error'; m.error = String(e.message).slice(0, 300); save(); throw e; }));
  return { mediaId: id, jobId: job.id };
}

async function renderPreview(m, p, onProgress) {
  const dir = mediaDir(m.id);
  const outName = `preview_${crypto.randomUUID().slice(0, 8)}.mp4`;
  const args = ['-ss', p.in.toFixed(3), '-i', path.join(dir, 'proxy.mp4'), '-t', (p.out - p.in).toFixed(3)];
  const vf = m.type === 'flat'
    ? "scale='min(854,iw)':-2"
    : reframeFilter(p.yaw, p.pitch, p.fov, 854, 480);
  args.push('-vf', vf, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28',
    '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart', path.join(dir, outName));
  await runFFmpeg(args, p.out - p.in, onProgress);
  return { url: `/files/${m.id}/${outName}` };
}

async function renderExport(m, p, onProgress) {
  const dir = mediaDir(m.id);
  const outName = `export_${crypto.randomUUID().slice(0, 8)}.mp4`;
  const original = path.join(dir, m.originalName);
  const args = ['-ss', p.in.toFixed(3), '-i', original, '-t', (p.out - p.in).toFixed(3)];

  const filters = [];
  if (m.type === 'dfisheye') filters.push(stitchFilter(m.fov));
  if (p.mode === 'flat' && m.type !== 'flat') {
    filters.push(reframeFilter(p.yaw, p.pitch, p.fov, p.width, p.height));
  }
  if (m.type === 'flat' && (p.width !== m.width || p.height !== m.height)) {
    filters.push(`scale=${p.width}:${p.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`);
  }
  if (filters.length) args.push('-vf', filters.join(','));
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', path.join(dir, outName));
  await runFFmpeg(args, p.out - p.in, onProgress);
  return { url: `/files/${m.id}/${outName}`, name: `${path.parse(m.name).name}_cut.mp4` };
}

// ---------- 路由 ----------

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${HOST}:${PORT}`);
  const p = u.pathname;
  try {
    if (req.method === 'PUT' && p === '/api/upload') {
      const type = ['dfisheye', 'equirect', 'flat'].includes(u.searchParams.get('type')) ? u.searchParams.get('type') : 'equirect';
      const fov = clamp(u.searchParams.get('fov'), 100, 240, 190);
      let rawName = String(req.headers['x-filename'] || 'video.mp4');
      try { rawName = decodeURIComponent(rawName); } catch {}
      const ext = path.extname(rawName).toLowerCase();
      if (!EXT_OK.has(ext)) return json(res, 400, { error: '不支持的文件扩展名: ' + ext });

      const id = crypto.randomUUID();
      const dir = mediaDir(id);
      fs.mkdirSync(dir, { recursive: true });
      const ws = fs.createWriteStream(path.join(dir, 'original' + ext));
      req.pipe(ws);
      await new Promise((resolve, reject) => { ws.on('finish', resolve); ws.on('error', reject); req.on('error', reject); });

      try { return json(res, 200, await registerMedia(id, rawName, type, fov)); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }

    if (req.method === 'GET' && p === '/api/server-files') {
      const rel = u.searchParams.get('path') || '';
      const abs = resolveBrowse(rel);
      if (!abs) return json(res, 400, { error: '路径不存在或超出允许范围' });
      const st = fs.statSync(abs);
      if (!st.isDirectory()) return json(res, 400, { error: '不是目录' });
      const relCur = path.relative(BROWSE_ROOT, abs);
      const dirs = [], files = [];
      for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        const childRel = path.join(relCur, ent.name);
        if (ent.isDirectory()) dirs.push({ name: ent.name, path: childRel });
        else if (ent.isFile() && EXT_OK.has(path.extname(ent.name).toLowerCase())) {
          const fst = fs.statSync(path.join(abs, ent.name));
          files.push({ name: ent.name, path: childRel, size: fst.size, mtime: fst.mtimeMs });
        }
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name));
      files.sort((a, b) => a.name.localeCompare(b.name));
      return json(res, 200, { path: relCur, parent: relCur === '' ? null : path.dirname(relCur) === '.' ? '' : path.dirname(relCur), dirs, files });
    }

    if (req.method === 'POST' && p === '/api/import') {
      const body = await readBody(req);
      const abs = resolveBrowse(body.path);
      if (!abs || !fs.statSync(abs).isFile()) return json(res, 400, { error: '文件不存在或超出允许范围' });
      const rawName = path.basename(abs);
      const ext = path.extname(rawName).toLowerCase();
      if (!EXT_OK.has(ext)) return json(res, 400, { error: '不支持的文件扩展名: ' + ext });
      const type = ['dfisheye', 'equirect', 'flat'].includes(body.type) ? body.type : 'flat';
      const fov = clamp(body.fov, 100, 240, 190);

      const id = crypto.randomUUID();
      const dir = mediaDir(id);
      fs.mkdirSync(dir, { recursive: true });
      const dest = path.join(dir, 'original' + ext);
      try { fs.linkSync(abs, dest); }
      catch (e) {
        if (e.code !== 'EXDEV') { fs.rmSync(dir, { recursive: true, force: true }); return json(res, 400, { error: '无法读取文件: ' + e.code }); }
        fs.copyFileSync(abs, dest);
      }
      try { return json(res, 200, await registerMedia(id, rawName, type, fov)); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }

    if (req.method === 'GET' && p === '/api/media') return json(res, 200, media);

    const mediaMatch = p.match(/^\/api\/media\/([^/]+)$/);
    if (mediaMatch && UUID_RE.test(mediaMatch[1])) {
      const m = findMedia(mediaMatch[1]);
      if (!m) return json(res, 404, { error: 'not found' });
      if (req.method === 'GET') return json(res, 200, m);
      if (req.method === 'DELETE') {
        fs.rmSync(mediaDir(m.id), { recursive: true, force: true });
        media = media.filter(x => x.id !== m.id); save();
        return json(res, 200, { ok: true });
      }
    }

    if (req.method === 'POST' && (p === '/api/preview' || p === '/api/export')) {
      const body = await readBody(req);
      const m = findMedia(String(body.mediaId));
      if (!m || m.status !== 'ready') return json(res, 400, { error: '素材不存在或尚未处理完成' });
      const tIn = clamp(body.in, 0, m.duration, 0);
      const tOut = clamp(body.out, 0, m.duration, m.duration);
      if (tOut - tIn < 0.1) return json(res, 400, { error: '出点必须晚于入点至少 0.1 秒' });
      const params = {
        in: tIn, out: tOut,
        yaw: clamp(body.yaw, -180, 180, 0),
        pitch: clamp(body.pitch, -90, 90, 0),
        fov: clamp(body.fov, 30, 150, 90),
      };
      if (p === '/api/export') {
        params.mode = m.type === 'flat' ? 'flat' : (body.mode === '360' ? '360' : 'flat');
        params.width = Math.round(clamp(body.width, 320, 7680, 1920) / 2) * 2;
        params.height = Math.round(clamp(body.height, 240, 3840, 1080) / 2) * 2;
      }
      const job = queue.create(p === '/api/export' ? 'export' : 'preview', { mediaId: m.id });
      queue.enqueue(job, prog => p === '/api/export' ? renderExport(m, params, prog) : renderPreview(m, params, prog));
      return json(res, 200, { jobId: job.id });
    }

    const jobMatch = p.match(/^\/api\/jobs\/([^/]+)$/);
    if (req.method === 'GET' && jobMatch) {
      const job = queue.get(jobMatch[1]);
      if (!job) return json(res, 404, { error: 'not found' });
      return json(res, 200, job);
    }

    const fileMatch = p.match(/^\/files\/([^/]+)\/([^/]+)$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && fileMatch
        && UUID_RE.test(fileMatch[1]) && FILENAME_RE.test(fileMatch[2])) {
      return serveFile(req, res, path.join(FILES, fileMatch[1], fileMatch[2]));
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      const rel = p === '/' ? 'index.html' : p.slice(1);
      if (FILENAME_RE.test(rel)) {
        const file = path.join(PUBLIC, rel);
        if (file.startsWith(PUBLIC + path.sep)) return serveFile(req, res, file);
      }
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: String(e.message || e).slice(0, 300) });
  }
});

for (const m of media.filter(x => x.status === 'processing')) {
  const job = queue.create('ingest', { mediaId: m.id });
  queue.enqueue(job, prog => ingest(m, prog).catch(e => { m.status = 'error'; m.error = String(e.message).slice(0, 300); save(); throw e; }));
}

server.listen(PORT, HOST, () => {
  console.log(`视频剪辑 demo 已启动: http://${HOST}:${PORT} (仅本机可访问)`);
});