// claude-tabs: Claude Code terminals in tabs + a notes panel per tab.
// Listens on 127.0.0.1 only. Each tab is a real PTY. State lives in ~/.claude-tabs/
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawn: cpSpawn } = require('child_process');
const pty = require('node-pty');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 4577);
const HOST = '127.0.0.1';
const DATA_DIR = process.env.CLAUDE_TABS_DIR || path.join(os.homedir(), '.claude-tabs');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const TOKEN_FILE = path.join(DATA_DIR, 'token');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BUF = 300_000;

fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

// ---------- token (stable across restarts, 0600) ----------
let TOKEN;
try { TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
if (!TOKEN) {
  TOKEN = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(TOKEN_FILE, TOKEN, { mode: 0o600 });
}
const tokenOk = (v) => {
  if (!v) return false;
  const a = Buffer.from(String(v)), b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const cookieToken = (req) => {
  const m = /(?:^|;\s*)ct=([^;]+)/.exec(req.headers.cookie || '');
  return m && m[1];
};
const hostOk = (req) => {
  const h = req.headers.host;
  return h === `${HOST}:${PORT}` || h === `localhost:${PORT}`;
};
const originOk = (req) => {
  const o = req.headers.origin;
  return !o || o === `http://${HOST}:${PORT}` || o === `http://localhost:${PORT}`;
};

// ---------- state ----------
let state = { tabs: [], active: null };
try { state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch {}
state.tabs ||= [];
// tab status colors (chosen by the user): green = working, orange = waiting for you
state.settings = {
  colors: { working: '#8fd19e', waiting: '#f4a259', ...((state.settings && state.settings.colors) || {}) },
  alpha: state.settings && typeof state.settings.alpha === 'number' ? state.settings.alpha : 0.4,
};
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, STATE_FILE);
  }, 150);
}
function saveNow() {
  clearTimeout(saveTimer);
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
}

// ---------- binaries ----------
function which(cmd) {
  try { return execFileSync('/bin/sh', ['-lc', `command -v ${cmd}`], { encoding: 'utf8' }).trim(); } catch { return null; }
}
const CLAUDE_BIN = which('claude');
const SHELL_BIN = process.env.SHELL || '/bin/zsh';

// ---------- repos (same logic as the `run` / _angle_repo shell functions) ----------
const ANGLE_REPOS = process.env.ANGLE_REPOS || path.join(os.homedir(), 'Developer', 'angle-health');
const SANTI_HOME = process.env.SANTI_HOME || path.join(os.homedir(), 'Developer', 'santi');
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
function listRepos() {
  let names = [];
  try { names = fs.readdirSync(ANGLE_REPOS).filter((n) => !n.startsWith('.') && isDir(path.join(ANGLE_REPOS, n))); } catch {}
  return ['santi', ...names.filter((n) => n !== 'santi').sort()];
}
// exact match first; else a unique prefix; if several match and the shortest is a prefix of all
// (base repo + its worktrees) the base is used. Same as _angle_repo.
function resolveRepo(q) {
  q = String(q || '').trim();
  if (!q) return { none: true };
  if (q === 'santi') return { repo: 'santi', dir: SANTI_HOME };
  if (isDir(path.join(ANGLE_REPOS, q)) && !q.includes('/')) return { repo: q, dir: path.join(ANGLE_REPOS, q) };
  if (q.includes('/')) return { none: true };
  const matches = listRepos().filter((n) => n !== 'santi' && n.startsWith(q));
  if (matches.length > 1) {
    const base = matches.reduce((a, b) => (b.length < a.length ? b : a));
    if (matches.every((m) => m.startsWith(base))) return { repo: base, dir: path.join(ANGLE_REPOS, base) };
    return { ambiguous: matches };
  }
  if (matches.length === 1) return { repo: matches[0], dir: path.join(ANGLE_REPOS, matches[0]) };
  return { none: true };
}

// ---------- PTYs ----------
const ptys = new Map(); // id -> { p, buf, lastOut, exited, code, sockets:Set }

function childEnv(tab) {
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID']) delete env[k];
  if (tab.kind !== 'shell') env.CLAUDE_TABS_TAB = tab.id; // hooks use it to report which tab they belong to
  return env;
}

