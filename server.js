'use strict';
// Project Hub – lokale Projektübersicht. Keine Dependencies, nur Node.
// Das Tool liest Metadaten und führt ausschließlich Befehle aus, die ein
// Projekt selbst definiert (package.json-Scripts oder devhub.json).

const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const PORT = Number(process.env.PORT) || 4777;
const HOST = '127.0.0.1';
const URL_BASE = `http://localhost:${PORT}`;
const DATA_FILE = path.join(__dirname, 'data', 'projects.json');
const INDEX_FILE = path.join(__dirname, 'public', 'index.html');
const MANIFEST = 'devhub.json';
const IS_WIN = process.platform === 'win32';
const MAX_LOG = 400_000;
const MAX_DOC = 400_000;
const DOC_DIRS = ['docs', 'doc'];

// ---------------------------------------------------------------- Speicher

function normPath(p) {
  return path.resolve(String(p).trim().replace(/^"|"$/g, ''));
}
function idOf(s) {
  return crypto.createHash('sha1').update(IS_WIN ? s.toLowerCase() : s).digest('hex').slice(0, 12);
}
function loadStore() {
  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return Array.isArray(data.projects) ? data.projects.filter((p) => typeof p === 'string') : [];
  } catch {
    return [];
  }
}
function saveStore() {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify({ projects: projectPaths }, null, 2));
}
let projectPaths = loadStore();
const findPath = (id) => projectPaths.find((p) => idOf(p) === id);

// ---------------------------------------------------------------- Scan

async function readJson(file) {
  let text = await fsp.readFile(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return JSON.parse(text.replace(/^﻿/, ''));
}

const DEP_STACK = {
  react: 'React', next: 'Next.js', vue: 'Vue', nuxt: 'Nuxt', svelte: 'Svelte',
  '@sveltejs/kit': 'SvelteKit', '@angular/core': 'Angular', astro: 'Astro',
  vite: 'Vite', webpack: 'Webpack', electron: 'Electron', '@tauri-apps/api': 'Tauri',
  '@tauri-apps/cli': 'Tauri', express: 'Express', fastify: 'Fastify',
  typescript: 'TypeScript', tailwindcss: 'Tailwind', 'socket.io': 'Socket.IO',
  ws: 'WebSocket', three: 'three.js', phaser: 'Phaser', 'react-native': 'React Native',
  expo: 'Expo', prisma: 'Prisma', '@prisma/client': 'Prisma', 'better-sqlite3': 'SQLite',
  vitest: 'Vitest', jest: 'Jest', playwright: 'Playwright', '@playwright/test': 'Playwright',
};

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'target', 'out', '.next', '.nuxt',
  '.svelte-kit', '.cache', '.turbo', '.venv', 'venv', '__pycache__', 'coverage',
  'vendor', '.idea', '.vs',
]);

async function lastChange(dir) {
  let best = { time: 0, file: null };
  let budget = 4000;
  async function walk(d, depth) {
    if (budget <= 0 || depth > 6) return;
    let list;
    try { list = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      if (budget <= 0) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await walk(p, depth + 1);
      } else if (e.isFile()) {
        budget--;
        try {
          const s = await fsp.stat(p);
          if (s.mtimeMs > best.time) best = { time: s.mtimeMs, file: path.relative(dir, p).replace(/\\/g, '/') };
        } catch { /* ignorieren */ }
      }
    }
  }
  await walk(dir, 0);
  return best.time ? { time: new Date(best.time).toISOString(), file: best.file } : null;
}

