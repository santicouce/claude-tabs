(() => {
  const $ = (id) => document.getElementById(id);
  const S = { tabs: [], archived: [], active: null, home: '', settings: { colors: { working: '#8fd19e', waiting: '#f4a259' }, alpha: 0.4 } };
  const terms = new Map(); // id -> { term, fit, el, ws, retry }
  // Colors taken from the macOS Terminal "Clear Dark" profile (soft blue-gray background,
  // #e0e0e0 text instead of pure white). Terminal.app uses a 95% opaque background with blur; here it is opaque.
  const TERM_THEME = {
    background: '#191d27', foreground: '#e0e0e0', cursor: '#e0e0e0', cursorAccent: '#191d27', selectionBackground: '#273d4c',
    black: '#35424c', red: '#b45648', green: '#6caa71', yellow: '#c4ac62', blue: '#6d96b4', magenta: '#bd7bcd', cyan: '#7ccbcd', white: '#dee5eb',
    brightBlack: '#465c6d', brightRed: '#df6c5a', brightGreen: '#79be7e', brightYellow: '#e5c872', brightBlue: '#67b5ed', brightMagenta: '#d389e5', brightCyan: '#84dde0', brightWhite: '#e5eff5',
  };
  let notesTabId = null, notesTimer = null;

  // ---------- helpers ----------
  async function api(method, url, body) {
    const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined, keepalive: true });
    let data = {}; try { data = await r.json(); } catch {}
    if (!r.ok) { const e = new Error(data.error || `HTTP ${r.status}`); e.status = r.status; e.data = data; throw e; }
    return data;
  }
  const el = (tag, props = {}, ...kids) => {
    const n = Object.assign(document.createElement(tag), props);
    for (const k of kids) n.append(k);
    return n;
  };
  const safeHref = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
  const lastCwd = () => { try { return localStorage.getItem('lastCwd') || S.home; } catch { return S.home; } };
  const setLastCwd = (v) => { try { localStorage.setItem('lastCwd', v); } catch {} };

  // ---------- modal ----------
  function ask(title, fields, okLabel = 'OK', extraTop) {
    return new Promise((resolve) => {
      const box = $('modalBox'); box.replaceChildren();
      const inputs = {};
      const err = el('div', { className: 'err' });
      box.append(el('h3', { textContent: title }));
      if (extraTop) box.append(extraTop);
      for (const f of fields) {
        const inp = el('input', { value: f.value || '', placeholder: f.placeholder || '', spellcheck: false, autocomplete: 'off' });
        inputs[f.key] = inp;
        if (f.label) box.append(el('div', { textContent: f.label, style: 'color:var(--muted);font-size:11px;margin-bottom:2px' }));
        if (f.list) {
          const dl = el('datalist', { id: 'dl-' + f.key });
          for (const v of f.list) dl.append(el('option', { value: v }));
          box.append(dl); inp.setAttribute('list', dl.id);
        }
        box.append(inp);
        if (f.hint) {
          const h = el('div', { style: 'color:var(--muted);font-size:11px;margin:-4px 0 8px;min-height:1.3em' });
          box.append(h);
          let seq = 0;
          const upd = async () => { const s = ++seq; let t = ''; try { t = await f.hint(inp.value.trim()); } catch {} if (s === seq) h.textContent = t; };
          inp.addEventListener('input', upd); upd();
        }
      }
      const done = (v) => { $('modal').classList.remove('show'); resolve(v); };
      const ok = el('button', { className: 'primary', textContent: okLabel });
      const cancel = el('button', { className: 'ghost', textContent: 'Cancel' });
      const submit = () => { const out = {}; for (const k in inputs) out[k] = inputs[k].value.trim(); done(out); };
      ok.onclick = submit; cancel.onclick = () => done(null);
      box.append(err, el('div', { className: 'row' }, cancel, ok));
      box.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } if (e.key === 'Escape') done(null); };
      $('modal').onclick = (e) => { if (e.target === $('modal')) done(null); };
      $('modal').classList.add('show');
      const first = Object.values(inputs)[0]; if (first) { first.focus(); first.select(); }
    });
  }
  function showError(msg) { alert(msg); }

  // ---------- terminals ----------
  function ensureTerm(tab) {
    let t = terms.get(tab.id);
    if (t) return t;
    const host = el('div', { className: 'term' });
    $('terms').append(host);
    const term = new Terminal({
      fontFamily: '"SF Mono", SFMono-Regular, ui-monospace, Menlo, monospace', fontSize: 13, cursorBlink: true,
      scrollback: 10000, allowProposedApi: true, theme: TERM_THEME,
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    t = { term, fit, el: host, ws: null, retry: 0, opened: false };
    terms.set(tab.id, t);
    term.onData((d) => { if (t.ws && t.ws.readyState === 1) t.ws.send(JSON.stringify({ t: 'in', d })); });
    term.onResize(({ cols, rows }) => { if (t.ws && t.ws.readyState === 1) t.ws.send(JSON.stringify({ t: 'resize', cols, rows })); });
    return t;
  }
  function connect(tab) {
    const t = ensureTerm(tab);
    if (t.ws && t.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws?id=${encodeURIComponent(tab.id)}&cols=${t.term.cols}&rows=${t.term.rows}`);
    t.ws = ws;
    ws.onopen = () => { t.retry = 0; t.term.reset(); hideExit(); ws.send(JSON.stringify({ t: 'resize', cols: t.term.cols, rows: t.term.rows })); };
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.t === 'out') t.term.write(m.d);
      else if (m.t === 'exit') { t.exited = true; if (S.active === tab.id) showExit(tab, m.code); }
    };
    ws.onclose = () => {
      if (!terms.has(tab.id) || t.exited) return;
      // reconnect (e.g. the server was restarted)
      t.retry = Math.min(t.retry + 1, 6);
      setTimeout(() => { if (terms.get(tab.id) === t && S.tabs.some((x) => x.id === tab.id)) connect(tab); }, 800 * t.retry);
    };
  }
  function showExit(tab, code) {
    const bar = $('exitBar'); bar.replaceChildren(`The process exited (code ${code}). `);
    const b = el('button', { className: 'mini', textContent: 'Restart' });
    b.onclick = async () => {
      try {
        await api('POST', `/api/tabs/${tab.id}/restart`);
        const t = terms.get(tab.id); t.exited = false; t.ws && t.ws.close(); t.ws = null; t.retry = 0; connect(tab);
      } catch (e) { showError(e.message); }
    };
    bar.append(b); bar.style.display = 'flex';
  }
  function hideExit() { $('exitBar').style.display = 'none'; }
  function fitActive() {
    const t = terms.get(S.active);
    if (!t || !t.el.classList.contains('show')) return;
    try { t.fit.fit(); } catch {}
  }
  new ResizeObserver(fitActive).observe($('terms'));

  // ---------- tabs ----------
  // Claude tab state: 'working' (green) | 'waiting' (orange: waiting for you) | 'dead' | 'off'
  function stateOf(tab) {
    if (tab.kind === 'shell') return 'off';
    if (tab.exited) return 'dead';
    if (!tab.running) return 'off';
    const quiet = Date.now() - tab.lastOut;
    // Exact signal (Claude hooks): UserPromptSubmit/PostToolUse = working; Stop/Interrupt/Notification = waiting.
    // If it says "working" but the console has been silent for 20s (lost hook), don't stay stuck on green.
    if (tab.hook) {
      if (tab.hook === 'working') return quiet < 20000 ? 'working' : 'waiting';
      // Claude finished its turn but something is still running in the background (shell, subagent): working.
      // Exception: 'needs' = it asked for permission, so it needs you even with background tasks running.
      if (tab.hook === 'waiting' && tab.bg > 0) return 'working';
      return 'waiting';
    }
    // No hook has arrived yet (just started): approximate from console activity.
    return quiet < 2500 ? 'working' : 'waiting';
  }
  const rgba = (hex, a) => {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
  };
  function tint(state) {
    const c = S.settings.colors;
    if (state === 'working') return rgba(c.working, S.settings.alpha);
    if (state === 'waiting') return rgba(c.waiting, S.settings.alpha);
    if (state === 'dead') return 'rgba(224, 108, 117, 0.25)';
    return '';
  }
  // Rename: double-click the tab, or use the "rename" button in the side panel.
  // Only changes the name in this tool (not the internal title of the Claude session).
  async function renameTab(tab) {
    const r = await ask('Rename tab', [{ key: 'name', value: tab.name }], 'Save');
    if (!r || !r.name) return;
    try { await api('PATCH', `/api/tabs/${tab.id}`, { name: r.name }); await refresh(); }
    catch (e) { showError(e.message); }
  }
  let tabsSig = '';
  function renderTabs() {
    const sig = JSON.stringify([S.settings, S.tabs.map((t) => [t.id, t.name, t.kind, t.cwd, t.link, stateOf(t), t.id === S.active])]);
    if (sig === tabsSig) return;
    tabsSig = sig;
    const wrap = $('tabs'); wrap.replaceChildren();
    for (const tab of S.tabs) {
      const st = stateOf(tab);
      const name = el('span', { className: 'name', textContent: (tab.kind === 'shell' ? '$ ' : '') + tab.name });
      const x = el('span', { className: 'x', textContent: '×', title: 'Close (saved under "Closed" with its session, notes and link)' });
      const stLabel = { working: 'Claude is working', waiting: 'Claude is waiting for you', dead: 'the process exited', off: '' }[st];
      const d = el('div', { className: 'tab' + (tab.id === S.active ? ' active' : ''), draggable: true, tabIndex: 0, role: 'tab', title: [stLabel, tab.cwd, tab.link].filter(Boolean).join('\n') }, name, x);
      d.setAttribute('aria-selected', tab.id === S.active ? 'true' : 'false');
      x.setAttribute('aria-label', 'Close tab ' + tab.name); x.setAttribute('role', 'button');
      d.onkeydown = (e) => { if (e.target === d && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); activate(tab.id); } };
      d.style.background = tint(st);
      d.onclick = () => activate(tab.id);
      x.onclick = (e) => { e.stopPropagation(); closeTab(tab); };
      d.ondblclick = (e) => { e.preventDefault(); renameTab(tab); };
      d.ondragstart = (e) => { e.dataTransfer.setData('text/plain', tab.id); };
      d.ondragover = (e) => { e.preventDefault(); d.classList.add('dragover'); };
      d.ondragleave = () => d.classList.remove('dragover');
      d.ondrop = async (e) => {
        e.preventDefault(); d.classList.remove('dragover');
        const from = e.dataTransfer.getData('text/plain');
        if (!from || from === tab.id) return;
        const ids = S.tabs.map((t) => t.id).filter((i) => i !== from);
        ids.splice(ids.indexOf(tab.id), 0, from);
        await api('PUT', '/api/order', { ids }); await refresh();
      };
      wrap.append(d);
    }
    $('empty').style.display = S.tabs.length ? 'none' : '';
  }
  function renderSide() {
    const tab = S.tabs.find((t) => t.id === S.active);
    if (!tab) { $('sideTitle').textContent = ''; $('sideMeta').textContent = ''; $('notes').value = ''; $('notes').disabled = true; $('linkRow').style.display = 'none'; notesTabId = null; return; }
    $('notes').disabled = false;
    $('sideTitle').textContent = tab.name;
    $('sideMeta').textContent = tab.cwd;
    $('linkRow').style.display = 'flex';
    const a = $('linkA'); const href = tab.link && safeHref(tab.link);
    a.textContent = tab.link || 'no link'; a.removeAttribute('href'); if (href) a.href = href;
    $('linkEdit').textContent = tab.link ? 'change' : 'add link';
    if (notesTabId !== tab.id) { flushNotes(); $('notes').value = tab.notes || ''; notesTabId = tab.id; $('saved').textContent = ''; }
  }
  function flushNotes() {
    if (!notesTimer || !notesTabId) return;
    clearTimeout(notesTimer); notesTimer = null;
    const id = notesTabId, notes = $('notes').value;
    const t = S.tabs.find((x) => x.id === id); if (t) t.notes = notes;
    api('PUT', `/api/tabs/${id}/notes`, { notes }).catch(() => {});
  }
  $('notes').addEventListener('input', () => {
    $('saved').textContent = 'saving…';
    clearTimeout(notesTimer);
    const id = notesTabId;
    notesTimer = setTimeout(async () => {
      notesTimer = null;
      const notes = $('notes').value;
      const t = S.tabs.find((x) => x.id === id); if (t) t.notes = notes;
      try { await api('PUT', `/api/tabs/${id}/notes`, { notes }); if (notesTabId === id) $('saved').textContent = 'saved ' + new Date().toLocaleTimeString(); }
      catch (e) { $('saved').textContent = 'ERROR saving: ' + e.message; }
    }, 400);
  });
  window.addEventListener('beforeunload', flushNotes);

  async function activate(id) {
    const tab = S.tabs.find((t) => t.id === id); if (!tab) return;
    flushNotes();
    S.active = id; hideExit();
    for (const [tid, t] of terms) t.el.classList.toggle('show', tid === id);
    const t = ensureTerm(tab);
    t.el.classList.add('show');
    if (!t.opened) { t.term.open(t.el); t.opened = true; }
    try { t.fit.fit(); } catch {}
    connect(tab);
    if (t.exited) showExit(tab, '?');
    t.term.focus();
    renderTabs(); renderSide();
    api('PUT', '/api/active', { id }).catch(() => {});
  }
  function dropTerm(id) {
    const t = terms.get(id); if (!t) return;
    terms.delete(id);
    try { t.ws && t.ws.close(); } catch {}
    try { t.term.dispose(); } catch {}
    t.el.remove();
  }
  async function closeTab(tab) {
    flushNotes();
    try { await api('DELETE', `/api/tabs/${tab.id}`); } catch (e) { return showError(e.message); }
    dropTerm(tab.id);
    await refresh(true);
  }

  async function refresh(forceActivate = false) {
    const d = await api('GET', '/api/tabs');
    S.home = d.home;
    if (d.settings) S.settings = d.settings;
    // keep the active tab's local notes while typing
    S.tabs = d.tabs.map((t) => (t.id === notesTabId && notesTimer ? { ...t, notes: $('notes').value } : t));
    S.archived = d.archived;
    if (!S.tabs.some((t) => t.id === S.active)) S.active = null;
    if (!S.active || forceActivate) {
      const want = S.tabs.some((t) => t.id === d.active) ? d.active : (S.tabs[0] && S.tabs[0].id);
      if (want && want !== S.active) return activate(want);
    }
    renderTabs(); renderSide();
  }

  // ---------- create / open ----------
  // "repo" field: same as `run claude X` (exact name or unique prefix), or a path /… ~/…
  async function whereField() {
    const info = await api('GET', '/api/repos?q=');
    return {
      key: 'where', label: 'Repo (like "run claude X": name or prefix) or path', value: lastCwd(), list: info.repos, placeholder: 'backend, renewals, santi…',
      hint: async (q) => {
        if (!q) return '';
        const d = await api('GET', '/api/repos?q=' + encodeURIComponent(q));
        if (d.isPath) return 'folder path';
        if (d.resolved) return `→ ${d.resolved.repo}   ${d.resolved.dir}`;
        if (d.ambiguous) return 'ambiguous: ' + d.ambiguous.join(', ');
        return 'repo not found';
      },
    };
  }
  async function newTab(kind) {
    let wf; try { wf = await whereField(); } catch (e) { return showError(e.message); }
    const r = await ask(kind === 'shell' ? 'New terminal' : 'New Claude session', [
      wf,
      { key: 'name', label: 'Name (optional, defaults to the repo)', value: '' },
      { key: 'link', label: 'Slack or other link (optional)', value: '', placeholder: 'https://…slack.com/archives/…' },
    ], 'Open');
    if (!r) return;
    await createTab(kind, r);
  }
  async function createTab(kind, r) {
    try {
      const tab = await api('POST', '/api/tabs', { kind, where: r.where, name: r.name || undefined, link: r.link || '' });
      setLastCwd(r.where || S.home);
      await refresh(); await activate(tab.id);
    } catch (e) {
      if (e.status === 409 && e.data && e.data.id) {
        showError(e.message + '. Taking you to that tab.');
        await reopen(e.data.id);
      } else showError(e.message);
    }
  }
  async function reopen(id) {
    const known = S.tabs.some((t) => t.id === id);
    if (!known) await api('POST', `/api/tabs/${id}/unarchive`);
    await refresh(); await activate(id);
  }
  async function openLink() {
    const r = await ask('Open link (Slack thread or other)', [{ key: 'link', placeholder: 'Paste the thread link…' }], 'Find');
    if (!r || !r.link) return;
    let found;
    try { found = await api('GET', '/api/link-lookup?link=' + encodeURIComponent(r.link)); } catch (e) { return showError(e.message); }
    if (found.tab) { await reopen(found.tab.id); return; }
    let wf; try { wf = await whereField(); } catch (e) { return showError(e.message); }
    const n = await ask('No session has that link. Creating a new one', [
      wf,
      { key: 'name', label: 'Name (optional, defaults to the repo)', value: '' },
    ], 'Create');
    if (!n) return;
    await createTab('claude', { where: n.where, name: n.name, link: r.link });
  }
  async function editLink() {
    const tab = S.tabs.find((t) => t.id === S.active); if (!tab) return;
    const r = await ask('Link for this tab', [{ key: 'link', value: tab.link, placeholder: 'https://…' }], 'Save');
    if (!r) return;
    try { await api('PATCH', `/api/tabs/${tab.id}`, { link: r.link }); await refresh(); }
    catch (e) { showError(e.message); }
  }
  async function showClosed() {
    await refresh();
    const list = el('div');
    if (!S.archived.length) list.append(el('div', { textContent: 'No closed tabs.', style: 'color:var(--muted)' }));
    for (const t of S.archived) {
      const item = el('div', { className: 'item' },
        el('div', { className: 't', textContent: t.name }),
        el('div', { className: 's', textContent: [t.link, t.cwd].filter(Boolean).join('  ·  ') }),
        el('div', { className: 'n', textContent: (t.notes || '').slice(0, 200) }));
      const del = el('button', { className: 'mini', textContent: 'delete', style: 'float:right' });
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete "${t.name}" forever (notes and link included)? The Claude conversation itself is not deleted, but the link to it is lost.`)) return;
        await api('DELETE', `/api/tabs/${t.id}?permanent=1`); $('modal').classList.remove('show'); showClosed();
      };
      item.prepend(del);
      item.onclick = async () => { $('modal').classList.remove('show'); await reopen(t.id); };
      list.append(item);
    }
    await ask('Closed tabs (click to reopen and resume)', [], 'Close', list);
  }

  // ---------- status colors ----------
  function showColors() {
    const box = $('modalBox'); box.replaceChildren();
    const cur = { colors: { ...S.settings.colors }, alpha: S.settings.alpha };
    let timer = null;
    const persist = () => { clearTimeout(timer); timer = setTimeout(() => api('PUT', '/api/settings', cur).catch((e) => showError(e.message)), 250); };
    const apply = () => { S.settings = { colors: { ...cur.colors }, alpha: cur.alpha }; renderTabs(); preview(); persist(); };
    const pw = el('div', { style: 'display:flex;gap:8px;margin:10px 0 14px' });
    const preview = () => {
      pw.replaceChildren();
      for (const [label, key] of [['Working', 'working'], ['Waiting for you', 'waiting']]) {
        pw.append(el('div', { textContent: label, style: `padding:8px 14px;border-radius:6px;border:1px solid var(--line);background:${rgba(cur.colors[key], cur.alpha)}` }));
      }
    };
    const row = (label, key) => {
      const inp = el('input', { type: 'color', value: cur.colors[key], style: 'width:44px;height:30px;padding:0;border:0;background:none;cursor:pointer' });
      inp.oninput = () => { cur.colors[key] = inp.value; apply(); };
      return el('div', { style: 'display:flex;align-items:center;gap:12px;margin-bottom:10px' }, inp, el('span', { textContent: label }));
    };
    const slider = el('input', { type: 'range', min: '10', max: '100', value: String(Math.round(cur.alpha * 100)), style: 'flex:1;padding:0;margin:0' });
    const pct = el('span', { textContent: Math.round(cur.alpha * 100) + '%', style: 'width:40px;text-align:right' });
    slider.oninput = () => { cur.alpha = Number(slider.value) / 100; pct.textContent = slider.value + '%'; apply(); };
    const close = el('button', { className: 'primary', textContent: 'Done' });
    const done = () => { $('modal').classList.remove('show'); };
    close.onclick = done;
    box.onkeydown = (e) => { if (e.key === 'Escape') done(); };
    box.append(el('h3', { textContent: 'Tab colors' }),
      row('Green: Claude is working', 'working'),
      row('Orange: Claude is waiting for you', 'waiting'),
      el('div', { style: 'display:flex;align-items:center;gap:12px' }, el('span', { textContent: 'Intensity' }), slider, pct),
      pw, el('div', { className: 'row' }, close));
    preview();
    $('modal').onclick = (e) => { if (e.target === $('modal')) done(); };
    $('modal').classList.add('show');
  }
  $('colors').onclick = showColors;

  async function quitServer() {
    const running = S.tabs.filter((t) => t.running);
    const working = S.tabs.filter((t) => stateOf(t) === 'working');
    const msg = el('div', { style: 'color:var(--muted);font-size:13px;line-height:1.5;margin-bottom:10px' });
    msg.append(`This stops the server and closes ${running.length} running tab${running.length === 1 ? '' : 's'}. `);
    if (working.length) msg.append(el('b', { style: 'color:var(--text)', textContent: `${working.length} still working: ${working.map((t) => t.name).join(', ')}. ` }));
    msg.append('Claude conversations are kept; open the app again and click a tab to resume it. Shell tabs lose what they were running.');
    const r = await ask('Quit Claude Tabs?', [], 'Quit', msg);
    if (!r) return;
    try { await api('POST', '/api/quit'); } catch (e) { if (e.status === 404) return showError('This server version has no Quit yet. Stop it once with: pkill -f "node server.js"'); if (e.status) return showError(e.message); }
    document.body.replaceChildren(el('div', { style: 'display:flex;height:100vh;align-items:center;justify-content:center;color:#9aa4b2;font:15px -apple-system,sans-serif;text-align:center;line-height:1.6', innerHTML: 'Server stopped.<br>Double-click <b>Claude Tabs</b> on the Desktop to start it again. You can close this tab.' }));
    document.body.style.background = '#191d27';
  }
  $('quit').onclick = quitServer;

  $('addClaude').onclick = () => newTab('claude');
  $('addShell').onclick = () => newTab('shell');
  $('openLink').onclick = openLink;
  $('showClosed').onclick = showClosed;
  $('linkEdit').onclick = editLink;
  $('renameBtn').onclick = () => { const t = S.tabs.find((x) => x.id === S.active); if (t) renameTab(t); };
  $('toggleSide').onclick = () => { $('side').classList.toggle('hidden'); setTimeout(fitActive, 50); };

  // ---------- startup ----------
  refresh().catch((e) => { $('empty').textContent = 'Error: ' + e.message; });
  setInterval(() => { refresh().catch(() => {}); }, 1500);
})();