// ---------- hooks: exact "working" / "waiting for you" state ----------
// Passed to each session with `--settings` (verified: they ADD to the project hooks, they don't replace them).
// Verified with a real session: UserPromptSubmit and Stop fire; pressing Esc fires
// Interrupt and NOT Stop. Notification/PermissionRequest could not be triggered in testing (unverified).
const HOOKS_FILE = path.join(DATA_DIR, 'hooks-settings.json');
const HOOK_EVENTS = {
  UserPromptSubmit: 'working', PostToolUse: 'working',
  Stop: 'waiting', Interrupt: 'waiting', Notification: 'waiting',
  PermissionRequest: 'needs', // 'needs' = needs you even with background tasks running
};
function writeHooksFile() {
  const hooks = {};
  for (const ev of Object.keys(HOOK_EVENTS)) {
    // synchronous with a short timeout: keeps events in order and never hangs Claude.
    // Stop also sends its JSON on stdin: it carries `background_tasks` (what is still running).
    const body = ev === 'Stop' ? '-H "Content-Type: application/json" --data-binary @- ' : '';
    const command = `[ -n "$CLAUDE_TABS_TAB" ] && curl -s -m 1 -X POST -H "X-Claude-Tabs-Token: $(cat "${TOKEN_FILE}")" ${body}"http://127.0.0.1:${PORT}/api/hook?tab=$CLAUDE_TABS_TAB&event=${ev}" >/dev/null 2>&1; true`;
    hooks[ev] = [{ hooks: [{ type: 'command', command }] }];
  }
  fs.writeFileSync(HOOKS_FILE, JSON.stringify({ hooks }, null, 2), { mode: 0o600 });
}
writeHooksFile();

function startPty(tab, cols = 120, rows = 32, forceNewSession = false) {
  const old = ptys.get(tab.id);
  if (old && !old.exited) return old;
  let file, args;
  const claudeArgs = [
    ...((tab.started && !forceNewSession) ? ['--resume', tab.sessionId] : ['--session-id', tab.sessionId, '-n', tab.name]),
    '--settings', HOOKS_FILE,
  ];
  const resuming = claudeArgs[0] === '--resume';
  if (tab.kind === 'shell') {
    file = SHELL_BIN; args = ['-l'];
  } else if (tab.repo) {
    // Runs your `run claude <repo>` shell function exactly: resolves the repo,
    // cds into the folder and applies ANGLE_CLAUDE_FLAGS. Extra args go through "$@".
    file = '/bin/zsh'; args = ['-ic', 'run claude "$@"', '_', tab.repo, ...claudeArgs];
  } else {
    if (!CLAUDE_BIN) throw new Error('cannot find the "claude" binary in PATH');
    file = CLAUDE_BIN; args = claudeArgs;
  }
  const cwd = fs.existsSync(tab.cwd) ? tab.cwd : os.homedir();
  const rec = { p: null, buf: '', lastOut: 0, exited: false, code: null, hook: null, sockets: old ? old.sockets : new Set(), t0: Date.now() };
  rec.p = pty.spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env: childEnv(tab) });
  ptys.set(tab.id, rec);
  if (tab.kind !== 'shell' && !tab.started) { tab.started = true; save(); }
  rec.p.onData((d) => {
    rec.lastOut = Date.now();
    rec.buf += d;
    if (rec.buf.length > MAX_BUF) rec.buf = rec.buf.slice(-MAX_BUF);
    for (const ws of rec.sockets) if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'out', d }));
  });
  rec.p.onExit(({ exitCode }) => {
    rec.exited = true; rec.code = exitCode;
    // if "--resume" failed right away (session without a conversation), start with --session-id
    if (tab.kind !== 'shell' && !forceNewSession && exitCode !== 0 && Date.now() - rec.t0 < 5000 && resuming) {
      startPty(tab, cols, rows, true);
      return;
    }
    for (const ws of rec.sockets) if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'exit', code: exitCode }));
  });
  return rec;
}

