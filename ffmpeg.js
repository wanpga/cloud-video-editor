'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');

function runFFmpeg(args, durationSec, onProgress) {
  return new Promise((resolve, reject) => {
    const full = ['-hide_banner', '-nostdin', '-y', ...args, '-threads', '2', '-progress', 'pipe:1', '-nostats', '-v', 'error'];
    const proc = spawn('ffmpeg', full);
    let stderr = '';
    let buf = '';
    proc.stderr.on('data', d => { stderr += d; if (stderr.length > 8000) stderr = stderr.slice(-8000); });
    proc.stdout.on('data', d => {
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const m = line.match(/^out_time_us=(\d+)/);
        if (m && durationSec > 0 && onProgress) {
          onProgress(Math.min(0.99, parseInt(m[1], 10) / 1e6 / durationSec));
        }
      }
    });
    proc.on('error', reject);
    proc.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-1500)}`));
    });
  });
}

function probe(file) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffprobe', ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', file]);
    let out = '', err = '';
    proc.stdout.on('data', d => out += d);
    proc.stderr.on('data', d => err += d);
    proc.on('error', reject);
    proc.on('close', code => {
      if (code !== 0) return reject(new Error(`ffprobe exit ${code}: ${err.slice(-500)}`));
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
  });
}

class JobQueue {
  constructor() {
    this.jobs = new Map();
    this.pending = [];
    this.running = false;
  }
  create(type, meta) {
    const id = crypto.randomUUID();
    const job = { id, type, status: 'queued', progress: 0, result: null, error: null, meta, createdAt: Date.now() };
    this.jobs.set(id, job);
    return job;
  }
  enqueue(job, fn) {
    this.pending.push({ job, fn });
    this._drain();
    return job;
  }
  async _drain() {
    if (this.running) return;
    const next = this.pending.shift();
    if (!next) return;
    this.running = true;
    const { job, fn } = next;
    job.status = 'running';
    const t0 = Date.now();
    console.log(`[job ${job.type}] start ${job.id}`);
    try {
      job.result = await fn(p => { job.progress = p; });
      job.progress = 1;
      job.status = 'done';
      console.log(`[job ${job.type}] done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    } catch (e) {
      job.status = 'error';
      job.error = String(e.message || e);
      console.log(`[job ${job.type}] error: ${job.error.slice(0, 200)}`);
    }
    this.running = false;
    this._drain();
  }
  get(id) { return this.jobs.get(id); }
}

const clamp = (v, lo, hi, dflt) => {
  if (v === null || v === undefined || v === '') return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};

// 视角投影：水平 FOV 给定，按输出宽高比推导垂直 FOV
function vfov(hfovDeg, w, h) {
  const r = Math.tan(hfovDeg * Math.PI / 360) * h / w;
  return 2 * Math.atan(r) * 180 / Math.PI;
}

function reframeFilter(yaw, pitch, hfov, w, h) {
  return `v360=equirect:rectilinear:yaw=${yaw}:pitch=${pitch}:h_fov=${hfov}:v_fov=${vfov(hfov, w, h).toFixed(3)}:w=${w}:h=${h}`;
}

function stitchFilter(fov) {
  return `v360=dfisheye:equirect:ih_fov=${fov}:iv_fov=${fov}`;
}

module.exports = { runFFmpeg, probe, JobQueue, clamp, reframeFilter, stitchFilter, vfov };