function git(dir, args) {
  return new Promise((resolve) => {
    execFile('git', ['-C', dir, ...args], { windowsHide: true, timeout: 8000 }, (err, out) => resolve(err ? null : out));
  });
}
async function gitInfo(dir) {
  const [log, status] = await Promise.all([
    git(dir, ['log', '-1', '--format=%h%x1f%s%x1f%cI']),
    git(dir, ['status', '--porcelain=v1', '-b']),
  ]);
  if (status == null) return null;
  const lines = status.split('\n').filter(Boolean);
  const head = (lines.shift() || '').replace(/^## /, '');
  const info = {
    branch: head.replace(/^No commits yet on /, '').split('...')[0].split(' ')[0] || '?',
    dirty: lines.length,
    commit: null,
  };
  if (log) {
    const [hash, subject, date] = log.trim().split('\x1f');
    info.commit = { hash, subject, date };
  }
  return info;
}

function parseCargoDeps(text) {
  const deps = [];
  let section = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const sec = line.match(/^\[(.+)\]$/);
    if (sec) { section = sec[1]; continue; }
    if (section !== 'dependencies' && section !== 'dev-dependencies') continue;
    const m = line.match(/^([\w-]+)\s*=\s*(.+)$/);
    if (!m) continue;
    const v = m[2].match(/^"([^"]*)"/) || m[2].match(/version\s*=\s*"([^"]*)"/);
    deps.push({ name: m[1], version: v ? v[1] : '', dev: section === 'dev-dependencies' });
  }
  return deps;
}

// Markdown-Dateien im Projekt-Root und in docs/ – README zuerst.
async function listDocs(dir, entries) {
  const isMd = (n) => /\.(md|markdown)$/i.test(n);
  const rank = (n) => (/^readme\./i.test(n) ? 0 : /^claude\./i.test(n) ? 1 : 2);
  const root = entries.filter(isMd).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const nested = [];
  for (const sub of DOC_DIRS) {
    const real = entries.find((n) => n.toLowerCase() === sub);
    if (!real) continue;
    try {
      const list = await fsp.readdir(path.join(dir, real), { withFileTypes: true });
      nested.push(...list.filter((e) => e.isFile() && isMd(e.name)).map((e) => `${real}/${e.name}`).sort());
    } catch { /* ignorieren */ }
  }
  return [...root, ...nested].slice(0, 60);
}

const SCRIPT_ORDER = ['dev', 'start', 'serve', 'build', 'preview', 'test', 'lint'];
function collectCommands(pkg, manifest, pm) {
  const cmds = [];
  const seen = new Set();
  if (manifest && Array.isArray(manifest.commands)) {
    for (const c of manifest.commands) {
      if (!c || typeof c.run !== 'string' || !c.run.trim()) continue;
      const id = String(c.id || c.label || c.run);
      if (seen.has(id)) continue;
      seen.add(id);
      cmds.push({
        id, label: String(c.label || id), run: c.run.trim(), source: MANIFEST,
        cwd: typeof c.cwd === 'string' ? c.cwd : null,
        longRunning: !!c.longRunning,
        detail: typeof c.description === 'string' ? c.description : null,
      });
    }
  }
  if (pkg && pkg.scripts && typeof pkg.scripts === 'object') {
    const rank = (n) => { const i = SCRIPT_ORDER.indexOf(n.split(':')[0]); return i < 0 ? 99 : i; };
    const names = Object.keys(pkg.scripts)
      .filter((n) => /^[\w:.\-]+$/.test(n) && !seen.has(n))
      .sort((a, b) => rank(a) - rank(b));
    for (const name of names) {
      cmds.push({
        id: name, label: name, run: `${pm} run ${name}`, source: 'package.json', cwd: null,
        longRunning: /^(dev|start|serve|watch|preview)(:|$)/.test(name),
        detail: String(pkg.scripts[name]),
      });
    }
  }
  return cmds;
}