function killPty(id) {
  const r = ptys.get(id);
  if (r && !r.exited) { try { r.p.kill(); } catch {} }
  ptys.delete(id);
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const VENDOR = {
  '/vendor/xterm.js': 'node_modules/@xterm/xterm/lib/xterm.js',
  '/vendor/xterm.css': 'node_modules/@xterm/xterm/css/xterm.css',
  '/vendor/addon-fit.js': 'node_modules/@xterm/addon-fit/lib/addon-fit.js',
};

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 2_000_000) { reject(new Error('body grande')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
  });
}
// How many background tasks are really still alive. "shell" tasks are cross-checked against child processes
// (if the user killed one with /tasks no event arrives); if it can't be verified (subagents), trust the Stop.
function descendantCommands(rootPid) {
  let out = '';
  try { out = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }); } catch { return null; }
  const kids = new Map(), cmd = new Map();
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]), ppid = Number(m[2]);
    cmd.set(pid, m[3]);
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  const res = [], stack = [rootPid];
  while (stack.length) { const p = stack.pop(); for (const k of kids.get(p) || []) { res.push(cmd.get(k)); stack.push(k); } }
  return res;
}
function bgCount(r) {
  if (!r || r.exited || !r.bgTasks || !r.bgTasks.length) return 0;
  let procs, alive = 0;
  for (const t of r.bgTasks) {
    if (t.type !== 'shell' || !t.command) { alive++; continue; }
    if (procs === undefined) procs = descendantCommands(r.p.pid);
    if (procs === null) { alive++; continue; } // couldn't inspect processes: trust the Stop
    const needle = t.command.slice(0, 60);
    if (procs.some((c) => c.includes(needle))) alive++;
  }
  return alive;
}
const publicTab = (t) => {
  const r = ptys.get(t.id);
  return { id: t.id, name: t.name, cwd: t.cwd, repo: t.repo || '', kind: t.kind, notes: t.notes || '', link: t.link || '', archived: !!t.archived, hook: r && r.hook ? r.hook : null, bg: bgCount(r), lastOut: r ? r.lastOut : 0, running: !!r && !r.exited, exited: !!r && r.exited };
};

