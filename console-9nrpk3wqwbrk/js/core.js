/* Resume Tailor console - core
 *
 * The console is split into plain scripts that share one namespace,
 * window.RTConsole (called C in each file). They load in this order:
 *
 *   core.js         state, DOM helper, formats, Supabase auth and data calls
 *   ui.js           reusable components (tables, filters, lists, panels...)
 *   generations.js  Generations list and resume pages (admin and moderator)
 *   profiles.js     Active now, Profiles, profile and person pages, blocking
 *   moderators.js   moderator accounts (admin) and the moderator's own pages
 *   app.js          sign-in, sign-up, routing, start-up
 *
 * What actually protects the data is the database: every table is closed to
 * the public key, only the admin account (checked inside Supabase by
 * rt_is_admin, never named here) can read it or block profiles, and a
 * moderator reads only the mod_* views and rt_mod_linked, which return just
 * the people assigned to them. These files only draw what the database
 * allows.
 *
 * Everything shown comes from visitors (names, companies, JSON, browsers), so
 * it is only ever written with textContent - never as HTML.
 *
 * Changes run in the background: they show on screen at once and the request
 * completes behind it. If the server refuses, the change is undone on screen
 * and a notice says why.
 */
(function (C) {
  'use strict';

  /* ----------------------------------------------------------- state --- */

  C.SESSION_KEY = 'rt-console-session';

  C.state = {
    api: null,        // { url, key }
    session: null,    // { access_token, refresh_token, expires_at }
    /* Once signed in: 'admin', 'moderator' (sees only assigned people, changes
       nothing) or 'pending' (a new account waiting for approval). Only a
       display choice: the database enforces the same rules itself. */
    role: null,
    timers: [],
    renderSeq: 0
  };

  /* Changes still being saved, so every view shows them until confirmed. */
  C.pending = {
    block: {},                // profile id -> { blocked, block_reason, blocked_at }
    del: { p: {}, g: {} },    // profile ids / generation ids being deleted
    mod: {},                  // moderator id -> status being saved
    modDel: {}                // moderator ids being deleted
  };

  /* A row as it will be once pending block changes land. idKey names the
     profile id field ('id' on profiles, 'profile_id' on sessions). */
  C.withPending = function (row, idKey) {
    var o = row && C.pending.block[row[idKey]];
    if (!o) return row;
    return C.merge(row, o);
  };

  /* Rows minus those being deleted, with pending blocks applied. */
  C.visible = function (rows, idKey, genKey) {
    var del = C.pending.del;
    return rows.filter(function (r) {
      return !del.p[r[idKey]] && !(genKey && del.g[r[genKey]]);
    }).map(function (r) { return C.withPending(r, idKey); });
  };

  C.merge = function (a, b) {
    var r = {}, k;
    for (k in a) r[k] = a[k];
    for (k in b) r[k] = b[k];
    return r;
  };

  /* ------------------------------------------------------------- dom --- */

  /* h('tag', { class, text, onclick, attr... }, ...children). Children may be
     nodes, strings, arrays or null. Text is always set as text, never HTML. */
  C.h = function (tag, attrs) {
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
    C.append(el, [].slice.call(arguments, 2));
    return el;
  };

  C.append = function (el, kids) {
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      if (c == null || c === false) continue;
      if (Array.isArray(c)) C.append(el, c);
      else el.appendChild(typeof c === 'object' ? c : document.createTextNode(String(c)));
    }
  };

  /* Replaces the whole page. */
  C.mount = function (node) {
    var app = document.getElementById('app');
    app.textContent = '';
    app.appendChild(node);
  };

  /* Replaces what is inside one slot. */
  C.fill = function (slot, node) { slot.textContent = ''; C.append(slot, [node]); };

  C.clearTimers = function () {
    var t = C.state.timers;
    while (t.length) clearInterval(t.pop());
  };

  /* --------------------------------------------------------- formats --- */

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  C.fmtTime = function (iso) {
    if (!iso) return '';
    var d = new Date(iso);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  };

  C.ago = function (iso) {
    if (!iso) return '';
    var s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  };

  C.browser = function (ua) {
    ua = ua || '';
    if (!ua) return '';
    var b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
      : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Other';
    var o = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS'
      : /Mac OS X|Macintosh/.test(ua) ? 'macOS' : /CrOS/.test(ua) ? 'ChromeOS' : /Linux/.test(ua) ? 'Linux' : '';
    return b + (o ? ' · ' + o : '');
  };

  /* When the resume was made in the browser. Older records only have the time
     they reached the database. */
  C.madeAt = function (g) { return g.generated_at || g.created_at; };

  /* True when a record reached the database well after it was made. */
  C.lateBy = function (g) {
    return !!(g.generated_at && new Date(g.created_at) - new Date(g.generated_at) > 120000);
  };

  C.nameOf = function (n) { return n && String(n).trim() ? String(n) : '(no name)'; };

  C.isActive = function (iso) { return iso && Date.now() - new Date(iso).getTime() < 120000; };

  /* A value for a PostgREST filter list or logic tree. */
  C.quote = function (v) { return '"' + String(v).replace(/["\\]/g, '\\$&') + '"'; };

  /* PostgREST `in.(...)` for a column. */
  C.inList = function (values) {
    return 'in.' + encodeURIComponent('(' + values.map(C.quote).join(',') + ')');
  };

  C.safeFile = function (s, fallback) {
    s = String(s || '').normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
    return s || fallback;
  };

  /* ---------------------------------------------------- notices, jobs --- */

  var toastBox = null;
  C.toast = function (message, kind) {
    if (!toastBox || !toastBox.isConnected) {
      toastBox = C.h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
      document.body.appendChild(toastBox);
    }
    var t = C.h('div', { class: 'toast ' + (kind || ''), text: message });
    toastBox.appendChild(t);
    setTimeout(function () { t.remove(); }, kind === 'bad' ? 8000 : 3500);
  };

  /* Runs `task` in the background. `undo` puts the screen back if it fails;
     `settled` runs when the server confirms. */
  C.background = function (task, okText, failText, undo, settled) {
    task().then(function () {
      if (settled) settled();
      if (okText) C.toast(okText, 'ok');
    }, function (e) {
      if (undo) undo();
      C.toast(failText + ': ' + ((e && e.message) || e), 'bad');
    });
  };

  /* Offers `text` as a file download. */
  C.saveFile = function (text, name) {
    var a = C.h('a', { href: URL.createObjectURL(new Blob([text], { type: 'application/json' })), download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
  };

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

  /* The Supabase url and publishable key come encrypted from
     ../assets/tracker.config.js and are decrypted with its urlKey. */
  C.loadApi = function () {
    var c = window.RT_TRACKER_CONFIG || {};
    if (!c.urlKey || !c.encryptedUrl || !c.encryptedKey) return Promise.reject(new Error('Configuration missing.'));
    return Promise.all([decrypt(c.urlKey, c.encryptedUrl), decrypt(c.urlKey, c.encryptedKey)])
      .then(function (v) { C.state.api = { url: v[0].replace(/\/+$/, ''), key: v[1] }; });
  };

  /* ------------------------------------------------------------ auth --- */

  C.saveSession = function (s) {
    C.state.session = s;
    try {
      if (s) sessionStorage.setItem(C.SESSION_KEY, JSON.stringify(s));
      else sessionStorage.removeItem(C.SESSION_KEY);
    } catch (e) { /* storage off: session lasts until reload */ }
  };

  C.loadSession = function () {
    try { C.state.session = JSON.parse(sessionStorage.getItem(C.SESSION_KEY) || 'null'); } catch (e) { C.state.session = null; }
    return C.state.session;
  };

  function fromToken(r) {
    return {
      access_token: r.access_token,
      refresh_token: r.refresh_token,
      expires_at: r.expires_at || Math.floor(Date.now() / 1000) + (r.expires_in || 3600)
    };
  }

  function authPost(path, body) {
    var api = C.state.api;
    return fetch(api.url + '/auth/v1/' + path, {
      method: 'POST',
      headers: { apikey: api.key, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (j) { return { ok: res.ok, j: j }; });
    });
  }

  C.authCall = function (grant, body) {
    return authPost('token?grant_type=' + grant, body).then(function (r) {
      if (!r.ok) throw new Error(r.j.error_description || r.j.msg || r.j.message || 'Sign-in failed.');
      return fromToken(r.j);
    });
  };

  /* Creates a moderator account. Resolves to a session, or null when Supabase
     still asks for email confirmation first. */
  C.signUp = function (name, email, password) {
    return authPost('signup', { email: email, password: password, data: { name: name } }).then(function (r) {
      var j = r.j;
      if (!r.ok) {
        var code = j.error_code || j.code;
        if (code === 'user_already_exists' || /already registered/i.test(j.msg || '')) throw new Error('An account with this email already exists. Sign in instead.');
        if (code === 'signup_disabled' || /signups not allowed/i.test(j.msg || '')) throw new Error('New accounts are turned off right now. Ask the admin.');
        throw new Error(j.error_description || j.msg || j.message || 'Could not create the account.');
      }
      return j.access_token ? fromToken(j) : null;
    });
  };

  C.logout = function (token) {
    var api = C.state.api;
    fetch(api.url + '/auth/v1/logout', { method: 'POST', headers: { apikey: api.key, Authorization: 'Bearer ' + token } })
      .catch(function () { /* already signed out locally */ });
  };

  var refreshing = null;
  function refresh() {
    var s = C.state.session;
    if (!s || !s.refresh_token) return Promise.reject(new Error('Signed out.'));
    if (!refreshing) {
      refreshing = C.authCall('refresh_token', { refresh_token: s.refresh_token })
        .then(function (n) { C.saveSession(n); refreshing = null; }, function (e) { refreshing = null; throw e; });
    }
    return refreshing;
  }

  C.fresh = function () {
    var s = C.state.session;
    if (!s) return Promise.reject(new Error('Signed out.'));
    if (s.expires_at * 1000 - Date.now() > 60000) return Promise.resolve();
    return refresh();
  };

  /* ------------------------------------------------------------ data --- */

  /* A REST call. With `count`, resolves to { rows, total }: total is every row
     matching the filters, not just this page (null if the server didn't say).
     Errors carry .status and .code (PostgREST's). */
  function req(method, path, body, retried, count) {
    return C.fresh().then(function () {
      var api = C.state.api;
      var headers = { apikey: api.key, Authorization: 'Bearer ' + C.state.session.access_token };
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
          if (res.status === 401) { C.signOut('Your session expired. Sign in again.'); throw new Error('Signed out.'); }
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

  C.req = req;
  C.get = function (path) { return req('GET', path); };
  C.getCounted = function (path) { return req('GET', path, undefined, false, true); };
  C.rpc = function (name, args) { return req('POST', 'rpc/' + name, args || {}); };
  C.del = function (path) { return req('DELETE', path); };

  /* True when the database predates a table, view or function. */
  C.isMissing = function (e) {
    return !!(e && (e.code === 'PGRST205' || e.code === 'PGRST202' || e.code === '42P01' || e.status === 404));
  };

  /* Turns "missing from the database" into what to do about it. */
  C.setupError = function (e) {
    if (C.isMissing(e)) return new Error('This needs the latest database setup: re-run supabase/setup.sql in the Supabase SQL Editor.');
    return e;
  };
})(window.RTConsole = window.RTConsole || {});