async function scanProject(dir) {
  const project = {
    id: idOf(dir), path: dir, name: path.basename(dir), description: null, tags: [],
    stack: [], packageManager: null, dependencies: [], commands: [], docs: [],
    git: null, lastChange: null, hasManifest: false, manifestError: null, missing: false,
  };
  let entries;
  try { entries = await fsp.readdir(dir); } catch { project.missing = true; return project; }
  const has = (n) => entries.includes(n);

  let pkg = null;
  if (has('package.json')) { try { pkg = await readJson(path.join(dir, 'package.json')); } catch { /* kaputt */ } }
  let manifest = null;
  if (has(MANIFEST)) {
    project.hasManifest = true;
    try { manifest = await readJson(path.join(dir, MANIFEST)); } catch (e) { project.manifestError = e.message; }
  }

  if (manifest && typeof manifest.name === 'string') project.name = manifest.name;
  else if (pkg && typeof pkg.name === 'string' && pkg.name) project.name = pkg.name;
  const desc = (manifest && manifest.description) || (pkg && pkg.description);
  if (typeof desc === 'string' && desc) project.description = desc;
  if (manifest && Array.isArray(manifest.tags)) project.tags = manifest.tags.map(String);

  const stack = new Set();
  if (pkg) {
    stack.add('Node.js');
    project.packageManager = has('pnpm-lock.yaml') ? 'pnpm'
      : has('yarn.lock') ? 'yarn'
      : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm';
    for (const [field, dev] of [['dependencies', false], ['devDependencies', true]]) {
      for (const [name, version] of Object.entries(pkg[field] || {})) {
        project.dependencies.push({ name, version: String(version), dev });
        if (DEP_STACK[name]) stack.add(DEP_STACK[name]);
      }
    }
  }
  if (has('tsconfig.json')) stack.add('TypeScript');
  if (has('Cargo.toml')) {
    stack.add('Rust');
    try { project.dependencies.push(...parseCargoDeps(await fsp.readFile(path.join(dir, 'Cargo.toml'), 'utf8'))); } catch { /* ignorieren */ }
  }
  if (has('src-tauri')) stack.add('Tauri');
  if (has('pyproject.toml') || has('requirements.txt')) stack.add('Python');
  if (has('requirements.txt')) {
    try {
      const text = await fsp.readFile(path.join(dir, 'requirements.txt'), 'utf8');
      for (const line of text.split(/\r?\n/)) {
        const m = line.trim().match(/^([A-Za-z0-9_.\-]+)\s*(?:[=<>~!]=?\s*([^\s;#]+))?/);
        if (m && !line.trim().startsWith('#')) project.dependencies.push({ name: m[1], version: m[2] || '', dev: false });
      }
    } catch { /* ignorieren */ }
  }
  if (has('go.mod')) stack.add('Go');
  if (has('composer.json')) stack.add('PHP');
  if (entries.some((n) => /\.(sln|csproj)$/i.test(n))) stack.add('.NET');
  if (entries.some((n) => /^(Dockerfile|(docker-)?compose\.ya?ml)$/i.test(n))) stack.add('Docker');
  project.stack = [...stack];

  project.commands = collectCommands(pkg, manifest, project.packageManager || 'npm');
  const [gitResult, change, docs] = await Promise.all([
    has('.git') ? gitInfo(dir) : null, lastChange(dir), listDocs(dir, entries)]);
  project.git = gitResult;
  project.docs = docs;
  project.lastChange = change;
  return project;
}

// ---------------------------------------------------------------- Prozesse

const runs = new Map();
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?[^\s"'<>)]*/;

function publicRun(r) {
  return {
    id: r.id, projectId: r.projectId, projectName: r.projectName, commandId: r.commandId,
    label: r.label, run: r.run, status: r.status, exitCode: r.exitCode,
    startedAt: r.startedAt, endedAt: r.endedAt, url: r.url,
  };
}
function emit(run, event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of run.listeners) res.write(msg);
}
function pushOutput(run, text) {
  text = text.replace(ANSI, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!text) return;
  run.chunks.push(text);
  run.size += text.length;
  while (run.size > MAX_LOG && run.chunks.length > 1) run.size -= run.chunks.shift().length;
  if (!run.url) {
    const m = text.match(LOCAL_URL);
    if (m) { run.url = m[0]; emit(run, 'state', publicRun(run)); }
  }
  emit(run, 'out', text);
}

function startRun(project, cmd) {
  const id = idOf(project.id + '\0' + cmd.id);
  const old = runs.get(id);
  if (old && old.status === 'running') return old;

  let cwd = project.path;
  if (cmd.cwd) {
    cwd = path.resolve(project.path, cmd.cwd);
    const rel = path.relative(project.path, cwd);
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('cwd liegt außerhalb des Projektordners');
  }

  const run = {
    id, projectId: project.id, projectName: project.name, commandId: cmd.id, label: cmd.label,
    run: cmd.run, status: 'running', exitCode: null, startedAt: new Date().toISOString(),
    endedAt: null, url: null, chunks: [], size: 0, stopRequested: false,
    listeners: old ? old.listeners : new Set(), child: null,
  };
  runs.set(id, run);
  emit(run, 'reset', '');
  pushOutput(run, `> ${cmd.run}\n  (${cwd})\n\n`);

  const child = spawn(cmd.run, {
    cwd, shell: true, windowsHide: true, detached: !IS_WIN,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
  });
  run.child = child;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', (d) => pushOutput(run, d));
  }
  const finish = (status, code, note) => {
    if (run.status !== 'running') return;
    run.status = status;
    run.exitCode = code;
    run.endedAt = new Date().toISOString();
    pushOutput(run, `\n${note}\n`);
    emit(run, 'state', publicRun(run));
  };
  child.on('error', (e) => finish('failed', null, `[Start fehlgeschlagen: ${e.message}]`));
  child.on('close', (code) => {
    if (run.stopRequested) finish('stopped', code, '[gestoppt]');
    else finish(code === 0 ? 'exited' : 'failed', code, `[beendet mit Code ${code}]`);
  });
  emit(run, 'state', publicRun(run));
  return run;
}

function stopRun(run) {
  if (run.status !== 'running' || !run.child || !run.child.pid) return;
  run.stopRequested = true;
  if (IS_WIN) execFile('taskkill', ['/pid', String(run.child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else { try { process.kill(-run.child.pid, 'SIGTERM'); } catch { /* schon weg */ } }
}

function shutdown() {
  for (const run of runs.values()) stopRun(run);
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---------------------------------------------------------------- Desktop-Helfer

function pickFolder() {
  return new Promise((resolve, reject) => {
    if (!IS_WIN) return reject(new Error('Ordnerdialog gibt es nur unter Windows – Pfad bitte eintippen.'));
    const script = [
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$d.Description = 'Projektordner auswählen'",
      '$o = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }',
      "if ($d.ShowDialog($o) -eq 'OK') { Write-Output $d.SelectedPath }",
    ].join('; ');
    execFile('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { windowsHide: true }, (err, out) => {
      if (err) reject(new Error('Ordnerdialog konnte nicht geöffnet werden.'));
      else resolve(out.trim() || null);
    });
  });
}
function openExternal(target) {
  const [cmd, args] = IS_WIN ? ['explorer.exe', [target]]
    : process.platform === 'darwin' ? ['open', [target]] : ['xdg-open', [target]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

// ---------------------------------------------------------------- HTTP

function send(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 100_000) { reject(new Error('Body zu groß')); req.destroy(); } });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('Ungültiges JSON')); } });
    req.on('error', reject);
  });
}

