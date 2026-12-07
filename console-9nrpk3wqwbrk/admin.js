/* Resume Tailor - admin console
 *
 * Unlisted page. What actually protects the data is the database: every table
 * is closed to the public key, and only the one admin account (checked inside
 * Supabase by rt_is_admin, never named here) can read it or block profiles.
 * A visitor who finds this page sees a sign-in form and nothing else.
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

  function signOut(message) {
    var token = session && session.access_token;
    saveSession(null);
    if (token) {
      fetch(api.url + '/auth/v1/logout', { method: 'POST', headers: { apikey: api.key, Authorization: 'Bearer ' + token } })
        .catch(function () { /* already signed out locally */ });
    }
    location.hash = '';
    renderLogin(message);
  }

  /* ------------------------------------------------------------ data --- */

  function req(method, path, body, retried) {
    return fresh().then(function () {
      var headers = { apikey: api.key, Authorization: 'Bearer ' + session.access_token };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (method === 'DELETE') headers.Prefer = 'return=minimal';
      return fetch(api.url + '/rest/v1/' + path, { method: method, headers: headers, body: body === undefined ? undefined : JSON.stringify(body) });
    }).then(function (res) {
      if (res.status === 401 && !retried) return refresh().then(function () { return req(method, path, body, true); });
      return res.text().then(function (t) {
        var j = null;
        try { j = t ? JSON.parse(t) : null; } catch (e) { /* empty */ }
        if (!res.ok) {
          if (res.status === 401) { signOut('Your session expired. Sign in again.'); throw new Error('Signed out.'); }
          throw new Error((j && (j.message || j.msg)) || ('Request failed (' + res.status + ').'));
        }
        return j;
      });
    });
  }

  function get(path) { return req('GET', path); }
  function rpc(name, args) { return req('POST', 'rpc/' + name, args || {}); }

  /* ----------------------------------------------------------- shell --- */

  function clearTimers() {
    while (timers.length) clearInterval(timers.pop());
  }

  var TABS = [['#/active', 'Active now'], ['#/profiles', 'Profiles'], ['#/generations', 'Generations']];

  function shell(current, content) {
    return h('div', { class: 'shell' },
      h('header', { class: 'top' },
        h('strong', { class: 'brand', text: 'Console' }),
        h('nav', null, TABS.map(function (t) {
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

  function renderLogin(message) {
    clearTimers();
    var err = h('p', { class: 'error', role: 'alert', hidden: !message, text: message || '' });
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
          .then(function (s) { saveSession(s); return rpc('rt_is_admin'); })
          .then(function (ok) {
            if (ok !== true) { signOut('This account has no access.'); return; }
            pass.value = '';
            if (!location.hash || location.hash === '#') location.hash = '#/active'; else route();
          })
          .catch(function (e2) {
            err.textContent = e2.message === 'Invalid login credentials' ? 'Wrong email or password.' : e2.message;
            err.hidden = false; btn.disabled = false; btn.textContent = 'Sign in';
          });
      }
    },
      h('h1', { text: 'Sign in' }),
      h('label', { for: 'email', text: 'Email' }), email,
      h('label', { for: 'pass', text: 'Password' }), pass,
      err, btn);
    mount(h('div', { class: 'center' }, form));
    email.focus();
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

  var genFilter = { q: '' };
  var GEN_PAGE = 50;

  /* Newest first, loaded GEN_PAGE at a time as the list is scrolled.
     Pages continue from the last row shown (created_at, then id), not from a
     row count, so resumes arriving or deleted meanwhile never shift the list
     into duplicates or gaps. */
  function renderGenerations() {
    view('#/generations', function (slot, guard) {
      var body = h('div', null, loading());
      var search = h('input', { type: 'search', placeholder: 'Search company or role', value: genFilter.q, 'aria-label': 'Search company or role' });
      var t = null;
      var list = null;   // { tbody, seen, count, last, done, busy, seq }
      var listSeq = 0;
      var more = h('div', { class: 'more' });
      var observer = null;

      var row = function (r) {
        return h('tr', null, [link('#/g/' + r.id, fmtTime(madeAt(r))), link('#/p/' + r.profile_id, nameOf(r.profiles && r.profiles.full_name)),
          r.company || '', r.role || '', r.profile_blocked ? badge('While blocked', 'bad') : ''].map(function (cell) { return h('td', null, cell); }));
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
          append(more, [h('span', { class: 'muted', text: list.count + ' shown' }),
            h('button', { type: 'button', class: 'ghost', text: 'Load more', onclick: function () { page(); } })]);
        }
      };

      /* Loads the page after the last row shown. */
      var page = function () {
        var l = list;
        if (!l || l.busy || l.done || l.error) return;
        l.busy = true;
        footer();
        var q = 'generations?select=id,created_at,generated_at,company,role,profile_blocked,profile_id,profiles(full_name)'
          + '&order=created_at.desc,id.desc&limit=' + GEN_PAGE;
        if (genFilter.q) {
          var v = quote('*' + genFilter.q + '*');
          q += '&or=' + encodeURIComponent('(company.ilike.' + v + ',role.ilike.' + v + ')');
        }
        if (l.last) {
          var at = quote(l.last.created_at);
          q += '&and=' + encodeURIComponent('(or(created_at.lt.' + at + ',and(created_at.eq.' + at + ',id.lt.' + l.last.id + ')))');
        }
        get(q).then(guard(function (rows) {
          if (l.seq !== listSeq) return;   // the search changed meanwhile
          l.busy = false;
          rows = rows || [];
          if (rows.length) l.last = rows[rows.length - 1];
          if (rows.length < GEN_PAGE) l.done = true;
          var shown = visible(rows, 'profile_id', 'id').filter(function (r) {
            if (l.seen[r.id]) return false;
            l.seen[r.id] = true;
            return true;
          });
          if (!l.tbody) {
            if (!shown.length && l.done) {
              fill(body, h('p', { class: 'empty', text: genFilter.q ? 'No resumes match.' : 'No resumes generated yet.' }));
            } else {
              l.tbody = h('tbody');
              fill(body, h('div', { class: 'scroll' }, h('table', null,
                h('thead', null, h('tr', null, ['Time', 'Name', 'Company', 'Role', ''].map(function (c) { return h('th', { text: c }); }))),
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
        list = { tbody: null, seen: {}, count: 0, last: null, done: false, busy: false, error: null, seq: ++listSeq };
        fill(body, loading());
        more.textContent = '';
        page();
      };

      search.addEventListener('input', function () {
        clearTimeout(t);
        t = setTimeout(function () { genFilter.q = search.value.trim(); reset(); }, 300);
      });
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'Generations' })),
        h('div', { class: 'tools' }, search),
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

  /* ----------------------------------------------------------- route --- */

  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function route() {
    if (!session) { renderLogin(); return; }
    var hash = location.hash || '';
    var m;
    if ((m = hash.match(/^#\/p\/(.+)$/)) && UUID.test(m[1])) renderProfile(m[1]);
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
    // A stored session is re-checked, so a revoked admin is turned away.
    fresh().then(function () { return rpc('rt_is_admin'); }).then(function (ok) {
      if (ok !== true) signOut('This account has no access.'); else route();
    }, function () { signOut(); });
  }, function (e) {
    mount(h('div', { class: 'center' }, errorBox(e)));
  });
})();
