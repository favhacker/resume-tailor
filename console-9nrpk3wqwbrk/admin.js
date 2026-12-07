/* Resume Tailor - admin console
 *
 * Unlisted page. What actually protects the data is the database: every table
 * is closed to the public key, and only the one admin account (checked inside
 * Supabase by rt_is_admin, never named here) can read it or block profiles.
 * A visitor who finds this page sees a sign-in form and nothing else.
 *
 * Moderators: anyone can create an account here; it sees nothing until the
 * admin approves it (Moderators tab). An approved moderator gets a smaller
 * console - My people and Generations - fed by the mod_* views, which return
 * only the people the admin assigned to them, without IPs, browsers or block
 * status. The database enforces all of that; this file only draws it.
 *
 * The Supabase url and publishable key come encrypted from
 * ../assets/tracker.config.js and are decrypted with its urlKey.
 *
 * Everything shown comes from visitors (names, companies, JSON, browsers), so
 * it is only ever written with textContent - never as HTML.
 *
 * Changes run in the background: block, unblock and delete update the screen
 * at once and the request completes behind it. If the server refuses, the
 * change is undone on screen and a notice says why. Until the server confirms,
 * every view shows the pending state, so moving between pages stays honest.
 */
(function () {
  'use strict';

  var SESSION_KEY = 'rt-console-session';
  var ACTIVE_REFRESH_MS = 15000;
  var app = document.getElementById('app');
  var api = null;        // { url, key }
  var session = null;    // { access_token, refresh_token, expires_at }
  var timers = [];
  var renderSeq = 0;
  /* Once signed in: 'admin', 'moderator' (sees only assigned people, changes
     nothing) or 'pending' (a new account waiting for the admin's approval).
     Only a display choice: the database enforces the same rules itself. */
  var role = null;

  /* ------------------------------------------------ background changes --- */

  var pendingBlock = {};                 // profile id -> { blocked, block_reason, blocked_at }
  var pendingDelete = { p: {}, g: {} };  // profile ids / generation ids being deleted

  /* A row as it will be once pending changes land. idKey names the profile id
     field ('id' on profiles, 'profile_id' on sessions). */
  function withPending(row, idKey) {
    var o = row && pendingBlock[row[idKey]];
    if (!o) return row;
    var r = {}, k;
    for (k in row) r[k] = row[k];
    for (k in o) r[k] = o[k];
    return r;
  }

  function visible(rows, idKey, genKey) {
    return rows.filter(function (r) {
      return !pendingDelete.p[r[idKey]] && !(genKey && pendingDelete.g[r[genKey]]);
    }).map(function (r) { return withPending(r, idKey); });
  }

  var toastBox = null;
  function toast(message, kind) {
    if (!toastBox || !toastBox.isConnected) {
      toastBox = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
      document.body.appendChild(toastBox);
    }
    var t = h('div', { class: 'toast ' + (kind || '') , text: message });
    toastBox.appendChild(t);
    setTimeout(function () { t.remove(); }, kind === 'bad' ? 8000 : 3500);
  }

  /* Runs `task` in the background. `undo` puts the screen back if it fails;
     `settled` runs when the server confirms. */
  function background(task, okText, failText, undo, settled) {
    task().then(function () {
      if (settled) settled();
      if (okText) toast(okText, 'ok');
    }, function (e) {
      if (undo) undo();
      toast(failText + ': ' + ((e && e.message) || e), 'bad');
    });
  }

  /* ------------------------------------------------------------- dom --- */

  function h(tag, attrs) {
    var el = document.createElement(tag);
    if (attrs) {
      for (var k in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, k) || attrs[k] == null || attrs[k] === false) continue;
        var v = attrs[k];
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else if (k in el && typeof v !== 'string') el[k] = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    append(el, [].slice.call(arguments, 2));
    return el;
  }

  function append(el, kids) {
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      if (c == null || c === false) continue;
      if (Array.isArray(c)) append(el, c);
      else el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
    }
  }

  function mount(node) {
    app.textContent = '';
    app.appendChild(node);
  }

  /* --------------------------------------------------------- formats --- */

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function fmtTime(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function ago(iso) {
    if (!iso) return '';
    var s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  function when(iso) {
    return h('span', { title: fmtTime(iso), text: ago(iso) });
  }

  function browser(ua) {
    ua = ua || '';
    if (!ua) return '';
    var b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
      : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Other';
    var o = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS'
      : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : '';
    return b + (o ? ' · ' + o : '');
  }

  /* When the resume was made in the browser. Older records only have the time
     they reached the database. */
  function madeAt(g) { return g.generated_at || g.created_at; }

  /* True when a record reached the database well after it was made. */
  function lateBy(g) {
    return !!(g.generated_at && new Date(g.created_at) - new Date(g.generated_at) > 120000);
  }

  function nameOf(n) { return n && String(n).trim() ? String(n) : '(no name)'; }

  function isActive(iso) { return iso && Date.now() - new Date(iso).getTime() < 120000; }

  function badge(text, kind) { return h('span', { class: 'badge ' + (kind || ''), text: text }); }

  function status(blocked) { return blocked ? badge('Blocked', 'bad') : badge('Allowed', 'ok'); }

  function link(href, text) { return h('a', { href: href, text: text }); }

  function table(cols, rows, empty) {
    if (!rows.length) return h('p', { class: 'empty', text: empty || 'Nothing here yet.' });
    return h('div', { class: 'scroll' },
      h('table', null,
        h('thead', null, h('tr', null, cols.map(function (c) { return h('th', { text: c }); }))),
        h('tbody', null, rows.map(function (r) {
          return h('tr', null, r.map(function (cell) { return h('td', null, cell); }));
        }))));
  }

  function quote(v) { return '"' + String(v).replace(/["\\]/g, '\\$&') + '"'; }

  function safeFile(s, fallback) {
    s = String(s || '').normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    return s || fallback;
  }

  /* ---------------------------------------------------------- crypto --- */

  function b64bytes(s) {
    var bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function decrypt(keyB64, value) {
    var raw = b64bytes(value);
    return crypto.subtle.importKey('raw', b64bytes(keyB64), { name: 'AES-GCM' }, false, ['decrypt'])
      .then(function (k) { return crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, k, raw.slice(12)); })
      .then(function (b) { return new TextDecoder().decode(b); });
  }

  function loadApi() {
    var c = window.RT_TRACKER_CONFIG || {};
    if (!c.urlKey || !c.encryptedUrl || !c.encryptedKey) return Promise.reject(new Error('Configuration missing.'));
    return Promise.all([decrypt(c.urlKey, c.encryptedUrl), decrypt(c.urlKey, c.encryptedKey)])
      .then(function (v) { api = { url: v[0].replace(/\/+$/, ''), key: v[1] }; });
  }

  /* ------------------------------------------------------------ auth --- */

  function saveSession(s) {
    session = s;
    try {
      if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
      else sessionStorage.removeItem(SESSION_KEY);
    } catch (e) { /* storage off: session lasts until reload */ }
  }

  function fromToken(r) {
    return {
      access_token: r.access_token,
      refresh_token: r.refresh_token,
      expires_at: r.expires_at || Math.floor(Date.now() / 1000) + (r.expires_in || 3600)
    };
  }

  function authCall(grant, body) {
    return fetch(api.url + '/auth/v1/token?grant_type=' + grant, {
      method: 'POST',
      headers: { apikey: api.key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (!res.ok) throw new Error(j.error_description || j.msg || j.message || 'Sign-in failed.');
        return fromToken(j);
      });
    });
  }

  var refreshing = null;
  function refresh() {
    if (!session || !session.refresh_token) return Promise.reject(new Error('Signed out.'));
    if (!refreshing) {
      refreshing = authCall('refresh_token', { refresh_token: session.refresh_token })
        .then(function (s) { saveSession(s); refreshing = null; }, function (e) { refreshing = null; throw e; });
    }
    return refreshing;
  }

  function fresh() {
    if (!session) return Promise.reject(new Error('Signed out.'));
    if (session.expires_at * 1000 - Date.now() > 60000) return Promise.resolve();
    return refresh();
  }

  /* Creates a moderator account. Resolves to a session, or null when Supabase
     still asks for email confirmation first. */
  function signUp(name, email, password) {
    return fetch(api.url + '/auth/v1/signup', {
      method: 'POST',
      headers: { apikey: api.key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email, password: password, data: { name: name } })
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) {
        if (!res.ok) {
          var code = j.error_code || j.code;
          if (code === 'user_already_exists' || /already registered/i.test(j.msg || '')) throw new Error('An account with this email already exists. Sign in instead.');
          if (code === 'signup_disabled' || /signups not allowed/i.test(j.msg || '')) throw new Error('New accounts are turned off right now. Ask the admin.');
          throw new Error(j.error_description || j.msg || j.message || 'Could not create the account.');
        }
        return j.access_token ? fromToken(j) : null;
      });
    });
  }

  /* Who the signed-in account is. A database from before moderators existed
     only knows the admin check. */
  function whoami() {
    return rpc('rt_whoami').then(function (r) { return (r && r.role) || 'none'; }, function (e) {
      if (e && (e.code === 'PGRST202' || e.status === 404)) {
        return rpc('rt_is_admin').then(function (ok) { return ok === true ? 'admin' : 'none'; });
      }
      throw e;
    });
  }

  function enter(r) {
    role = r === 'admin' || r === 'moderator' || r === 'pending' ? r : null;
    if (r === 'pending') { renderPending(); return; }
    if (!role) {
      signOut(r === 'removed' ? 'The admin has removed this account.' : 'This account has no access.');
      return;
    }
    var home = role === 'admin' ? '#/active' : '#/people';
    if (!location.hash || location.hash === '#') location.hash = home; else route();
  }

  function signOut(message) {
    var token = session && session.access_token;
    role = null;
    genFilter = genDefaults();
    saveSession(null);
    if (token) {
      fetch(api.url + '/auth/v1/logout', { method: 'POST', headers: { apikey: api.key, Authorization: 'Bearer ' + token } })
        .catch(function () { /* already signed out locally */ });
    }
    // Drop the page address without a hashchange, which would redraw the
    // sign-in form and lose `message`.
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { location.hash = ''; }
    renderLogin(message);
  }

  /* ------------------------------------------------------------ data --- */

  /* With `count`, resolves to { rows, total }: total is every row matching the
     filters, not just this page (null if the server didn't say). */
  function req(method, path, body, retried, count) {
    return fresh().then(function () {
      var headers = { apikey: api.key, Authorization: 'Bearer ' + session.access_token };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (method === 'DELETE') headers.Prefer = 'return=minimal';
      if (count) headers.Prefer = 'count=exact';
      return fetch(api.url + '/rest/v1/' + path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body) });
    }).then(function (res) {
      if (res.status === 401 && !retried) return refresh().then(function () { return req(method, path, body, true, count); });
      return res.text().then(function (t) {
        var j = null;
        try { j = t ? JSON.parse(t) : null; } catch (e) { /* empty */ }
        if (!res.ok) {
          if (res.status === 401) { signOut('Your session expired. Sign in again.'); throw new Error('Signed out.'); }
          var err = new Error((j && (j.message || j.msg)) || ('Request failed (' + res.status + ').'));
          err.status = res.status;
          err.code = j && j.code;
          throw err;
        }
        if (!count) return j;
        var m = /\/(\d+)$/.exec(res.headers.get('Content-Range') || '');
        return { rows: j || [], total: m ? Number(m[1]) : null };
      });
    });
  }

  function get(path) { return req('GET', path); }
  function getCounted(path) { return req('GET', path, undefined, false, true); }
  function rpc(name, args) { return req('POST', 'rpc/' + name, args || {}); }

  /* ----------------------------------------------------------- shell --- */

  function clearTimers() {
    while (timers.length) clearInterval(timers.pop());
  }

  var TABS = {
    admin: [['#/active', 'Active now'], ['#/profiles', 'Profiles'], ['#/generations', 'Generations'], ['#/moderators', 'Moderators']],
    moderator: [['#/people', 'My people'], ['#/generations', 'Generations']]
  };

  function shell(current, content) {
    return h('div', { class: 'shell' },
      h('header', { class: 'top' },
        h('strong', { class: 'brand' }, 'Console', role === 'moderator' ? h('span', { class: 'role-tag', text: 'Moderator' }) : null),
        h('nav', null, (TABS[role] || []).map(function (t) {
          return h('a', { href: t[0], class: current === t[0] ? 'on' : '', text: t[1] });
        })),
        h('button', { class: 'ghost', type: 'button', text: 'Sign out', onclick: function () { signOut(); } })),
      h('main', null, content));
  }

  function errorBox(e) {
    return h('p', { class: 'error', role: 'alert', text: (e && e.message) || String(e) });
  }

  function loading() { return h('p', { class: 'empty', text: 'Loading…' }); }

  /* Renders a view; stale async results from a previous route are dropped. */
  function view(current, build) {
    clearTimers();
    var seq = ++renderSeq;
    var slot = h('div', null, loading());
    mount(shell(current, slot));
    var guard = function (fn) { return function (x) { if (seq === renderSeq) return fn(x); }; };
    build(slot, guard);
  }

  function fill(slot, node) { slot.textContent = ''; append(slot, [node]); }

  /* ----------------------------------------------------------- login --- */

  /* message: an error to show; info: a plain notice (e.g. after sign-up). */
  function renderLogin(message, info) {
    clearTimers();
    var err = h('p', { class: 'error', role: 'alert', hidden: !message, text: message || '' });
    var notice = info ? h('p', { class: 'notice', role: 'status', text: info }) : null;
    var email = h('input', { type: 'email', autocomplete: 'username', required: true, id: 'email' });
    var pass = h('input', { type: 'password', autocomplete: 'current-password', required: true, id: 'pass' });
    var btn = h('button', { type: 'submit', text: 'Sign in' });
    var form = h('form', {
      class: 'login', novalidate: true,
      onsubmit: function (e) {
        e.preventDefault();
        if (!email.value.trim() || !pass.value) { err.textContent = 'Enter your email and password.'; err.hidden = false; return; }
        btn.disabled = true; btn.textContent = 'Signing in…'; err.hidden = true;
        authCall('password', { email: email.value.trim(), password: pass.value })
          .then(function (s) { saveSession(s); return whoami(); })
          .then(function (r) { pass.value = ''; enter(r); })
          .catch(function (e2) {
            err.textContent = e2.message === 'Invalid login credentials' ? 'Wrong email or password.'
              : e2.message === 'Email not confirmed' ? 'Your account is waiting for the admin\'s approval. Sign in again once you have been approved.' : e2.message;
            err.hidden = false; btn.disabled = false; btn.textContent = 'Sign in';
          });
      }
    },
      h('h1', { text: 'Sign in' }),
      notice,
      h('label', { for: 'email', text: 'Email' }), email,
      h('label', { for: 'pass', text: 'Password' }), pass,
      err, btn,
      h('p', { class: 'switch' }, 'Moderator without an account? ',
        h('a', { href: '#', text: 'Create one', onclick: function (e) { e.preventDefault(); renderSignup(); } })));
    mount(h('div', { class: 'center' }, form));
    email.focus();
  }

  function renderSignup() {
    clearTimers();
    var err = h('p', { class: 'error', role: 'alert', hidden: true });
    var name = h('input', { type: 'text', autocomplete: 'name', required: true, id: 'name', maxlength: '120' });
    var email = h('input', { type: 'email', autocomplete: 'username', required: true, id: 'email' });
    var pass = h('input', { type: 'password', autocomplete: 'new-password', required: true, id: 'pass', minlength: '8' });
    var pass2 = h('input', { type: 'password', autocomplete: 'new-password', required: true, id: 'pass2' });
    var btn = h('button', { type: 'submit', text: 'Create account' });
    var fail = function (m) { err.textContent = m; err.hidden = false; btn.disabled = false; btn.textContent = 'Create account'; };
    var form = h('form', {
      class: 'login', novalidate: true,
      onsubmit: function (e) {
        e.preventDefault();
        var n = name.value.trim(), em = email.value.trim();
        if (!n) return fail('Enter your name.');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return fail('Enter a valid email address.');
        if (pass.value.length < 8) return fail('Use a password of at least 8 characters.');
        if (pass.value !== pass2.value) return fail('The two passwords are different.');
        btn.disabled = true; btn.textContent = 'Creating…'; err.hidden = true;
        signUp(n, em, pass.value).then(function (s) {
          pass.value = pass2.value = '';
          if (!s) { renderLogin(null, 'Account created. It is waiting for the admin\'s approval; once approved, sign in here with ' + em + ' and your password.'); return; }
          saveSession(s);
          return whoami().then(enter);
        }).catch(function (e2) { fail(e2.message); });
      }
    },
      h('h1', { text: 'Create a moderator account' }),
      h('p', { class: 'muted', text: 'The admin approves new accounts and chooses which people you can see.' }),
      h('label', { for: 'name', text: 'Your name' }), name,
      h('label', { for: 'email', text: 'Email' }), email,
      h('label', { for: 'pass', text: 'Password (at least 8 characters)' }), pass,
      h('label', { for: 'pass2', text: 'Password again' }), pass2,
      err, btn,
      h('p', { class: 'switch' }, 'Have an account? ',
        h('a', { href: '#', text: 'Sign in', onclick: function (e) { e.preventDefault(); renderLogin(); } })));
    mount(h('div', { class: 'center' }, form));
    name.focus();
  }

  /* A new account the admin hasn't approved yet. Checks again every 30 s. */
  function renderPending() {
    clearTimers();
    var note = h('p', { class: 'muted', 'aria-live': 'polite' });
    var check = function (manual) {
      whoami().then(function (r) {
        if (r !== 'pending') { enter(r); return; }
        if (manual) note.textContent = 'Still waiting - checked at ' + fmtTime(new Date().toISOString()).slice(11) + '.';
      }, function (e) { if (manual) note.textContent = (e && e.message) || String(e); });
    };
    mount(h('div', { class: 'center' }, h('div', { class: 'login' },
      h('h1', { text: 'Waiting for approval' }),
      h('p', { text: 'Your moderator account is created. The admin needs to approve it and assign people to you before anything shows here.' }),
      note,
      h('div', { class: 'tools' },
        h('button', { type: 'button', text: 'Check again', onclick: function () { check(true); } }),
        h('button', { type: 'button', class: 'ghost', text: 'Sign out', onclick: function () { signOut(); } })))));
    timers.push(setInterval(function () { check(false); }, 30000));
  }

  /* ---------------------------------------------------------- active --- */

  function renderActive() {
    view('#/active', function (slot, guard) {
      var stamp = h('span', { class: 'muted' });
      var body = h('div', null, loading());
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'Active now' }), stamp),
        h('p', { class: 'muted', text: 'Tabs that reported within the last 2 minutes. Refreshes every 15 seconds.' }),
        body));
      var load = function () {
        get('active_sessions?select=*&order=last_seen.desc').then(guard(function (rows) {
          rows = visible(rows, 'profile_id');
          stamp.textContent = rows.length + ' active · updated ' + fmtTime(new Date().toISOString()).slice(11);
          fill(body, table(['Name', 'Status', 'IP address', 'Browser', 'Started', 'Last seen'], rows.map(function (r) {
            return [link('#/p/' + r.profile_id, nameOf(r.full_name)), status(r.blocked), r.ip || '', browser(r.user_agent), when(r.started_at), when(r.last_seen)];
          }), 'No one is active right now.'));
        }), guard(function (e) { fill(body, errorBox(e)); }));
      };
      load();
      timers.push(setInterval(load, ACTIVE_REFRESH_MS));
    });
  }

  /* -------------------------------------------------------- profiles --- */

  /* mode:   'grouped' (one row per full name + email) | 'individual' (one row
             per profile, i.e. per browser).
     status: 'all' | 'allowed' | 'blocked'.
     All is sorted allowed first, then blocked; each group newest-created first.
     Allowed and Blocked are newest-created first. Kept while moving between
     pages. */
  var profileFilter = { q: '', status: 'all', mode: 'grouped' };
  var STATUS_FILTERS = [['all', 'All'], ['allowed', 'Allowed'], ['blocked', 'Blocked']];
  var MODES = [['grouped', 'Grouped'], ['individual', 'Individual']];

  function byStatusThenCreated(a, b) {
    if (!!a.blocked !== !!b.blocked) return a.blocked ? 1 : -1;
    return String(b.first_seen).localeCompare(String(a.first_seen));
  }
  function byCreated(a, b) { return String(b.first_seen).localeCompare(String(a.first_seen)); }

  /* A group row as it will be once pending changes land: deleted profiles
     dropped, a block being saved applied to the whole group. */
  function groupWithPending(g) {
    var ids = (g.ids || []).filter(function (id) { return !pendingDelete.p[id]; });
    if (!ids.length) return null;
    var r = {}, k;
    for (k in g) r[k] = g[k];
    r.ids = ids;
    r.profiles = ids.length;
    for (var i = 0; i < ids.length; i++) {
      var o = pendingBlock[ids[i]];
      if (o) { r.blocked = o.blocked; r.all_blocked = o.blocked; break; }
    }
    return r;
  }

  function groupStatus(g) {
    if (g.blocked && !g.all_blocked) return badge('Partly blocked', 'bad');
    return status(g.blocked);
  }

  function groupLink(g) {
    return g.profiles > 1 ? '#/group/' + encodeURIComponent(g.group_key) : '#/p/' + g.ids[0];
  }

  function segmented(label, options, current, onPick) {
    var buttons = options.map(function (o) {
      return h('button', {
        type: 'button', class: 'seg-btn', text: o[1], 'aria-pressed': String(current() === o[0]),
        onclick: function () {
          onPick(o[0]);
          buttons.forEach(function (b, i) { b.setAttribute('aria-pressed', String(options[i][0] === o[0])); });
        }
      });
    });
    return h('div', { class: 'seg', role: 'group', 'aria-label': label }, buttons);
  }

  function renderProfiles() {
    view('#/profiles', function (slot, guard) {
      var body = h('div', null, loading());
      var search = h('input', { type: 'search', value: profileFilter.q });
      var hint = h('p', { class: 'muted' });
      var setLabels = function () {
        var grouped = profileFilter.mode === 'grouped';
        var ph = grouped ? 'Search name or email' : 'Search full name';
        search.setAttribute('placeholder', ph);
        search.setAttribute('aria-label', ph);
        hint.textContent = grouped
          ? 'One row per person: profiles with the same full name and email, from any browser or IP address. Profiles without an email are listed on their own.'
          : 'One row per profile (each browser has its own).';
      };
      var t = null;
      var load = function () {
        var st = profileFilter.status, grouped = profileFilter.mode === 'grouped';
        var order = st === 'all' ? '&order=blocked.asc,first_seen.desc' : '&order=first_seen.desc';
        var q;
        if (grouped) {
          q = 'profile_groups?select=group_key,full_name,email,ids,profiles,blocked,all_blocked,first_seen,last_seen,ips,resumes&limit=200' + order;
          if (profileFilter.q) {
            var v = quote('*' + profileFilter.q + '*');
            q += '&or=' + encodeURIComponent('(full_name.ilike.' + v + ',email.ilike.' + v + ')');
          }
        } else {
          q = 'profiles?select=id,full_name,email:data->>email,first_seen,last_seen,blocked,generations(count)&limit=200' + order;
          if (profileFilter.q) q += '&full_name=ilike.' + encodeURIComponent('*' + profileFilter.q + '*');
        }
        if (st === 'blocked') q += '&blocked=is.true';
        if (st === 'allowed') q += '&blocked=is.false';
        var empty = profileFilter.q || st !== 'all' ? 'No profiles match.' : 'No profiles yet.';

        get(q).then(guard(function (rows) {
          // Apply changes still being saved, then filter and sort again on that basis.
          rows = grouped ? rows.map(groupWithPending).filter(Boolean) : visible(rows, 'id');
          if (st === 'blocked') rows = rows.filter(function (r) { return r.blocked; });
          if (st === 'allowed') rows = rows.filter(function (r) { return !r.blocked; });
          rows.sort(st === 'all' ? byStatusThenCreated : byCreated);
          if (grouped) {
            fill(body, table(['Name', 'Email', 'Status', 'Profiles', 'IPs', 'Resumes', 'Created', 'Last seen'], rows.map(function (g) {
              return [link(groupLink(g), nameOf(g.full_name)), g.email || '', groupStatus(g), String(g.profiles), String(g.ips || 0),
                String(g.resumes || 0), when(g.first_seen), h('span', null, when(g.last_seen), isActive(g.last_seen) ? badge('Active', 'live') : null)];
            }), empty));
          } else {
            fill(body, table(['Name', 'Email', 'Status', 'Resumes', 'Created', 'Last seen'], rows.map(function (r) {
              var n = r.generations && r.generations[0] ? r.generations[0].count : 0;
              return [link('#/p/' + r.id, nameOf(r.full_name)), r.email || '', status(r.blocked), String(n), when(r.first_seen),
                h('span', null, when(r.last_seen), isActive(r.last_seen) ? badge('Active', 'live') : null)];
            }), empty));
          }
        }), guard(function (e) { fill(body, errorBox(e)); }));
      };
      search.addEventListener('input', function () {
        clearTimeout(t);
        t = setTimeout(function () { profileFilter.q = search.value.trim(); load(); }, 300);
      });
      setLabels();
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'Profiles' })),
        h('div', { class: 'tools' }, search,
          segmented('Show profiles', STATUS_FILTERS, function () { return profileFilter.status; }, function (v) { profileFilter.status = v; load(); }),
          segmented('Group profiles', MODES, function () { return profileFilter.mode; }, function (v) { profileFilter.mode = v; setLabels(); load(); })),
        hint,
        body));
      load();
    });
  }

  /* ----------------------------------------------------- generations --- */

  /* Filters, kept while moving between pages. Text filters match anywhere in
     the value, ignoring case; IP address matches from the start, so
     "203.0.113" finds the whole block. */
  var GEN_DEFAULTS = {
    q: '', company: '', role: '', name: '', email: '', ip: '', text: '',
    browser: '', os: '', when: 'any', from: '', to: '',
    whileBlocked: 'all', profileNow: 'all', late: 'all', sort: 'newest', open: false
  };
  var genFilter = genDefaults();
  var GEN_PAGE = 50;
  /* True once the database turns out to predate the generation_list view: the
     page then reads the plain table and offers the filters that table allows. */
  var genViewMissing = false;

  /* Who may use a filter. caps = { view: the joined view is available,
     admin: signed in as the admin (a moderator gets only levels 0 and 1). */
  var ANY = 0, VIEW = 1, ADMIN_VIEW = 2, ADMIN = 3;
  function genCan(level, caps) {
    if (level === VIEW) return caps.view;
    if (level === ADMIN_VIEW) return caps.view && caps.admin;
    if (level === ADMIN) return caps.admin;
    return true;
  }

  //            key        label              column        match       who
  var GEN_TEXT = [
    ['company', 'Company',         'company',     'contains', ANY],
    ['role',    'Role',            'role',        'contains', ANY],
    ['name',    'Name',            'full_name',   'contains', VIEW],
    ['email',   'Email',           'email',       'contains', VIEW],
    ['ip',      'IP address',      'ip',          'starts',   ADMIN_VIEW],
    ['text',    'Resume contains', 'resume_text', 'contains', VIEW]
  ];
  var GEN_BROWSERS = [['', 'Any browser'], ['Chrome', 'Chrome'], ['Edge', 'Edge'], ['Firefox', 'Firefox'], ['Safari', 'Safari'], ['Opera', 'Opera'], ['Other', 'Other']];
  var GEN_OS = [['', 'Any device'], ['Windows', 'Windows'], ['macOS', 'macOS'], ['iOS', 'iOS'], ['Android', 'Android'], ['Linux', 'Linux'], ['ChromeOS', 'ChromeOS'], ['Other', 'Other']];
  var GEN_WHEN = [['any', 'Any time'], ['24h', 'Last 24 hours'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['month', 'This month'], ['custom', 'Choose dates']];
  var GEN_SORT = [['newest', 'Newest'], ['oldest', 'Oldest']];
  var YES_NO = [['all', 'All'], ['yes', 'Yes'], ['no', 'No']];
  var NOW_STATUS = [['all', 'All'], ['allowed', 'Allowed'], ['blocked', 'Blocked']];

  function genDefaults() {
    var f = {};
    for (var k in GEN_DEFAULTS) f[k] = GEN_DEFAULTS[k];
    return f;
  }

  function labelOf(options, v) {
    for (var i = 0; i < options.length; i++) if (options[i][0] === v) return options[i][1];
    return v;
  }

  /* The time range a filter asks for: { from, to } as Dates, either may be
     missing. Chosen dates are whole days in the admin's time zone, "to"
     included. */
  function genRange(f) {
    var now = Date.now(), day = 86400000;
    if (f.when === '24h') return { from: new Date(now - day) };
    if (f.when === '7d') return { from: new Date(now - 7 * day) };
    if (f.when === '30d') return { from: new Date(now - 30 * day) };
    if (f.when === 'month') { var d = new Date(now); return { from: new Date(d.getFullYear(), d.getMonth(), 1) }; }
    if (f.when === 'custom') {
      var at = function (s, add) {
        var m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(s || '');
        return m ? new Date(+m[1], +m[2] - 1, +m[3] + add) : null;
      };
      return { from: at(f.from, 0), to: at(f.to, 1) };
    }
    return {};
  }

  /* PostgREST filters for `f`, using only what `caps` allows. */
  function genQuery(f, caps) {
    var p = [];
    if (f.q) {
      var v = quote('*' + f.q + '*');
      var cols = caps.view ? ['company', 'role', 'full_name', 'email'] : ['company', 'role'];
      p.push('or=' + encodeURIComponent('(' + cols.map(function (c) { return c + '.ilike.' + v; }).join(',') + ')'));
    }
    GEN_TEXT.forEach(function (t) {
      var val = f[t[0]];
      if (!val || !genCan(t[4], caps)) return;
      p.push(t[2] + '=ilike.' + encodeURIComponent(t[3] === 'starts' ? val + '*' : '*' + val + '*'));
    });
    var full = genCan(ADMIN_VIEW, caps);
    if (full && f.browser) p.push('browser=eq.' + encodeURIComponent(f.browser));
    if (full && f.os) p.push('os=eq.' + encodeURIComponent(f.os));
    var r = genRange(f), col = caps.view ? 'made_at' : 'created_at';
    if (r.from) p.push(col + '=gte.' + encodeURIComponent(r.from.toISOString()));
    if (r.to) p.push(col + '=lt.' + encodeURIComponent(r.to.toISOString()));
    if (caps.admin && f.whileBlocked !== 'all') p.push('profile_blocked=is.' + (f.whileBlocked === 'yes'));
    if (full && f.profileNow !== 'all') p.push('profile_now_blocked=is.' + (f.profileNow === 'blocked'));
    if (full && f.late !== 'all') p.push('late=is.' + (f.late === 'yes'));
    return p.join('&');
  }

  /* Filters from the panel that are on, as [label, clear] pairs. */
  function genActive(f, caps) {
    var out = [];
    var full = genCan(ADMIN_VIEW, caps);
    GEN_TEXT.forEach(function (t) {
      if (f[t[0]] && genCan(t[4], caps)) out.push([t[1] + ': ' + f[t[0]], function () { f[t[0]] = ''; }]);
    });
    if (full && f.browser) out.push(['Browser: ' + f.browser, function () { f.browser = ''; }]);
    if (full && f.os) out.push(['Device: ' + f.os, function () { f.os = ''; }]);
    if (f.when === 'custom') {
      if (f.from || f.to) {
        out.push([f.from && f.to ? (f.from === f.to ? 'On ' + f.from : f.from + ' to ' + f.to) : f.from ? 'From ' + f.from : 'Until ' + f.to,
          function () { f.when = 'any'; f.from = ''; f.to = ''; }]);
      }
    } else if (f.when !== 'any') {
      out.push([labelOf(GEN_WHEN, f.when), function () { f.when = 'any'; }]);
    }
    if (caps.admin && f.whileBlocked !== 'all') out.push([f.whileBlocked === 'yes' ? 'Made while blocked' : 'Not made while blocked', function () { f.whileBlocked = 'all'; }]);
    if (full && f.profileNow !== 'all') out.push(['Profile now ' + f.profileNow, function () { f.profileNow = 'all'; }]);
    if (full && f.late !== 'all') out.push([f.late === 'yes' ? 'Sent late' : 'Not sent late', function () { f.late = 'all'; }]);
    return out;
  }

  var fieldSeq = 0;
  function field(label, control) {
    if (control.tagName === 'INPUT' || control.tagName === 'SELECT') {
      control.id = 'f' + (++fieldSeq);
      return h('div', { class: 'field' }, h('label', { for: control.id, text: label }), control);
    }
    return h('div', { class: 'field' }, h('span', { class: 'field-label', text: label }), control);
  }

  /* Newest first, loaded GEN_PAGE at a time as the list is scrolled.
     Pages continue from the last row shown (created_at, then id), not from a
     row count, so resumes arriving or deleted meanwhile never shift the list
     into duplicates or gaps.
     A moderator gets the same page over mod_generations: only their people,
     and only the filters that don't reveal IPs, browsers or block status. */
  function renderGenerations() {
    view('#/generations', function (slot, guard) {
      var f = genFilter;
      var mod = role === 'moderator';
      var caps = { view: mod || !genViewMissing, admin: !mod };
      var useView = caps.view;
      var body = h('div', null, loading());
      var summary = h('span', { class: 'muted' });
      var chips = h('div', { class: 'chips' });
      var list = null;   // { tbody, seen, count, total, last, done, busy, error, seq }
      var listSeq = 0;
      var more = h('div', { class: 'more' });
      var observer = null;

      /* ---- controls */

      var debounced = function (el, key) {
        var t = null;
        el.addEventListener('input', function () {
          clearTimeout(t);
          t = setTimeout(function () { f[key] = el.value.trim(); changed(); }, 300);
        });
        return el;
      };
      var textBox = function (key, placeholder) {
        return debounced(h('input', { type: 'text', value: f[key], placeholder: placeholder || '', autocomplete: 'off', spellcheck: 'false' }), key);
      };
      var picker = function (key, options, after) {
        var el = h('select', null, options.map(function (o) { return h('option', { value: o[0], text: o[1] }); }));
        el.value = f[key];
        el.addEventListener('change', function () { f[key] = el.value; if (after) after(); changed(); });
        return el;
      };
      var dateBox = function (key) {
        var el = h('input', { type: 'date', value: f[key] });
        el.addEventListener('change', function () { f[key] = el.value; changed(); });
        return el;
      };
      /* A control for `level`: left out for a moderator who may not use it,
         greyed out for the admin when the database needs updating first. */
      var gate = function (level, node) {
        if (mod && !genCan(level, caps)) return null;
        if (genCan(level, caps)) return node;
        [].forEach.call(node.querySelectorAll('input, select, button'), function (c) { c.disabled = true; });
        node.classList.add('off');
        node.title = 'Needs the latest database setup';
        return node;
      };

      var searchLabel = useView ? 'Search company, role, name or email' : 'Search company or role';
      var search = debounced(h('input', { type: 'search', value: f.q, placeholder: searchLabel, 'aria-label': searchLabel }), 'q');

      var fromField = field('From', dateBox('from'));
      var toField = field('To', dateBox('to'));
      var showDates = function () { fromField.hidden = toField.hidden = f.when !== 'custom'; };
      showDates();

      var panel = h('div', { class: 'filters', id: 'gen-filters', hidden: !f.open },
        GEN_TEXT.map(function (t) { return gate(t[4], field(t[1], textBox(t[0], t[0] === 'ip' ? 'Starts with…' : ''))); }),
        gate(ADMIN_VIEW, field('Browser', picker('browser', GEN_BROWSERS))),
        gate(ADMIN_VIEW, field('Device', picker('os', GEN_OS))),
        field('When made', picker('when', GEN_WHEN, showDates)),
        fromField, toField,
        gate(ADMIN, field('Made while blocked', segmented('Made while blocked', YES_NO, function () { return f.whileBlocked; }, function (v) { f.whileBlocked = v; changed(); }))),
        gate(ADMIN_VIEW, field('Profile now', segmented('Profile now', NOW_STATUS, function () { return f.profileNow; }, function (v) { f.profileNow = v; changed(); }))),
        gate(ADMIN_VIEW, field('Sent late', segmented('Sent late', YES_NO, function () { return f.late; }, function (v) { f.late = v; changed(); }))),
        useView ? null : h('p', { class: 'note', text: 'Name, email, IP address, browser, device, resume text, profile status and late filters need the latest database setup. Re-run supabase/setup.sql in the Supabase SQL Editor to turn them on.' }));

      var toggle = h('button', {
        type: 'button', class: 'ghost', 'aria-controls': 'gen-filters', 'aria-expanded': String(f.open),
        onclick: function () {
          f.open = !f.open;
          panel.hidden = !f.open;
          toggle.setAttribute('aria-expanded', String(f.open));
        }
      });
      var clearAll = h('button', {
        type: 'button', class: 'ghost', text: 'Clear all',
        onclick: function () {
          var keep = { sort: f.sort, open: f.open };
          genFilter = genDefaults();
          genFilter.sort = keep.sort;
          genFilter.open = keep.open;
          renderGenerations();
        }
      });

      var drawChips = function () {
        var on = genActive(f, caps);
        toggle.textContent = on.length ? 'Filters (' + on.length + ')' : 'Filters';
        clearAll.hidden = !on.length && !f.q;
        chips.textContent = '';
        append(chips, on.map(function (a) {
          return h('button', {
            type: 'button', class: 'chip', title: 'Remove this filter', 'aria-label': 'Remove filter: ' + a[0],
            onclick: function () { a[1](); renderGenerations(); }
          }, a[0], h('span', { 'aria-hidden': 'true', text: ' ×' }));
        }));
      };

      var changed = function () { drawChips(); reset(); };

      /* ---- list */

      var row = function (r) {
        var cells;
        if (mod) {
          cells = [link('#/g/' + r.id, fmtTime(madeAt(r))), link('#/person/' + encodeURIComponent(r.group_key), nameOf(r.full_name)),
            r.company || '', r.role || ''];
        } else {
          cells = [link('#/g/' + r.id, fmtTime(madeAt(r))),
            link('#/p/' + r.profile_id, nameOf(useView ? r.full_name : r.profiles && r.profiles.full_name)),
            r.company || '', r.role || ''];
          if (useView) cells.push(r.ip || '', r.browser ? r.browser + (r.os ? ' · ' + r.os : '') : '');
          cells.push(h('span', { class: 'flags' },
            r.profile_blocked ? badge('While blocked', 'bad') : null,
            lateBy(r) ? badge('Sent late', 'late') : null));
        }
        return h('tr', null, cells.map(function (cell) { return h('td', null, cell); }));
      };

      var footer = function () {
        more.textContent = '';
        if (!list) return;
        if (list.error) {
          append(more, [h('span', { class: 'error', role: 'alert', text: list.error }),
            h('button', { type: 'button', class: 'ghost', text: 'Try again', onclick: function () { list.error = null; page(); } })]);
        } else if (list.busy && list.count) {
          append(more, [h('span', { class: 'muted', text: 'Loading more…' })]);
        } else if (list.done) {
          if (list.count) append(more, [h('span', { class: 'muted', text: list.count === 1 ? '1 resume shown. That is all.' : 'All ' + list.count + ' resumes shown.' })]);
        } else if (list.count) {
          append(more, [h('span', { class: 'muted', text: list.count + (list.total != null ? ' of ' + list.total : '') + ' shown' }),
            h('button', { type: 'button', class: 'ghost', text: 'Load more', onclick: function () { page(); } })]);
        }
      };

      var showTotal = function () {
        if (!list || list.total == null) { summary.textContent = ''; return; }
        var filtered = f.q || genActive(f, caps).length;
        summary.textContent = list.total + (list.total === 1 ? ' resume' : ' resumes') + (filtered ? ' match' + (list.total === 1 ? 'es' : '') : '');
      };

      /* Loads the page after the last row shown. */
      var page = function () {
        var l = list;
        if (!l || l.busy || l.done || l.error) return;
        l.busy = true;
        footer();
        var asc = f.sort === 'oldest', dir = asc ? 'asc' : 'desc', op = asc ? 'gt' : 'lt';
        var q = (mod
          ? 'mod_generations?select=id,created_at,generated_at,company,role,profile_id,group_key,full_name'
          : useView
            ? 'generation_list?select=id,created_at,generated_at,company,role,profile_blocked,profile_id,full_name,ip,browser,os'
            : 'generations?select=id,created_at,generated_at,company,role,profile_blocked,profile_id,profiles(full_name)')
          + '&order=created_at.' + dir + ',id.' + dir + '&limit=' + GEN_PAGE;
        var filters = genQuery(f, caps);
        if (filters) q += '&' + filters;
        if (l.last) {
          var at = quote(l.last.created_at);
          q += '&and=' + encodeURIComponent('(or(created_at.' + op + '.' + at + ',and(created_at.eq.' + at + ',id.' + op + '.' + l.last.id + ')))');
        }
        var first = !l.last;
        (first ? getCounted(q) : get(q).then(function (rows) { return { rows: rows, total: null }; })).then(guard(function (res) {
          if (l.seq !== listSeq) return;   // the filters changed meanwhile
          l.busy = false;
          var rows = res.rows || [];
          if (first) { l.total = res.total; showTotal(); }
          if (rows.length) l.last = rows[rows.length - 1];
          if (rows.length < GEN_PAGE) l.done = true;
          var shown = visible(rows, 'profile_id', 'id').filter(function (r) {
            if (l.seen[r.id]) return false;
            l.seen[r.id] = true;
            return true;
          });
          if (!l.tbody) {
            if (!shown.length && l.done) {
              fill(body, h('p', { class: 'empty', text: f.q || genActive(f, caps).length ? 'No resumes match.'
                : mod ? 'No resumes from your people yet.' : 'No resumes generated yet.' }));
            } else {
              var cols = mod ? ['Time', 'Name', 'Company', 'Role']
                : useView ? ['Time', 'Name', 'Company', 'Role', 'IP address', 'Browser', ''] : ['Time', 'Name', 'Company', 'Role', ''];
              l.tbody = h('tbody');
              fill(body, h('div', { class: 'scroll' }, h('table', null,
                h('thead', null, h('tr', null, cols.map(function (c) { return h('th', { text: c }); }))),
                l.tbody)));
            }
          }
          if (l.tbody) append(l.tbody, shown.map(row));
          l.count += shown.length;
          footer();
          watch();
          // Every row of this page was hidden (being deleted): keep going.
          if (!l.tbody && !l.done) page();
        }), guard(function (e) {
          if (l.seq !== listSeq) return;
          l.busy = false;
          // The database predates the view: switch to the plain table.
          if (!mod && useView && first && (e.code === 'PGRST205' || e.code === '42P01' || e.status === 404)) {
            genViewMissing = true;
            renderGenerations();
            return;
          }
          if (!l.tbody) { fill(body, errorBox(e)); l.done = true; return; }
          l.error = 'Could not load more: ' + ((e && e.message) || e);
          footer();
        }));
      };

      /* (Re)starts watching the end of the list. Observing again makes the
         browser report at once, so a page that still leaves the end in view
         (tall screen, short rows) loads the next one without a scroll. */
      var watch = function () {
        if (!observer || !list || list.done) return;
        observer.unobserve(more);
        observer.observe(more);
      };

      if (typeof IntersectionObserver === 'function') {
        observer = new IntersectionObserver(function (entries) {
          if (!more.isConnected) { observer.disconnect(); return; }
          if (entries.some(function (e) { return e.isIntersecting; })) page();
        }, { rootMargin: '0px 0px 600px 0px' });
      }

      var reset = function () {
        list = { tbody: null, seen: {}, count: 0, total: null, last: null, done: false, busy: false, error: null, seq: ++listSeq };
        summary.textContent = '';
        fill(body, loading());
        more.textContent = '';
        page();
      };

      drawChips();
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'Generations' }), summary),
        mod ? h('p', { class: 'muted', text: 'Resumes generated by the people assigned to you.' }) : null,
        h('div', { class: 'tools' }, search,
          segmented('Sort', GEN_SORT, function () { return f.sort; }, function (v) { f.sort = v; reset(); }),
          toggle, clearAll),
        panel,
        chips,
        body,
        more));
      reset();
    });
  }

  /* --------------------------------------------------------- profile --- */

  function notFound(slot, what, back, label) {
    fill(slot, h('section', null, h('p', { class: 'empty', text: what + ' not found. It may have been deleted.' }), link(back, label)));
  }

  function renderProfile(id) {
    view('#/profiles', function (slot, guard) {
      if (pendingDelete.p[id]) { notFound(slot, 'Profile', '#/profiles', '← Profiles'); return; }
      var eq = 'eq.' + encodeURIComponent(id);
      Promise.all([
        get('profiles?id=' + eq + '&select=*'),
        get('profile_names?profile_id=' + eq + '&select=full_name,seen_at&order=seen_at.asc'),
        get('sessions?profile_id=' + eq + '&select=id,ip,user_agent,started_at,last_seen&order=last_seen.desc&limit=200'),
        get('generations?profile_id=' + eq + '&select=id,created_at,generated_at,company,role,profile_blocked&order=created_at.desc&limit=500')
      ]).then(function (r) {
        // The other profiles with the same full name and email: the same person.
        var key = r[0] && r[0][0] && r[0][0].identity_key;
        if (!key) return r.concat([[]]);
        return get('profiles?identity_key=eq.' + encodeURIComponent(key) + '&id=neq.' + encodeURIComponent(id) + '&select=id&limit=500')
          .then(function (g) { return r.concat([g]); });
      }).then(guard(function (r) {
        var base = r[0] && r[0][0];
        if (!base || pendingDelete.p[id]) { notFound(slot, 'Profile', '#/profiles', '← Profiles'); return; }
        var others = r[4].map(function (x) { return x.id; }).filter(function (x) { return !pendingDelete.p[x]; });
        var names = r[1], sessions = r[2];
        var gens = r[3].filter(function (g) { return !pendingDelete.g[g.id]; });
        var linkedSlot = h('div', null, loading());
        var top = h('div');
        var reason = h('input', { type: 'text', maxlength: '500', placeholder: 'Reason (only you see this)', 'aria-label': 'Block reason' });

        /* Only the part a block changes is redrawn, so a typed reason or the
           linked-profiles table is not thrown away. */
        var drawTop = function () {
          var p = withPending(base, 'id');
          top.textContent = '';
          append(top, [
            h('div', { class: 'head' }, h('h1', { text: nameOf(p.full_name) }), status(p.blocked)),
            h('dl', { class: 'facts' },
              h('dt', { text: 'Profile id' }), h('dd', { class: 'mono', text: p.id }),
              h('dt', { text: 'First seen' }), h('dd', { text: fmtTime(p.first_seen) }),
              h('dt', { text: 'Last seen' }), h('dd', null, fmtTime(p.last_seen) + ' (', when(p.last_seen), ')'),
              p.blocked ? [h('dt', { text: 'Blocked' }), h('dd', { text: fmtTime(p.blocked_at) + (p.block_reason ? ' - ' + p.block_reason : '') })] : null,
              others.length ? [h('dt', { text: 'Same person' }), h('dd', null,
                others.length + ' other profile' + (others.length === 1 ? '' : 's') + ' with this full name and email - ',
                link('#/group/' + encodeURIComponent(base.identity_key), 'view the group'))] : null),
            blockPanel(p, reason, function (flag) { setBlock(base, flag, reason.value.trim(), drawTop, others); }, others.length + 1)
          ]);
        };
        drawTop();

        fill(slot, h('section', null,
          link('#/profiles', '← Profiles'),
          top,
          moderatorsPanel(base.identity_key || 'id:' + base.id),
          h('h2', null, 'Profile details', base.data_updated_at ? h('span', { class: 'h2-note', text: 'saved ' + fmtTime(base.data_updated_at) }) : null),
          profileDetails(base),
          h('h2', { text: 'Name history' }),
          table(['Full name', 'First used'], names.map(function (n) { return [n.full_name, fmtTime(n.seen_at)]; }), 'No name recorded.'),
          h('h2', { text: 'Sessions' }),
          table(['IP address', 'Browser', 'Started', 'Last seen'], sessions.map(function (s) {
            return [s.ip || '', browser(s.user_agent), fmtTime(s.started_at), h('span', null, when(s.last_seen), isActive(s.last_seen) ? badge('Active', 'live') : null)];
          }), 'No sessions.'),
          h('h2', { text: 'Generated resumes (' + gens.length + ')' }),
          table(['Time', 'Company', 'Role', ''], gens.map(function (g) {
            return [link('#/g/' + g.id, fmtTime(madeAt(g))), g.company || '', g.role || '', g.profile_blocked ? badge('While blocked', 'bad') : ''];
          }), 'No resumes generated.'),
          h('h2', { text: 'Linked profiles' }),
          h('p', { class: 'muted', text: 'Other profiles seen on the same browser or IP address - useful for spotting a blocked person starting over.' }),
          linkedSlot,
          h('h2', { class: 'danger-title', text: 'Delete' }),
          h('p', { class: 'muted', text: 'Removes this profile with its name history, sessions and resumes. This cannot be undone.' }),
          h('button', {
            type: 'button', class: 'danger', text: 'Delete profile and records',
            onclick: function () {
              var label = nameOf(base.full_name);
              if (!confirm('Delete "' + label + '" and all of its records? This cannot be undone.')) return;
              pendingDelete.p[id] = true;
              location.hash = '#/profiles';
              background(function () { return req('DELETE', 'profiles?id=' + eq); },
                'Deleted "' + label + '"', 'Could not delete "' + label + '"',
                function () { delete pendingDelete.p[id]; if (location.hash === '#/profiles') route(); },
                function () { delete pendingDelete.p[id]; });
            }
          })));

        loadLinked(base, sessions, linkedSlot, guard);
      }), guard(function (e) { fill(slot, errorBox(e)); }));
    });
  }

  /* ----------------------------------------------------------- group --- */
  /* One person: every profile with the same full name and email. Shows each
     profile (browser), every IP address they used, and all their resumes;
     block / unblock applies to all of them. */
  function renderGroup(key) {
    view('#/profiles', function (slot, guard) {
      var g = null;
      get('profile_groups?group_key=eq.' + encodeURIComponent(key) + '&select=*').then(function (rows) {
        g = rows && rows[0];
        var ids = g ? (g.ids || []).filter(function (x) { return !pendingDelete.p[x]; }) : [];
        if (!ids.length) return null;
        var inIds = encodeURIComponent('in.(' + ids.join(',') + ')');
        return Promise.all([
          get('profiles?id=' + inIds + '&select=id,full_name,device_id,first_seen,last_seen,blocked,block_reason,blocked_at,generations(count)&order=first_seen.asc'),
          get('sessions?profile_id=' + inIds + '&select=profile_id,ip,user_agent,started_at,last_seen&order=last_seen.desc&limit=1000'),
          get('generations?profile_id=' + inIds + '&select=id,created_at,generated_at,company,role,profile_blocked,profile_id&order=created_at.desc&limit=500')
        ]);
      }).then(guard(function (r) {
        var members = r ? r[0].filter(function (m) { return !pendingDelete.p[m.id]; }) : [];
        if (!members.length) { notFound(slot, 'Person', '#/profiles', '← Profiles'); return; }
        var sessions = r[1];
        var gens = r[2].filter(function (x) { return !pendingDelete.g[x.id]; });

        var number = {};   // profile id -> "Profile 1", "Profile 2"... in creation order
        members.forEach(function (m, i) { number[m.id] = 'Profile ' + (i + 1); });
        var memberLink = function (pid) { return link('#/p/' + pid, number[pid] || 'Profile'); };
        var base = members[0], others = members.slice(1);
        var otherIds = others.map(function (m) { return m.id; });

        // IP addresses across all of this person's profiles.
        var byIp = {};
        sessions.forEach(function (s) {
          var k = s.ip || '(unknown)';
          var e = byIp[k] || (byIp[k] = { ip: k, browsers: {}, profiles: {}, first: s.started_at, last: s.last_seen });
          var b = browser(s.user_agent);
          if (b) e.browsers[b] = 1;
          e.profiles[s.profile_id] = 1;
          if (s.started_at < e.first) e.first = s.started_at;
          if (s.last_seen > e.last) e.last = s.last_seen;
        });
        var ips = Object.keys(byIp).map(function (k) { return byIp[k]; })
          .sort(function (a, b) { return String(b.last).localeCompare(String(a.last)); });

        /* The parts a block changes: heading, facts, block panel, profile list. */
        var top = h('div'), listSlot = h('div');
        var reason = h('input', { type: 'text', maxlength: '500', placeholder: 'Reason (only you see this)', 'aria-label': 'Block reason' });
        var draw = function () {
          var shown = members.map(function (m) { return withPending(m, 'id'); });
          var all = shown.every(function (m) { return m.blocked; }), any = shown.some(function (m) { return m.blocked; });
          var first = shown.reduce(function (a, m) { return !a || m.first_seen < a ? m.first_seen : a; }, '');
          var last = shown.reduce(function (a, m) { return !a || m.last_seen > a ? m.last_seen : a; }, '');
          top.textContent = '';
          append(top, [
            h('div', { class: 'head' }, h('h1', { text: nameOf(g.full_name) }), any && !all ? badge('Partly blocked', 'bad') : status(all)),
            h('dl', { class: 'facts' },
              h('dt', { text: 'Email' }), h('dd', { text: g.email || '' }),
              h('dt', { text: 'Profiles' }), h('dd', { text: shown.length + ' (one per browser)' }),
              h('dt', { text: 'IP addresses' }), h('dd', { text: String(ips.filter(function (e) { return e.ip !== '(unknown)'; }).length) }),
              h('dt', { text: 'Resumes' }), h('dd', { text: String(gens.length) }),
              h('dt', { text: 'Created' }), h('dd', { text: fmtTime(first) }),
              h('dt', { text: 'Last seen' }), h('dd', null, fmtTime(last) + ' (', when(last), ')')),
            blockPanel({ id: base.id, blocked: all }, reason, function (flag) {
              setBlock(base, flag, reason.value.trim(), draw, otherIds, others);
            }, shown.length)
          ]);
          fill(listSlot, table(['Profile', 'Status', 'Resumes', 'Created', 'Last seen'], shown.map(function (m) {
            var n = m.generations && m.generations[0] ? m.generations[0].count : 0;
            return [memberLink(m.id), status(m.blocked), String(n), fmtTime(m.first_seen),
              h('span', null, when(m.last_seen), isActive(m.last_seen) ? badge('Active', 'live') : null)];
          })));
        };
        draw();

        fill(slot, h('section', null,
          link('#/profiles', '← Profiles'),
          top,
          moderatorsPanel(g.group_key),
          h('h2', { text: 'Profiles (' + members.length + ')' }),
          h('p', { class: 'muted', text: 'Each profile is one browser. Open one for its full details, name history and sessions.' }),
          listSlot,
          h('h2', { text: 'IP addresses (' + ips.length + ')' }),
          table(['IP address', 'Browsers', 'Used by', 'First seen', 'Last seen'], ips.map(function (e) {
            return [e.ip, Object.keys(e.browsers).join(', '),
              Object.keys(e.profiles).map(function (pid) { return number[pid] || 'Profile'; }).join(', '),
              fmtTime(e.first), h('span', null, when(e.last), isActive(e.last) ? badge('Active', 'live') : null)];
          }), 'No sessions.'),
          h('h2', { text: 'Generated resumes (' + gens.length + ')' }),
          table(['Time', 'Company', 'Role', 'Profile', ''], gens.map(function (x) {
            return [link('#/g/' + x.id, fmtTime(madeAt(x))), x.company || '', x.role || '', memberLink(x.profile_id),
              x.profile_blocked ? badge('While blocked', 'bad') : ''];
          }), 'No resumes generated.')));
      }), guard(function (e) { fill(slot, errorBox(e)); }));
    });
  }

  /* Every field from the visitor's Profile page, as last saved. Plain text
     only: links are shown, not made clickable, since they come from visitors. */
  function profileDetails(p) {
    var d = p.data;
    if (!d || typeof d !== 'object') {
      return h('p', { class: 'empty', text: 'No profile details stored yet. They are sent the next time this profile is used.' });
    }
    var text = function (v) { return v == null ? '' : String(v).trim(); };
    var list = function (v) { return Array.isArray(v) ? v.filter(function (x) { return x && typeof x === 'object'; }) : []; };
    var facts = function (pairs) {
      var kids = [];
      pairs.forEach(function (pr) { if (text(pr[1])) kids.push(h('dt', { text: pr[0] }), h('dd', { text: text(pr[1]) })); });
      return kids.length ? h('dl', { class: 'facts' }, kids) : null;
    };
    var known = { fullName: 1, email: 1, phone: 1, location: 1, linkedIn: 1, gitHub: 1, website: 1, roleBasedJobTitle: 1, seniority: 1, jobTitle: 1, workExperiences: 1, educations: 1, certifications: 1 };
    var other = Object.keys(d).filter(function (k) { return !known[k] && d[k] !== '' && d[k] != null; });

    var work = list(d.workExperiences).filter(function (w) { return text(w.company) || text(w.jobTitle) || text(w.bulletPoints); });
    var edu = list(d.educations).filter(function (e) { return text(e.institution) || text(e.degreeMajor); });
    var certs = list(d.certifications).filter(function (c) { return text(c.institution) || text(c.certification); });

    var json = JSON.stringify(d, null, 2);
    return h('div', { class: 'details' },
      h('div', { class: 'panel' },
        h('h3', { text: 'Personal information' }),
        facts([['Full name', d.fullName], ['Email', d.email], ['Phone', d.phone], ['Location', d.location]]) || h('p', { class: 'muted', text: 'Not filled in.' }),
        h('h3', { text: 'Online presence' }),
        facts([['LinkedIn', d.linkedIn], ['GitHub', d.gitHub], ['Website', d.website]]) || h('p', { class: 'muted', text: 'Not filled in.' }),
        h('h3', { text: 'Job titles' }),
        facts([['Mode', d.roleBasedJobTitle ? 'Role-based (titles entered per job)' : 'From seniority level'], ['Seniority', d.seniority], ['Job title', d.jobTitle]]),
        other.length ? [h('h3', { text: 'Other fields' }), facts(other.map(function (k) { return [k, typeof d[k] === 'object' ? JSON.stringify(d[k]) : d[k]]; }))] : null),
      h('h3', { text: 'Work experience (' + work.length + ')' }),
      work.length ? work.map(function (w) {
        return h('div', { class: 'panel job' },
          h('div', { class: 'job-head' },
            h('strong', { text: text(w.company) || '(no company)' }),
            text(w.jobTitle) ? h('span', { text: ' · ' + text(w.jobTitle) }) : null),
          text(w.period) || text(w.location) ? h('p', { class: 'muted', text: [text(w.period), text(w.location)].filter(Boolean).join(' · ') }) : null,
          text(w.bulletPoints) ? h('div', { class: 'bullets', text: text(w.bulletPoints) }) : null);
      }) : h('p', { class: 'empty', text: 'None entered.' }),
      h('h3', { text: 'Education (' + edu.length + ')' }),
      table(['Institution', 'Degree / major', 'Period'], edu.map(function (e) { return [text(e.institution), text(e.degreeMajor), text(e.period)]; }), 'None entered.'),
      h('h3', { text: 'Certifications (' + certs.length + ')' }),
      table(['Institution', 'Certification', 'Date'], certs.map(function (c) { return [text(c.institution), text(c.certification), text(c.date)]; }), 'None entered.'),
      h('div', { class: 'tools' },
        h('button', {
          type: 'button', class: 'ghost', text: 'Download profile JSON',
          onclick: function () {
            var a = h('a', { href: URL.createObjectURL(new Blob([json], { type: 'application/json' })), download: 'profile-' + safeFile(d.fullName || p.full_name, 'profile') + '.json' });
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
          }
        })));
  }

  /* Block or unblock in the background. The screen shows the new state at
     once; `base` (the row as loaded) is updated when the server confirms, or
     the change is undone if it refuses. */
  var blockInFlight = {};
  /* groupIds: the other profiles with the same full name and email. The server
     blocks the whole group (rt_set_block); the screen shows that at once.
     groupRows: loaded rows for those profiles, updated when it is confirmed. */
  function setBlock(base, flag, reason, redraw, groupIds, groupRows) {
    var id = base.id;
    if (blockInFlight[id]) return;
    var ids = [id];
    (groupIds || []).forEach(function (x) { if (ids.indexOf(x) === -1) ids.push(x); });
    var change = flag
      ? { blocked: true, block_reason: reason || null, blocked_at: new Date().toISOString() }
      : { blocked: false, block_reason: null, blocked_at: null };
    ids.forEach(function (x) { pendingBlock[x] = change; blockInFlight[x] = true; });
    redraw();
    var finish = function () {
      ids.forEach(function (x) { delete blockInFlight[x]; if (pendingBlock[x] === change) delete pendingBlock[x]; });
      redraw();
    };
    var what = ids.length > 1 ? ids.length + ' profiles with this name and email' : 'Profile';
    background(function () { return rpc('rt_set_block', { p_profile_id: id, p_blocked: flag, p_reason: flag ? (reason || null) : null }); },
      what + (flag ? ' blocked' : ' unblocked'),
      flag ? 'Could not block' : 'Could not unblock',
      finish,
      function () {
        [base].concat(groupRows || []).forEach(function (row) { for (var k in change) row[k] = change[k]; });
        finish();
      });
  }

  /* size: how many profiles share this full name and email (1 = just this one). */
  function blockPanel(p, reason, onChange, size) {
    var box = h('div', { class: 'panel' });
    var saving = !!blockInFlight[p.id];
    var group = size > 1;
    if (p.blocked) {
      append(box, [
        h('p', { text: group
          ? 'All ' + size + ' profiles with this full name and email are blocked: they cannot open the Preview tab, and a new profile with the same name and email is blocked as soon as it is saved. Their other activity is still recorded.'
          : 'This profile cannot open the Preview tab, and a new profile with the same full name and email is blocked as soon as it is saved. Its other activity is still recorded.' }),
        h('div', { class: 'tools' },
          h('button', { type: 'button', text: group ? 'Unblock all ' + size : 'Unblock profile', disabled: saving, onclick: function () { onChange(false); } }),
          saving ? h('span', { class: 'muted', text: 'Saving…' }) : null)
      ]);
    } else {
      append(box, [
        h('p', { text: group
          ? 'Blocking hides the Preview tab for all ' + size + ' profiles with this full name and email within a minute, on every browser and IP address, and for any new profile that uses the same name and email. Other people are not affected.'
          : 'Blocking hides the Preview tab for this profile within a minute, on every browser it is used in, and for any new profile that uses the same full name and email. Other people are not affected.' }),
        h('div', { class: 'tools' }, reason,
          h('button', { type: 'button', class: 'danger', text: group ? 'Block all ' + size : 'Block profile', disabled: saving, onclick: function () { onChange(true); } }),
          saving ? h('span', { class: 'muted', text: 'Saving…' }) : null)
      ]);
    }
    return box;
  }

  function loadLinked(p, sessions, slot, guard) {
    var ips = [];
    sessions.forEach(function (s) { if (s.ip && ips.indexOf(s.ip) === -1) ips.push(s.ip); });
    var notMe = '&id=neq.' + encodeURIComponent(p.id);
    var jobs = [
      p.device_id ? get('profiles?device_id=eq.' + encodeURIComponent(p.device_id) + notMe + '&select=id,full_name,blocked,last_seen&limit=100') : Promise.resolve([]),
      ips.length ? get('sessions?ip=in.' + encodeURIComponent('(' + ips.slice(0, 50).map(quote).join(',') + ')') + '&profile_id=neq.' + encodeURIComponent(p.id) +
        '&select=profile_id,ip,profiles(full_name,blocked,last_seen)&order=last_seen.desc&limit=500') : Promise.resolve([])
    ];
    Promise.all(jobs).then(guard(function (r) {
      var map = {};
      r[0].forEach(function (x) { map[x.id] = { id: x.id, name: x.full_name, blocked: x.blocked, last: x.last_seen, why: ['same browser'] }; });
      r[1].forEach(function (s) {
        var pr = s.profiles || {};
        var m = map[s.profile_id] || (map[s.profile_id] = { id: s.profile_id, name: pr.full_name, blocked: pr.blocked, last: pr.last_seen, why: [] });
        var tag = 'IP ' + s.ip;
        if (m.why.indexOf(tag) === -1) m.why.push(tag);
      });
      var rows = visible(Object.keys(map).map(function (k) { return map[k]; }), 'id');
      rows.sort(function (a, b) { return String(b.last).localeCompare(String(a.last)); });
      fill(slot, table(['Name', 'Status', 'Shared', 'Last seen'], rows.map(function (m) {
        return [link('#/p/' + m.id, nameOf(m.name)), status(m.blocked), m.why.join(', '), when(m.last)];
      }), 'No other profiles share this browser or IP address.'));
    }), guard(function (e) { fill(slot, errorBox(e)); }));
  }

  /* ------------------------------------------------------ generation --- */

  function renderGeneration(id) {
    view('#/generations', function (slot, guard) {
      get('generations?id=eq.' + encodeURIComponent(id) + '&select=*,profiles(full_name)').then(guard(function (rows) {
        var g = rows && rows[0];
        if (!g || pendingDelete.g[g.id] || pendingDelete.p[g.profile_id]) { notFound(slot, 'Resume', '#/generations', '← Generations'); return; }
        var name = nameOf(g.profiles && g.profiles.full_name);
        var text = JSON.stringify(g.resume, null, 2);
        var copyBtn = h('button', {
          type: 'button', class: 'ghost', text: 'Copy JSON',
          onclick: function () {
            navigator.clipboard.writeText(text).then(function () { copyBtn.textContent = 'Copied'; setTimeout(function () { copyBtn.textContent = 'Copy JSON'; }, 1500); },
              function () { toast('Copy failed - select the text below instead.', 'bad'); });
          }
        });
        fill(slot, h('section', null,
          link('#/generations', '← Generations'),
          h('div', { class: 'head' }, h('h1', { text: (g.company || 'Unknown company') + (g.role ? ' · ' + g.role : '') }),
            g.profile_blocked ? badge('While blocked', 'bad') : null),
          h('dl', { class: 'facts' },
            h('dt', { text: 'Profile' }), h('dd', null, link('#/p/' + g.profile_id, name)),
            h('dt', { text: 'Company' }), h('dd', { text: g.company || '' }),
            h('dt', { text: 'Role' }), h('dd', { text: g.role || '' }),
            h('dt', { text: 'Generated' }), h('dd', { text: fmtTime(madeAt(g)) }),
            lateBy(g) ? [h('dt', { text: 'Received' }), h('dd', { text: fmtTime(g.created_at) + ' (sent late - the browser was offline or waiting)' })] : null),
          h('div', { class: 'tools' },
            h('button', {
              type: 'button', text: 'Download JSON',
              onclick: function () {
                var a = h('a', {
                  href: URL.createObjectURL(new Blob([text], { type: 'application/json' })),
                  download: 'resume-' + safeFile(name, 'profile') + '-' + safeFile(g.company, 'company') + '-' + String(g.created_at).slice(0, 10) + '.json'
                });
                document.body.appendChild(a); a.click(); a.remove();
                setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
              }
            }),
            copyBtn,
            h('button', {
              type: 'button', class: 'danger', text: 'Delete',
              onclick: function () {
                if (!confirm('Delete this resume record? This cannot be undone.')) return;
                var back = '#/p/' + g.profile_id;
                pendingDelete.g[g.id] = true;
                location.hash = back;
                background(function () { return req('DELETE', 'generations?id=eq.' + encodeURIComponent(g.id)); },
                  'Resume record deleted', 'Could not delete the resume record',
                  function () { delete pendingDelete.g[g.id]; if (location.hash === back || location.hash === '#/generations') route(); },
                  function () { delete pendingDelete.g[g.id]; });
              }
            })),
          h('pre', { class: 'json', text: text })));
      }), guard(function (e) { fill(slot, errorBox(e)); }));
    });
  }

  /* ------------------------------------------------------ moderators --- */

  /* A missing table or function means the database predates moderators. */
  function setupError(e) {
    if (e && (e.code === 'PGRST205' || e.code === 'PGRST202' || e.code === '42P01' || e.status === 404)) {
      return new Error('This needs the latest database setup: re-run supabase/setup.sql in the Supabase SQL Editor.');
    }
    return e;
  }

  function saveFile(text, name) {
    var a = h('a', { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  }

  function copyButton(text) {
    var btn = h('button', {
      type: 'button', class: 'ghost', text: 'Copy JSON',
      onclick: function () {
        navigator.clipboard.writeText(text).then(function () { btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = 'Copy JSON'; }, 1500); },
          function () { toast('Copy failed - select the text below instead.', 'bad'); });
      }
    });
    return btn;
  }

  function modLabel(m) { return (m.name || m.email) + (m.status === 'pending' ? ' (pending)' : ''); }

  var MOD_STATUS = { pending: ['Pending', 'live'], approved: ['Approved', 'ok'], removed: ['Removed', 'bad'] };
  function modStatus(s) { var b = MOD_STATUS[s] || [s, '']; return badge(b[0], b[1]); }

  /* ---- moderator's own pages */

  var peopleFilter = { q: '' };

  function renderPeople() {
    view('#/people', function (slot, guard) {
      var body = h('div', null, loading());
      var search = h('input', { type: 'search', value: peopleFilter.q, placeholder: 'Search name or email', 'aria-label': 'Search name or email' });
      var t = null;
      var load = function () {
        var q = 'mod_people?select=group_key,full_name,email,first_seen,resumes,last_resume&order=last_resume.desc.nullslast,first_seen.desc&limit=1000';
        if (peopleFilter.q) {
          var v = quote('*' + peopleFilter.q + '*');
          q += '&or=' + encodeURIComponent('(full_name.ilike.' + v + ',email.ilike.' + v + ')');
        }
        get(q).then(guard(function (rows) {
          fill(body, table(['Name', 'Email', 'Resumes', 'Last resume', 'First seen'], rows.map(function (p) {
            return [link('#/person/' + encodeURIComponent(p.group_key), nameOf(p.full_name)), p.email || '', String(p.resumes || 0),
              p.last_resume ? when(p.last_resume) : '', fmtTime(p.first_seen)];
          }), peopleFilter.q ? 'No one matches.' : 'No one is assigned to you yet. The admin chooses who you can see.'));
        }), guard(function (e) { fill(body, errorBox(e)); }));
      };
      search.addEventListener('input', function () {
        clearTimeout(t);
        t = setTimeout(function () { peopleFilter.q = search.value.trim(); load(); }, 300);
      });
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'My people' })),
        h('p', { class: 'muted', text: 'The people the admin assigned to you: one row per full name and email, from any browser.' }),
        h('div', { class: 'tools' }, search),
        body));
      load();
    });
  }

  function renderPerson(key) {
    view('#/people', function (slot, guard) {
      var k = 'eq.' + encodeURIComponent(key);
      Promise.all([
        get('mod_people?group_key=' + k + '&select=group_key,full_name,email,first_seen,resumes,last_resume'),
        get('mod_profiles?group_key=' + k + '&select=id,full_name,email,data,data_updated_at,first_seen&order=data_updated_at.desc.nullslast,first_seen.desc'),
        get('mod_profile_names?group_key=' + k + '&select=full_name,seen_at&order=seen_at.asc'),
        get('mod_generations?group_key=' + k + '&select=id,company,role,created_at,generated_at&order=created_at.desc&limit=1000')
      ]).then(guard(function (r) {
        var p = r[0][0];
        if (!p) {
          fill(slot, h('section', null, h('p', { class: 'empty', text: 'This person is not assigned to you, or no longer exists.' }), link('#/people', '← My people')));
          return;
        }
        var profiles = r[1], latest = profiles[0], gens = r[3];
        var seen = {};
        var names = r[2].filter(function (n) { if (seen[n.full_name]) return false; seen[n.full_name] = 1; return true; });
        var all = h('button', {
          type: 'button', class: 'ghost', text: 'Download all resumes (JSON)',
          onclick: function () {
            all.disabled = true; all.textContent = 'Preparing…';
            get('mod_generations?group_key=' + k + '&select=id,company,role,created_at,generated_at,resume&order=created_at.desc&limit=1000')
              .then(function (rows) {
                saveFile(JSON.stringify(rows.map(function (g) {
                  return { company: g.company, role: g.role, generated: madeAt(g), resume: g.resume };
                }), null, 2), 'resumes-' + safeFile(p.full_name, 'person') + '.json');
              }, function (e) { toast('Could not download: ' + ((e && e.message) || e), 'bad'); })
              .then(function () { all.disabled = false; all.textContent = 'Download all resumes (JSON)'; });
          }
        });
        fill(slot, h('section', null,
          link('#/people', '← My people'),
          h('div', { class: 'head' }, h('h1', { text: nameOf(p.full_name) })),
          h('dl', { class: 'facts' },
            h('dt', { text: 'Email' }), h('dd', { text: p.email || '' }),
            h('dt', { text: 'Resumes' }), h('dd', { text: String(p.resumes || 0) }),
            h('dt', { text: 'First seen' }), h('dd', { text: fmtTime(p.first_seen) }),
            p.last_resume ? [h('dt', { text: 'Last resume' }), h('dd', null, fmtTime(p.last_resume) + ' (', when(p.last_resume), ')')] : null),
          h('h2', null, 'Profile details', latest && latest.data_updated_at
            ? h('span', { class: 'h2-note', text: 'saved ' + fmtTime(latest.data_updated_at) + (profiles.length > 1 ? ' · the latest of ' + profiles.length + ' browsers' : '') }) : null),
          latest ? profileDetails(latest) : h('p', { class: 'empty', text: 'No profile details stored yet.' }),
          h('h2', { text: 'Name history' }),
          table(['Full name', 'First used'], names.map(function (n) { return [n.full_name, fmtTime(n.seen_at)]; }), 'No name recorded.'),
          h('h2', { text: 'Generated resumes (' + gens.length + ')' }),
          table(['Time', 'Company', 'Role'], gens.map(function (g) {
            return [link('#/g/' + g.id, fmtTime(madeAt(g))), g.company || '', g.role || ''];
          }), 'No resumes generated yet.'),
          gens.length ? h('div', { class: 'tools' }, all) : null));
      }), guard(function (e) { fill(slot, errorBox(e)); }));
    });
  }

  function renderModGeneration(id) {
    view('#/generations', function (slot, guard) {
      get('mod_generations?id=eq.' + encodeURIComponent(id) + '&select=id,group_key,full_name,company,role,created_at,generated_at,resume').then(guard(function (rows) {
        var g = rows && rows[0];
        if (!g) {
          fill(slot, h('section', null, h('p', { class: 'empty', text: 'Resume not found, or its person is not assigned to you.' }), link('#/generations', '← Generations')));
          return;
        }
        var name = nameOf(g.full_name);
        var text = JSON.stringify(g.resume, null, 2);
        fill(slot, h('section', null,
          link('#/generations', '← Generations'),
          h('div', { class: 'head' }, h('h1', { text: (g.company || 'Unknown company') + (g.role ? ' · ' + g.role : '') })),
          h('dl', { class: 'facts' },
            h('dt', { text: 'Person' }), h('dd', null, link('#/person/' + encodeURIComponent(g.group_key), name)),
            h('dt', { text: 'Company' }), h('dd', { text: g.company || '' }),
            h('dt', { text: 'Role' }), h('dd', { text: g.role || '' }),
            h('dt', { text: 'Generated' }), h('dd', { text: fmtTime(madeAt(g)) })),
          h('div', { class: 'tools' },
            h('button', {
              type: 'button', text: 'Download JSON',
              onclick: function () { saveFile(text, 'resume-' + safeFile(name, 'profile') + '-' + safeFile(g.company, 'company') + '-' + String(madeAt(g)).slice(0, 10) + '.json'); }
            }),
            copyButton(text)),
          h('pre', { class: 'json', text: text })));
      }), guard(function (e) { fill(slot, errorBox(e)); }));
    });
  }

  /* ---- admin: moderator accounts */

  var pendingMod = {};          // moderator id -> status being saved
  var pendingModDelete = {};    // moderator ids being deleted

  /* Approve, remove or restore in the background; `redraw` shows it at once.
     Approving also confirms the account's email on the server. */
  function setModerator(m, status, redraw) {
    if (status === 'removed' && !confirm('Remove ' + modLabel(m) + '? They lose access at once. Their assigned people are kept in case you restore them.')) return;
    pendingMod[m.user_id] = status;
    redraw();
    var label = m.name || m.email;
    var result = null;
    background(function () { return rpc('rt_set_moderator', { p_user_id: m.user_id, p_status: status }).then(function (r) { result = r; }); },
      (status === 'approved' ? 'Approved ' : status === 'removed' ? 'Removed ' : 'Updated ') + label,
      'Could not update ' + label,
      function () { delete pendingMod[m.user_id]; redraw(); },
      function () {
        m.status = status;
        if (result && typeof result.email_confirmed === 'boolean') m.email_confirmed = result.email_confirmed;
        delete pendingMod[m.user_id];
        redraw();
        if (status === 'approved' && result && result.email_confirmed === false) {
          toast(label + ' is approved, but Supabase did not let the console confirm their email. Confirm it in Supabase under Authentication > Users so they can sign in.', 'bad');
        }
      });
  }

  /* Deletes the account for good, in the background. `after` runs at once
     (redraw or leave the page); `undo` puts it back if the server refuses. */
  function deleteModerator(m, after, undo) {
    var label = m.name || m.email;
    if (!confirm('Delete the account of ' + modLabel(m) + ' (' + m.email + ')? They can no longer sign in, and their assigned people are cleared. This cannot be undone.')) return;
    pendingModDelete[m.user_id] = true;
    after();
    background(function () { return rpc('rt_delete_moderator', { p_user_id: m.user_id }); },
      'Deleted the account of ' + label, 'Could not delete ' + label,
      function () { delete pendingModDelete[m.user_id]; if (undo) undo(); },
      function () { delete pendingModDelete[m.user_id]; });
  }

  function unconfirmed(m) { return m.email_confirmed === false && m.status !== 'approved'; }

  function modWithPending(m) {
    if (!pendingMod[m.user_id]) return m;
    var r = {}, k;
    for (k in m) r[k] = m[k];
    r.status = pendingMod[m.user_id];
    return r;
  }

  /* Pending: Approve / Delete. Approved: Remove (keeps the account, can be
     restored). Removed: Restore / Delete. onDelete(base) deletes. */
  function modActions(m, base, redraw, onDelete) {
    var saving = !!pendingMod[m.user_id];
    var go = function (s) { return function () { setModerator(base, s, redraw); }; };
    var del = h('button', { type: 'button', class: 'ghost danger-text', text: 'Delete', disabled: saving, onclick: function () { onDelete(base); } });
    if (m.status === 'pending') {
      return h('span', { class: 'flags' },
        h('button', { type: 'button', text: 'Approve', disabled: saving, onclick: go('approved') }), del);
    }
    if (m.status === 'approved') return h('button', { type: 'button', class: 'ghost', text: 'Remove', disabled: saving, onclick: go('removed') });
    return h('span', { class: 'flags' },
      h('button', { type: 'button', class: 'ghost', text: 'Restore', disabled: saving, onclick: go('approved') }), del);
  }

  function renderModerators() {
    view('#/moderators', function (slot, guard) {
      var body = h('div', null, loading());
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'Moderators' })),
        h('p', { class: 'muted', text: 'Moderators create their own account with "Create one" on this console\'s sign-in page - send them this page\'s address. '
          + 'New accounts wait here until you approve them. A moderator sees only the people you assign to them (their Profile page fields, name history and resumes, '
          + 'with JSON download) and never IP addresses, browsers or block status. They cannot block, delete or change anything.' }),
        body));
      get('moderators?select=*,assignments(count)&order=created_at.desc').then(guard(function (rows) {
        var order = { pending: 0, approved: 1, removed: 2 };
        var draw = function () {
          var shown = rows.filter(function (m) { return !pendingModDelete[m.user_id]; })
            .map(function (m) { return { base: m, m: modWithPending(m) }; });
          shown.sort(function (a, b) { return (order[a.m.status] - order[b.m.status]) || String(b.m.created_at).localeCompare(String(a.m.created_at)); });
          fill(body, table(['Name', 'Email', 'Status', 'People', 'Signed up', 'Last signed in', ''], shown.map(function (x) {
            var m = x.m, n = m.assignments && m.assignments[0] ? m.assignments[0].count : 0;
            return [link('#/m/' + m.user_id, m.name || '(no name)'),
              h('span', null, m.email, unconfirmed(m) ? h('span', { class: 'badge late inline', title: 'Cannot sign in until approved', text: 'Email not confirmed' }) : null),
              modStatus(m.status), String(n), fmtTime(m.created_at),
              m.last_seen ? when(m.last_seen) : h('span', { class: 'muted', text: 'Never' }),
              modActions(m, x.base, draw, function (b) { deleteModerator(b, draw, draw); })];
          }), 'No moderator accounts yet.'));
        };
        draw();
      }), guard(function (e) { fill(body, errorBox(setupError(e))); }));
    });
  }

  function renderModerator(uid) {
    view('#/moderators', function (slot, guard) {
      var eq = 'eq.' + encodeURIComponent(uid);
      Promise.all([
        get('moderators?user_id=' + eq + '&select=*'),
        get('assignments?moderator_id=' + eq + '&select=group_key,assigned_at&order=assigned_at.desc')
      ]).then(function (r) {
        var keys = r[1].map(function (a) { return a.group_key; });
        if (!keys.length) return r.concat([[]]);
        return get('profile_groups?group_key=in.' + encodeURIComponent('(' + keys.map(quote).join(',') + ')') + '&select=group_key,full_name,email,ids,profiles,resumes')
          .then(function (g) { return r.concat([g]); });
      }).then(guard(function (r) {
        var base = r[0] && r[0][0];
        if (!base || pendingModDelete[uid]) { notFound(slot, 'Moderator', '#/moderators', '← Moderators'); return; }
        var leave = function () { location.hash = '#/moderators'; };
        var onDelete = function (b) { deleteModerator(b, leave, function () { if (location.hash === '#/moderators') route(); }); };
        var groups = {};
        r[2].forEach(function (g) { groups[g.group_key] = g; });
        var assigned = r[1].map(function (a) { return { key: a.group_key, at: a.assigned_at, g: groups[a.group_key] || null }; });
        var top = h('div'), listSlot = h('div'), found = h('div');
        var label = base.name || base.email;

        var drawTop = function () {
          var m = modWithPending(base);
          top.textContent = '';
          append(top, [
            h('div', { class: 'head' }, h('h1', { text: base.name || '(no name)' }), modStatus(m.status)),
            h('dl', { class: 'facts' },
              h('dt', { text: 'Email' }), h('dd', null, m.email,
                unconfirmed(m) ? h('span', { class: 'badge late inline', text: 'Email not confirmed' }) : null),
              h('dt', { text: 'Signed up' }), h('dd', { text: fmtTime(m.created_at) }),
              h('dt', { text: 'Last signed in' }), m.last_seen ? h('dd', null, fmtTime(m.last_seen) + ' (', when(m.last_seen), ')') : h('dd', { text: 'Never' }),
              m.decided_at ? [h('dt', { text: 'Status changed' }), h('dd', { text: fmtTime(m.decided_at) })] : null),
            h('div', { class: 'panel' },
              h('p', { text: m.status === 'pending'
                ? 'This account is waiting for approval and sees nothing yet.' + (unconfirmed(m) ? ' Its email is not confirmed, so it cannot sign in either; approving confirms it.' : '')
                : m.status === 'approved' ? 'This moderator can see the people below.'
                : 'This account is removed and sees nothing. Restoring it gives back the people below.' }),
              h('div', { class: 'tools' }, modActions(m, base, drawTop, onDelete)))
          ]);
        };

        var isAssigned = function (key) { return assigned.some(function (a) { return a.key === key; }); };
        var assign = function (g, flag) {
          var before = assigned.slice();
          if (flag) assigned.unshift({ key: g.group_key, at: new Date().toISOString(), g: g });
          else assigned = assigned.filter(function (a) { return a.key !== g.group_key; });
          drawList(); drawFound();
          var who = nameOf(g.full_name);
          background(function () { return rpc('rt_assign', { p_moderator_id: uid, p_group_key: g.group_key, p_assigned: flag }); },
            flag ? who + ' assigned to ' + label : who + ' unassigned from ' + label,
            flag ? 'Could not assign ' + who : 'Could not unassign ' + who,
            function () { assigned = before; drawList(); drawFound(); });
        };

        var drawList = function () {
          fill(listSlot, table(['Name', 'Email', 'Resumes', 'Assigned', ''], assigned.map(function (a) {
            var g = a.g || { group_key: a.key, full_name: null, ids: [], profiles: 0 };
            return [a.g ? link(groupLink(g), nameOf(g.full_name)) : h('span', { class: 'muted', text: '(no profiles left)' }),
              g.email || '', String(g.resumes || 0), fmtTime(a.at),
              h('button', { type: 'button', class: 'ghost', text: 'Unassign', onclick: function () { assign(g, false); } })];
          }), 'No one assigned yet. Find people below.'));
        };

        var results = [];
        var drawFound = function () {
          fill(found, results.length ? table(['Name', 'Email', 'Profiles', 'Resumes', ''], results.map(function (g) {
            return [link(groupLink(g), nameOf(g.full_name)), g.email || '', String(g.profiles), String(g.resumes || 0),
              isAssigned(g.group_key) ? h('span', { class: 'muted', text: 'Assigned' })
                : h('button', { type: 'button', text: 'Assign', onclick: function () { assign(g, true); } })];
          })) : h('p', { class: 'empty', text: search.value.trim() ? 'No one matches.' : 'Type a name or email to find people.' }));
        };
        var search = h('input', { type: 'search', placeholder: 'Find a person by name or email', 'aria-label': 'Find a person by name or email' });
        var t = null, seq = 0;
        search.addEventListener('input', function () {
          clearTimeout(t);
          t = setTimeout(function () {
            var s = search.value.trim(), mine = ++seq;
            if (!s) { results = []; drawFound(); return; }
            var v = quote('*' + s + '*');
            get('profile_groups?select=group_key,full_name,email,ids,profiles,resumes&order=last_seen.desc&limit=20&or=' + encodeURIComponent('(full_name.ilike.' + v + ',email.ilike.' + v + ')'))
              .then(guard(function (rows) { if (mine === seq) { results = rows; drawFound(); } }), guard(function (e) { if (mine === seq) fill(found, errorBox(e)); }));
          }, 300);
        });

        drawTop(); drawList(); drawFound();
        fill(slot, h('section', null,
          link('#/moderators', '← Moderators'),
          top,
          h('h2', { text: 'Assigned people' }),
          h('p', { class: 'muted', text: 'Each person is one full name and email: every browser they use, now or later, is included.' }),
          listSlot,
          h('h2', { text: 'Assign a person' }),
          h('div', { class: 'tools' }, search),
          found));
      }), guard(function (e) { fill(slot, errorBox(setupError(e))); }));
    });
  }

  /* On a profile or person page: which moderators can see this person, with
     controls to change it. key is the person's group key. */
  function moderatorsPanel(key) {
    var box = h('div', { class: 'panel' }, h('h3', { text: 'Moderators' }), loading());
    Promise.all([
      get('assignments?group_key=eq.' + encodeURIComponent(key) + '&select=moderator_id'),
      get('moderators?status=neq.removed&select=user_id,name,email,status&order=created_at.asc')
    ]).then(function (r) {
      var assigned = {};
      r[0].forEach(function (a) { assigned[a.moderator_id] = true; });
      var mods = r[1];
      var draw = function () {
        var on = mods.filter(function (m) { return assigned[m.user_id]; });
        var off = mods.filter(function (m) { return !assigned[m.user_id]; });
        var pick = h('select', { 'aria-label': 'Moderator to assign' },
          h('option', { value: '', text: 'Choose a moderator…' }),
          off.map(function (m) { return h('option', { value: m.user_id, text: modLabel(m) }); }));
        box.textContent = '';
        append(box, [
          h('h3', { text: 'Moderators' }),
          on.length ? h('div', { class: 'chips' }, on.map(function (m) {
            return h('button', { type: 'button', class: 'chip', title: 'Unassign', 'aria-label': 'Unassign ' + modLabel(m), onclick: function () { change(m, false); } },
              modLabel(m), h('span', { 'aria-hidden': 'true', text: ' ×' }));
          })) : h('p', { class: 'muted', text: 'No moderator can see this person.' }),
          !mods.length ? h('p', { class: 'muted', text: 'No moderators yet: they sign up on the console\'s sign-in page, then you approve them under Moderators.' })
            : off.length ? h('div', { class: 'tools' }, pick, h('button', {
              type: 'button', class: 'ghost', text: 'Assign',
              onclick: function () {
                var m = mods.filter(function (x) { return x.user_id === pick.value; })[0];
                if (m) change(m, true);
              }
            })) : null
        ]);
      };
      var change = function (m, flag) {
        if (flag) assigned[m.user_id] = true; else delete assigned[m.user_id];
        draw();
        background(function () { return rpc('rt_assign', { p_moderator_id: m.user_id, p_group_key: key, p_assigned: flag }); },
          flag ? 'Assigned to ' + modLabel(m) : 'Unassigned from ' + modLabel(m),
          flag ? 'Could not assign' : 'Could not unassign',
          function () { if (flag) delete assigned[m.user_id]; else assigned[m.user_id] = true; draw(); });
      };
      draw();
    }, function (e) {
      box.textContent = '';
      append(box, [h('h3', { text: 'Moderators' }), errorBox(setupError(e))]);
    });
    return box;
  }

  /* ----------------------------------------------------------- route --- */

  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function decodeKey(s) {
    try { return decodeURIComponent(s); } catch (e) { return null; }   // malformed address
  }

  function route() {
    if (!session || !role) { renderLogin(); return; }
    if (role === 'pending') { renderPending(); return; }
    var hash = location.hash || '';
    var m;
    if (role === 'moderator') {
      if ((m = hash.match(/^#\/person\/(.+)$/)) && decodeKey(m[1])) renderPerson(decodeKey(m[1]));
      else if ((m = hash.match(/^#\/g\/(\d+)$/))) renderModGeneration(m[1]);
      else if (hash === '#/generations') renderGenerations();
      else if (hash === '#/people') renderPeople();
      else location.hash = '#/people';
      return;
    }
    if ((m = hash.match(/^#\/m\/(.+)$/)) && UUID.test(m[1])) renderModerator(m[1]);
    else if (hash === '#/moderators') renderModerators();
    else if ((m = hash.match(/^#\/p\/(.+)$/)) && UUID.test(m[1])) renderProfile(m[1]);
    else if ((m = hash.match(/^#\/g\/(\d+)$/))) renderGeneration(m[1]);
    else if ((m = hash.match(/^#\/group\/(.+)$/))) {
      var key = null;
      try { key = decodeURIComponent(m[1]); } catch (e) { /* malformed address */ }
      if (key) renderGroup(key); else location.hash = '#/profiles';
    }
    else if (hash === '#/profiles') renderProfiles();
    else if (hash === '#/generations') renderGenerations();
    else if (hash === '#/active') renderActive();
    else location.hash = '#/active';
  }

  window.addEventListener('hashchange', route);

  loadApi().then(function () {
    try { session = JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); } catch (e) { session = null; }
    if (!session) { renderLogin(); return; }
    // A stored session is re-checked, so a removed account is turned away.
    fresh().then(whoami).then(enter, function () { signOut(); });
  }, function (e) {
    mount(h('div', { class: 'center' }, errorBox(e)));
  });
})();