async function addProjects(body) {
  if (!body.path || typeof body.path !== 'string') throw new Error('Pfad fehlt');
  const root = normPath(body.path);
  const stat = await fsp.stat(root).catch(() => null);
  if (!stat || !stat.isDirectory()) throw new Error(`Kein Ordner: ${root}`);
  let candidates = [root];
  if (body.subfolders) {
    const list = await fsp.readdir(root, { withFileTypes: true });
    candidates = list
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name))
      .map((e) => path.join(root, e.name));
  }
  const known = new Set(projectPaths.map(idOf));
  const added = candidates.filter((p) => !known.has(idOf(p)));
  projectPaths.push(...added);
  saveStore();
  return { added: added.length, skipped: candidates.length - added.length };
}

async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  const body = req.method === 'POST' ? await readBody(req) : {};

  switch (route) {
    case 'GET /api/projects': {
      const projects = await Promise.all(projectPaths.map(scanProject));
      return send(res, 200, { projects, manifest: MANIFEST });
    }
    case 'POST /api/projects/add':
      return send(res, 200, await addProjects(body));
    case 'POST /api/projects/remove':
      projectPaths = projectPaths.filter((p) => idOf(p) !== body.id);
      saveStore();
      return send(res, 200, { ok: true });
    case 'POST /api/pick-folder':
      return send(res, 200, { path: await pickFolder() });
    case 'POST /api/open': {
      const dir = findPath(body.id);
      if (!dir) throw new Error('Projekt nicht gefunden');
      openExternal(dir);
      return send(res, 200, { ok: true });
    }
    case 'GET /api/projects/doc': {
      const dir = findPath(url.searchParams.get('id'));
      if (!dir) throw new Error('Projekt nicht gefunden');
      // Nur Dateien aus der selbst ermittelten Liste – kein freier Pfad vom Client.
      const entries = await fsp.readdir(dir);
      const file = (await listDocs(dir, entries)).find((f) => f === url.searchParams.get('file'));
      if (!file) throw new Error('Dokument nicht gefunden');
      const buf = await fsp.readFile(path.join(dir, file));
      return send(res, 200, {
        file, truncated: buf.length > MAX_DOC,
        text: buf.subarray(0, MAX_DOC).toString('utf8').replace(/^﻿/, ''),
      });
    }
    case 'GET /api/runs':
      return send(res, 200, { runs: [...runs.values()].map(publicRun) });
    case 'POST /api/runs/start': {
      const dir = findPath(body.projectId);
      if (!dir) throw new Error('Projekt nicht gefunden');
      // Befehl wird immer frisch aus dem Projekt gelesen – der Client schickt nur die ID.
      const project = await scanProject(dir);
      const cmd = project.commands.find((c) => c.id === body.commandId);
      if (!cmd) throw new Error('Befehl ist im Projekt nicht (mehr) definiert');
      return send(res, 200, { run: publicRun(startRun(project, cmd)) });
    }
    case 'POST /api/runs/stop': {
      const run = runs.get(body.runId);
      if (run) stopRun(run);
      return send(res, 200, { ok: true });
    }
    case 'POST /api/runs/remove': {
      const run = runs.get(body.runId);
      if (run && run.status === 'running') throw new Error('Läuft noch – erst stoppen');
      if (run) { for (const l of run.listeners) l.end(); runs.delete(body.runId); }
      return send(res, 200, { ok: true });
    }
    case 'GET /api/runs/stream': {
      const run = runs.get(url.searchParams.get('id'));
      if (!run) return send(res, 404, { error: 'Unbekannter Lauf' });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`event: reset\ndata: ${JSON.stringify(run.chunks.join(''))}\n\n`);
      res.write(`event: state\ndata: ${JSON.stringify(publicRun(run))}\n\n`);
      run.listeners.add(res);
      // Listener-Set wandert bei Neustart zum neuen Lauf, daher über die Map aufräumen.
      req.on('close', () => { for (const r of runs.values()) r.listeners.delete(res); run.listeners.delete(res); });
      return;
    }
    default:
      return send(res, 404, { error: 'Nicht gefunden' });
  }
}