// Canonical key of a link, to recognize "the same thread" even if the URL changes.
// Slack: https://ws.slack.com/archives/C123/p1700000000123456?thread_ts=1700000000.123456&cid=C123
// If it has thread_ts the thread wins (even if the link points to a reply); otherwise the message ts.
function linkKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let u;
  try { u = new URL(s); } catch { return ''; }
  const m = /^\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})$/i.exec(u.pathname);
  if (m && /(^|\.)slack\.com$/i.test(u.hostname)) {
    const ts = u.searchParams.get('thread_ts') || `${m[2]}.${m[3]}`;
    return `slack:${u.hostname.toLowerCase()}:${m[1].toUpperCase()}:${ts}`;
  }
  return `url:${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '')}${u.search}`;
}
const findByLink = (key, exceptId) => key ? state.tabs.find((t) => t.linkKey === key && t.id !== exceptId) : null;
const visibleTabs = () => state.tabs.filter((t) => !t.archived);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (!hostOk(req)) { res.writeHead(403); return res.end('host'); }

  // login via URL with token -> cookie
  if (url.pathname === '/' && url.searchParams.has('t')) {
    if (tokenOk(url.searchParams.get('t'))) {
      res.writeHead(302, { 'Set-Cookie': `ct=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`, Location: '/' });
      return res.end();
    }
    res.writeHead(403); return res.end('token');
  }
  // Claude hooks report state with a POST + token header (no cookie or Origin)
  if (url.pathname === '/api/hook' && req.method === 'POST') {
    if (!tokenOk(req.headers['x-claude-tabs-token'])) { res.writeHead(403); return res.end('token'); }
    const ev = url.searchParams.get('event');
    const st = HOOK_EVENTS[ev];
    const r = ptys.get(url.searchParams.get('tab'));
    let body = {};
    if (ev === 'Stop') { try { body = await readBody(req); } catch {} }
    if (!st || !r || r.exited) { res.writeHead(204); return res.end(); }
    // a generic notification does not override a pending permission request
    if (!(ev === 'Notification' && r.hook === 'needs')) r.hook = st;
    // Stop carries a snapshot of what is still running in the background (shells, subagents…)
    if (ev === 'Stop' && Array.isArray(body.background_tasks)) {
      r.bgTasks = body.background_tasks.filter((t) => t && t.status === 'running')
        .map((t) => ({ type: String(t.type || ''), command: typeof t.command === 'string' ? t.command : '' }));
    }
    res.writeHead(204); return res.end();
  }
  if (!tokenOk(cookieToken(req))) { res.writeHead(401, { 'Content-Type': 'text/plain' }); return res.end('Open the URL with ?t=TOKEN that the server prints.'); }
  if (req.method !== 'GET' && !originOk(req)) { res.writeHead(403); return res.end('origin'); }

  try {
    // API
    if (url.pathname === '/api/tabs' && req.method === 'GET') {
      const vis = visibleTabs();
      if (!vis.some((t) => t.id === state.active)) state.active = vis.length ? vis[0].id : null;
      return json(res, 200, {
        tabs: vis.map(publicTab),
        archived: state.tabs.filter((t) => t.archived).map(publicTab),
        active: state.active, hasClaude: !!CLAUDE_BIN, home: os.homedir(), settings: state.settings,
      });
    }
    if (url.pathname === '/api/settings' && req.method === 'PUT') {
      const b = await readBody(req);
      const hex = /^#[0-9a-f]{6}$/i;
      for (const k of ['working', 'waiting']) {
        const v = b.colors && b.colors[k];
        if (v !== undefined) { if (!hex.test(v)) return json(res, 400, { error: `invalid color for ${k}` }); state.settings.colors[k] = v.toLowerCase(); }
      }
      if (b.alpha !== undefined) {
        const a = Number(b.alpha);
        if (!(a >= 0.1 && a <= 1)) return json(res, 400, { error: 'invalid intensity (0.1 to 1)' });
        state.settings.alpha = a;
      }
      save(); return json(res, 200, state.settings);
    }
    // is there already a tab (open or archived) linked to this link?
    if (url.pathname === '/api/link-lookup' && req.method === 'GET') {
      const raw = url.searchParams.get('link') || '';
      const key = linkKey(raw);
      if (!key) return json(res, 400, { error: 'that does not look like a valid link' });
      const t = findByLink(key);
      return json(res, 200, { tab: t ? publicTab(t) : null });
    }
    // repo autocomplete + how what is being typed would resolve
    if (url.pathname === '/api/repos' && req.method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const r = q.startsWith('/') || q.startsWith('~') ? { path: true } : resolveRepo(q);
      return json(res, 200, { repos: listRepos(), resolved: r.repo ? { repo: r.repo, dir: r.dir } : null, ambiguous: r.ambiguous || null, isPath: !!r.path });
    }
    if (url.pathname === '/api/tabs' && req.method === 'POST') {
      const b = await readBody(req);
      const kind = b.kind === 'shell' ? 'shell' : 'claude';
      // "where" = repo name (like `run claude X`) or a path (/… or ~/…)
      const where = String(b.where ?? b.cwd ?? '').trim();
      let repo = '', cwd;
      if (where && !where.startsWith('/') && !where.startsWith('~')) {
        const r = resolveRepo(where);
        if (r.ambiguous) return json(res, 400, { error: `"${where}" is ambiguous: ${r.ambiguous.join(', ')}` });
        if (!r.repo) return json(res, 400, { error: `repo "${where}" not found in ${ANGLE_REPOS}` });
        repo = r.repo; cwd = r.dir;
        if (!isDir(cwd)) return json(res, 400, { error: `directory does not exist: ${cwd}` });
      } else {
        cwd = (where || os.homedir()).replace(/^~(?=$|\/)/, os.homedir());
        if (!isDir(cwd)) return json(res, 400, { error: `directory does not exist: ${cwd}` });
      }
      const link = String(b.link || '').trim().slice(0, 2000);
      const key = linkKey(link);
      if (link && !key) return json(res, 400, { error: 'the link is not a valid URL' });
      const dup = findByLink(key);
      if (dup) return json(res, 409, { error: `that link is already in the tab "${dup.name}"`, id: dup.id });
      const tab = { id: crypto.randomUUID(), sessionId: crypto.randomUUID(), kind, cwd, repo: kind === 'claude' ? repo : '', name: String(b.name || repo || path.basename(cwd) || 'tab').slice(0, 60), notes: '', link, linkKey: key, started: false, archived: false };
      state.tabs.push(tab); state.active = tab.id; save();
      return json(res, 200, publicTab(tab));
    }
    let m = /^\/api\/tabs\/([\w-]+)(?:\/(notes|restart|unarchive))?$/.exec(url.pathname);
    if (m) {
      const tab = state.tabs.find((t) => t.id === m[1]);
      if (!tab) return json(res, 404, { error: 'tab not found' });
      // DELETE = archive (session, notes and link are kept). ?permanent=1 really deletes it.
      if (!m[2] && req.method === 'DELETE') {
        killPty(tab.id);
        if (url.searchParams.get('permanent') === '1') state.tabs = state.tabs.filter((t) => t.id !== tab.id);
        else tab.archived = true;
        if (state.active === tab.id) { const v = visibleTabs(); state.active = v.length ? v[v.length - 1].id : null; }
        save(); return json(res, 200, { ok: true });
      }
      if (m[2] === 'unarchive' && req.method === 'POST') {
        tab.archived = false; state.active = tab.id; save();
        return json(res, 200, publicTab(tab));
      }
      if (!m[2] && req.method === 'PATCH') {
        const b = await readBody(req);
        if (typeof b.name === 'string') tab.name = b.name.slice(0, 60);
        if (typeof b.link === 'string') {
          const link = b.link.trim().slice(0, 2000);
          const key = linkKey(link);
          if (link && !key) return json(res, 400, { error: 'the link is not a valid URL' });
          const dup = findByLink(key, tab.id);
          if (dup) return json(res, 409, { error: `that link is already in the tab "${dup.name}"`, id: dup.id });
          tab.link = link; tab.linkKey = key;
        }
        save(); return json(res, 200, publicTab(tab));
      }
      if (m[2] === 'notes' && req.method === 'PUT') {
        const b = await readBody(req);
        tab.notes = String(b.notes || '').slice(0, 200_000);
        save(); return json(res, 200, { ok: true });
      }
      if (m[2] === 'restart' && req.method === 'POST') {
        killPty(tab.id); startPty(tab);
        return json(res, 200, publicTab(tab));
      }
    }
    if (url.pathname === '/api/quit' && req.method === 'POST') {
      json(res, 200, { ok: true });
      setTimeout(shutdown, 200); // let the response go out before closing
      return;
    }
    if (url.pathname === '/api/active' && req.method === 'PUT') {
      const b = await readBody(req);
      if (state.tabs.some((t) => t.id === b.id)) { state.active = b.id; save(); }
      return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/order' && req.method === 'PUT') {
      const b = await readBody(req);
      if (Array.isArray(b.ids)) {
        const by = new Map(visibleTabs().map((t) => [t.id, t]));
        const next = b.ids.map((i) => by.get(i)).filter(Boolean);
        if (next.length === by.size) { state.tabs = [...next, ...state.tabs.filter((t) => t.archived)]; save(); }
      }
      return json(res, 200, { ok: true });
    }

    // static files
    if (req.method !== 'GET') { res.writeHead(404); return res.end(); }
    let file;
    if (VENDOR[url.pathname]) file = path.join(__dirname, VENDOR[url.pathname]);
    else {
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      file = path.join(PUBLIC_DIR, rel);
      if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
    }
    const data = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  } catch (e) {
    if (e.code === 'ENOENT') { res.writeHead(404); return res.end('not found'); }
    json(res, 500, { error: String(e.message || e) });
  }
});