const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

const server = http.createServer(async (req, res) => {
  try {
    // Schutz gegen DNS-Rebinding und fremde Webseiten, die lokal Befehle auslösen wollen.
    const host = req.headers.host || '';
    if (!ALLOWED_HOSTS.has(host)) return send(res, 403, { error: 'Host nicht erlaubt' });
    if (req.method !== 'GET') {
      const origin = req.headers.origin;
      const json = (req.headers['content-type'] || '').startsWith('application/json');
      if (req.method !== 'POST' || !json || (origin && origin !== `http://${host}`)) {
        return send(res, 403, { error: 'Anfrage nicht erlaubt' });
      }
    }
    const url = new URL(req.url, `http://${host}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return fs.createReadStream(INDEX_FILE).pipe(res);
    }
    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      res.writeHead(200, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'public, max-age=86400' });
      return fs.createReadStream(path.join(__dirname, 'public', 'favicon.ico')).pipe(res);
    }
    send(res, 404, { error: 'Nicht gefunden' });
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: e.message });
    else res.end();
  }
});

const wantOpen = process.argv.includes('--open');
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Port ${PORT} ist belegt – Project Hub läuft vermutlich schon: ${URL_BASE}`);
    if (wantOpen) openExternal(URL_BASE);
    process.exit(0);
  }
  throw e;
});
server.listen(PORT, HOST, () => {
  console.log(`Project Hub läuft: ${URL_BASE}  (Strg+C beendet, laufende Befehle werden gestoppt)`);
  if (wantOpen) openExternal(URL_BASE);
});