// ---------- WebSocket (one per tab) ----------
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  if (url.pathname !== '/ws' || !hostOk(req) || !originOk(req) || !req.headers.origin || !tokenOk(cookieToken(req))) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy();
  }
  const tab = state.tabs.find((t) => t.id === url.searchParams.get('id'));
  if (!tab) { socket.write('HTTP/1.1 404 Not Found\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, (ws) => onSocket(ws, tab, Number(url.searchParams.get('cols')) || 120, Number(url.searchParams.get('rows')) || 32));
});

function onSocket(ws, tab, cols, rows) {
  let rec;
  try { rec = startPty(tab, cols, rows); } catch (e) { ws.send(JSON.stringify({ t: 'out', d: `\r\n[error] ${e.message}\r\n` })); return ws.close(); }
  rec.sockets.add(ws);
  if (rec.buf) ws.send(JSON.stringify({ t: 'out', d: rec.buf }));
  if (rec.exited) ws.send(JSON.stringify({ t: 'exit', code: rec.code }));
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const r = ptys.get(tab.id);
    if (!r || r.exited) return;
    if (m.t === 'in' && typeof m.d === 'string') r.p.write(m.d);
    else if (m.t === 'resize' && m.cols > 0 && m.rows > 0) { try { r.p.resize(Math.min(m.cols, 500), Math.min(m.rows, 200)); } catch {} }
  });
  ws.on('close', () => { const r = ptys.get(tab.id); if (r) r.sockets.delete(ws); rec.sockets.delete(ws); });
}

// ---------- startup / shutdown ----------
server.listen(PORT, HOST, () => {
  const url = `http://${HOST}:${PORT}/?t=${TOKEN}`;
  console.log(`claude-tabs listening on ${url}`);
  if (!CLAUDE_BIN) console.log('WARNING: "claude" not found in PATH; only shell tabs will work.');
  if (!process.env.NO_OPEN && process.platform === 'darwin') cpSpawn('open', [url], { stdio: 'ignore', detached: true }).unref();
});
function shutdown() {
  saveNow();
  for (const id of [...ptys.keys()]) killPty(id);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
