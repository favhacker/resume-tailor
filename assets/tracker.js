/* Resume Tailor - activity tracker (Supabase)
 *
 * Embedded into the top of the app bundle by embed-access.mjs, after
 * tracker.config.js and before the access guard. Edit, then run
 * `node embed-access.mjs && node stamp-cache-version.mjs`.
 *
 * What it does:
 *   - Gives every profile a permanent id (`rtProfileId`, stored inside the
 *     profile, so it survives renames and export/import).
 *   - While a tab is open, reports the profile id and full name about once a
 *     minute (rt_heartbeat). The server records the IP address and browser,
 *     keeps the full-name history, and answers whether the profile is blocked.
 *   - A few seconds after the Profile page changes, stores the latest copy of
 *     every field on it (rt_save_profile). Only the newest copy is kept, in
 *     localStorage, until the server has it - so it survives a closed tab too.
 *   - After each generated resume, records the target company, the role and
 *     the AI's JSON response (rt_log_generation).
 *   - Keeps an "online lease": Preview is only open while the server has
 *     answered for the profile recently, so a browser kept offline cannot go
 *     on using it after being blocked (requireOnline in tracker.config.js).
 *
 * EVERYTHING HERE RUNS IN THE BACKGROUND. Nothing the app does waits on the
 * database, and a slow or failing database never shows up in the UI:
 *   - RTEmit() only hands the event over and returns at once; the work runs
 *     later, when the browser is idle.
 *   - The first heartbeat waits until the app has rendered.
 *   - A generated resume is written to an outbox in localStorage FIRST and
 *     sent from there, so it survives a closed tab, a reload or being offline,
 *     and goes out on the next heartbeat or the next visit. Each record carries
 *     its own key, so a resend after a lost response is not stored twice.
 *   - Offline, nothing is attempted. Once the browser is back online, every
 *     stored resume goes up together in a single request (rt_log_generations).
 *   - Small requests use keepalive, so they still complete when the tab closes.
 *   - Tabs share the outbox and take turns sending it (Web Locks), so two open
 *     tabs do not send the same record at the same time.
 *
 * Exposes:
 *   window.RTEmit(type, ctx)        - called by the bundle; 'profile.updated',
 *                                     'profile.imported', 'resume.generated'
 *   window.RTTracker.isBlocked(id)  - last answer from the server for that
 *                                     profile id (cached across reloads)
 *   window.RTLogoTap(event)         - called by the logo on every click; five
 *                                     quick clicks on its icon open the admin
 *                                     console (see "console shortcut" below)
 *
 * The visitor's browser can only call those two database functions. It cannot
 * read anything back except "blocked or not" for its own profile.
 */
(function () {
  'use strict';

  var PROFILE_KEY = 'resume-tailor:profile';
  var DEVICE_KEY = 'resume-tailor:device-id';
  var SESSION_KEY = 'resume-tailor:session-id';
  var BLOCKED_KEY = 'resume-tailor:profile-state';
  var VERIFIED_KEY = 'resume-tailor:profile-verified';   // profile id -> when the server last answered for it
  var OUTBOX_KEY = 'resume-tailor:pending-generations';
  var PENDING_PROFILE_KEY = 'resume-tailor:pending-profile';   // latest copy waiting to be stored
  var SYNCED_KEY = 'resume-tailor:profile-synced';             // { id, hash } of the copy last stored
  var PROFILE_DEBOUNCE = 4000;
  var MAX_PROFILE = 250000;  // the server refuses anything over 300,000 chars
  var LOCK_NAME = 'resume-tailor:outbox';
  var LOG_PREFIX = '[resume-tailor]';
  var MAX_OUTBOX = 50;        // what one batch request may carry
  var BATCH_MAX_ITEMS = 50;   // the server refuses more in one request
  var BATCH_MAX_CHARS = 1500000;   // split a bigger backlog into several requests
  var MAX_ATTEMPTS = 6;      // server-side failures; being offline does not count
  var MAX_RAW = 900000;      // the server refuses anything over 1,000,000 chars
  var KEEPALIVE_MAX = 60000; // browsers cap keepalive bodies at 64 KB
  var RPC_TIMEOUT = 30000;   // a request still unanswered after this is treated as offline
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /* Left behind by the Discord webhook this replaced: its retry queue held
     unsent resume JSON, so it is deleted rather than left in the browser. */
  var LEGACY_LOCAL = ['resume-tailor:webhook-state', 'resume-tailor:webhook-queue'];
  var LEGACY_SESSION = ['resume-tailor:client'];

  function cfg() {
    var c = window.RT_TRACKER_CONFIG;
    return c && typeof c === 'object' && c.enabled !== false ? c : null;
  }

  function log() {
    var c = cfg();
    if (!c || !c.log) return;
    try { console.log.apply(console, [LOG_PREFIX].concat([].slice.call(arguments))); } catch (e) { /* no console */ }
  }

  function warn(e) {
    try { console.warn(LOG_PREFIX, 'tracker error', e); } catch (e2) { /* no console */ }
  }

  function str(v) { return typeof v === 'string' ? v.trim() : ''; }
  function validId(v) { return typeof v === 'string' && UUID.test(v); }

  function uuid() {
    try { if (crypto.randomUUID) return crypto.randomUUID(); } catch (e) { /* fall through */ }
    var b = new Uint8Array(16), i, h = '';
    crypto.getRandomValues(b);
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    for (i = 0; i < 16; i++) h += (b[i] < 16 ? '0' : '') + b[i].toString(16);
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }

  /* Runs fn outside the current task - when the browser is idle, and at the
     latest after `max` ms - so nothing here ever runs inside an app click or
     render. Errors stay in here. */
  function later(fn, max) {
    var run = function () { try { fn(); } catch (e) { warn(e); } };
    try {
      if (typeof window.requestIdleCallback === 'function') { window.requestIdleCallback(run, { timeout: max || 2000 }); return; }
    } catch (e) { /* fall through */ }
    setTimeout(run, 0);
  }

  function readJSON(store, key, fallback) {
    try {
      var raw = store.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  function writeJSON(store, key, value) {
    try { store.setItem(key, JSON.stringify(value)); return true; } catch (e) { return false; }
  }

  /* -------------------------------------------------------- identity --- */

  var memory = {};   // used when storage is unavailable

  function stored(store, key) {
    var v;
    try { v = store.getItem(key); } catch (e) { v = memory[key]; }
    if (validId(v)) return v;
    v = uuid();
    try { store.setItem(key, v); } catch (e) { memory[key] = v; }
    return v;
  }

  function deviceId() { return stored(localStorage, DEVICE_KEY); }

  var sessionStore = (function () { try { return window.sessionStorage; } catch (e) { return null; } })();
  function sessionId() { return stored(sessionStore || localStorage, SESSION_KEY); }

  /* A tab that switches to a different profile (import, reset) starts a new
     session, so the old session stays attached to the profile it belonged to. */
  function newSession() {
    var v = uuid();
    try { (sessionStore || localStorage).setItem(SESSION_KEY, v); } catch (e) { memory[SESSION_KEY] = v; }
    return v;
  }

  function current(profile) {
    var p = profile && typeof profile === 'object' ? profile : null;
    return {
      id: p && validId(p.rtProfileId) ? p.rtProfileId : '',
      name: p ? str(p.fullName).slice(0, 200) : ''
    };
  }

  /* --------------------------------------------------- blocked state --- */

  var blocked = readJSON(localStorage, BLOCKED_KEY, {});
  if (!blocked || typeof blocked !== 'object') blocked = {};

  function isBlocked(id) { return !!(id && blocked[id] === true); }

  /* ---------------------------------------------------- online lease --- */
  /* A browser that cannot reach the server cannot hear that its profile has
     been blocked - a single-page app keeps working offline. So with
     requireOnline on, Preview is only available while the server has answered
     for this profile within the last offlineGraceMinutes; after that it locks
     (reason 'offline') until the browser reaches the server again. Any server
     reply counts: heartbeat, profile save, resume record. */

  var verified = readJSON(localStorage, VERIFIED_KEY, {});
  if (!verified || typeof verified !== 'object') verified = {};

  function requireOnline() {
    var c = cfg();
    return !!(c && c.requireOnline !== false && str(c.encryptedUrl));
  }

  function graceMs() {
    var m = Number((cfg() || {}).offlineGraceMinutes);
    return (isFinite(m) && m >= 0 ? m : 3) * 60000;
  }

  /* True when this profile may not use Preview until the server answers.
     A clock set back (a time in the future) does not count as fresh. */
  function leaseExpired(id) {
    if (!requireOnline()) return false;
    if (!id) return true;
    var at = Number(verified[id]) || 0, age = Date.now() - at;
    return !(at && age >= -60000 && age <= graceMs());
  }

  /* ---------------------------------------------------- offline screen --- */
  /* RTTracker.offline() decides when offline-screen.js covers the WHOLE app
     (every tab, keyboard included), not just Preview. It is offline when:
       - the browser says it is offline, or
       - the last request to the server got no answer at all, or
       - no answer has arrived for offlineGraceMinutes (a safety net for
         requests that silently stop, e.g. a laptop waking from sleep).
     It clears the moment the server answers again. Visitors without a profile
     send no heartbeats, so they get a ping that records nothing (see check()).
     Changes are announced with a DOM event. */

  var reachable = true;          // did the last request get any answer from the server?
  var pageStart = Date.now();
  var lastAnswer = 0;            // when the server last answered anything

  function announceConnection() {
    try { document.documentElement.dispatchEvent(new CustomEvent('resume-tailor:connection', { bubbles: true })); } catch (e) { /* old browser: the screen also polls */ }
  }

  function setReachable(flag) {
    if (flag) lastAnswer = Date.now();
    if (reachable === flag) return;
    reachable = flag;
    announceConnection();
  }

  function offline() {
    if (!requireOnline()) return false;
    try { if (typeof navigator !== 'undefined' && navigator.onLine === false) return true; } catch (e) { /* ignore */ }
    if (!reachable) return true;
    var since = Date.now() - Math.max(lastAnswer, pageStart);
    return since < -60000 || since > graceMs();   // clock set back counts as stale
  }

  /* Is the server there? For a visitor with no profile yet, who sends no
     heartbeats: asks Supabase's auth health endpoint, which stores nothing. */
  function ping() {
    if (!cfg()) return Promise.resolve(false);
    lastBeat = Date.now();
    return getEndpoint().then(function (ep) {
      var ctl = null, timer = null;
      try { ctl = new AbortController(); } catch (e) { /* old browser */ }
      var request = fetch(ep.url + '/auth/v1/health', { headers: { apikey: ep.key }, cache: 'no-store', signal: ctl ? ctl.signal : undefined });
      var timeout = new Promise(function (resolve, reject) {
        timer = setTimeout(function () { try { if (ctl) ctl.abort(); } catch (e) { /* ignore */ } reject(new Error('timed out')); }, RPC_TIMEOUT);
      });
      return Promise.race([request, timeout]).then(function () {
        clearTimeout(timer); setReachable(true); return true;
      }, function () {
        clearTimeout(timer); setReachable(false); return false;
      });
    }, function () { return false; });
  }

  /* One connection check: the heartbeat when there is a profile (it also
     carries the block answer), otherwise the ping. */
  function check() {
    return profile.id ? heartbeat() : ping();
  }

  function refreshAccess() {
    try { if (window.RTAccess) window.RTAccess.refresh(); } catch (e) { /* guard not loaded */ }
  }

  function markVerified(id) {
    if (!id) return;
    var was = leaseExpired(id);
    verified[id] = Date.now();
    var keys = Object.keys(verified);
    if (keys.length > 20) {   // keep it small: the newest 20 profiles
      keys.sort(function (a, b) { return verified[a] - verified[b]; });
      for (var i = 0; i < keys.length - 20; i++) delete verified[keys[i]];
    }
    writeJSON(localStorage, VERIFIED_KEY, verified);
    if (was) { refreshAccess(); announceConnection(); }
  }

  function setBlocked(id, flag) {
    if (!id || isBlocked(id) === !!flag) return;
    if (flag) blocked[id] = true; else delete blocked[id];
    writeJSON(localStorage, BLOCKED_KEY, blocked);
    log('profile is ' + (flag ? 'blocked' : 'no longer blocked') + ' by the server');
    try { if (window.RTAccess) window.RTAccess.refresh(); } catch (e) { /* guard not loaded */ }
  }

  /* --------------------------------------------------------- network --- */

  var endpoint = null;

  function b64bytes(s) {
    var bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/'));
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  // value is base64url(iv[12] || ciphertext+tag), as printed by encrypt-value.mjs
  function decrypt(keyB64, value) {
    var raw = b64bytes(value);
    return crypto.subtle.importKey('raw', b64bytes(keyB64), { name: 'AES-GCM' }, false, ['decrypt'])
      .then(function (k) { return crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, k, raw.slice(12)); })
      .then(function (buf) { return new TextDecoder().decode(buf); });
  }

  function getEndpoint() {
    if (endpoint) return endpoint;
    var c = cfg();
    if (!c || !str(c.encryptedUrl) || !str(c.encryptedKey) || !str(c.urlKey)) {
      return Promise.reject(new Error('tracker is not configured'));
    }
    endpoint = Promise.all([decrypt(c.urlKey, c.encryptedUrl), decrypt(c.urlKey, c.encryptedKey)])
      .then(function (v) { return { url: v[0].replace(/\/+$/, ''), key: v[1] }; });
    endpoint.catch(function () { endpoint = null; });
    return endpoint;
  }

  /* Rejects with err.offline for network trouble (including no answer within
     RPC_TIMEOUT), err.retry for server-side trouble worth trying again, and
     neither for a request the server refused (bad input, rate limit).

     The timeout matters: a request that never answers (flaky network, a
     laptop waking from sleep) would otherwise hold the heartbeat forever, and
     the tab would stop hearing that its profile had been blocked. */
  function rpc(name, body) {
    return getEndpoint().then(function (ep) {
      var payload = JSON.stringify(body);
      var ctl = null, timer = null;
      try { ctl = new AbortController(); } catch (e) { /* very old browser: no abort, timeout still applies */ }

      var request = fetch(ep.url + '/rest/v1/rpc/' + name, {
        method: 'POST',
        headers: { apikey: ep.key, Authorization: 'Bearer ' + ep.key, 'Content-Type': 'application/json' },
        body: payload,
        keepalive: payload.length < KEEPALIVE_MAX,
        signal: ctl ? ctl.signal : undefined
      }).then(function (res) {
        return res.text().then(function (text) { return { res: res, text: text }; });
      });
      var timeout = new Promise(function (resolve, reject) {
        timer = setTimeout(function () {
          try { if (ctl) ctl.abort(); } catch (e) { /* ignore */ }
          reject(new Error('timed out after ' + (RPC_TIMEOUT / 1000) + 's'));
        }, RPC_TIMEOUT);
      });

      return Promise.race([request, timeout]).then(function (r) {
        clearTimeout(timer);
        setReachable(true);   // any answer, even a refusal, means the server is there
        var res = r.res, data = null;
        try { data = r.text ? JSON.parse(r.text) : null; } catch (e) { /* not JSON */ }
        if (res.ok) return data;
        var err = new Error((data && data.message) || ('HTTP ' + res.status));
        err.code = data && data.code;
        /* 404 = function not found: the site is newer than the database.
           Keep the record (without using up attempts) until it is updated. */
        err.missing = res.status === 404;
        err.retry = res.status >= 500 || res.status === 429 || err.missing;
        throw err;
      }, function (e) {
        clearTimeout(timer);
        setReachable(false);
        var err = new Error('network error: ' + (e && e.message));
        err.retry = err.offline = true;
        throw err;
      });
    });
  }

  /* ------------------------------------------------------- heartbeat --- */

  var profile = current(readJSON(localStorage, PROFILE_KEY, null));
  var confirmed = { id: '', name: '' };   // what the server last accepted
  var lastBeat = 0;
  var inFlight = null;
  var nameTimer = null;

  function heartbeat() {
    if (!cfg() || !profile.id) return Promise.resolve(false);
    if (inFlight) return inFlight;
    var sent = { id: profile.id, name: profile.name };
    lastBeat = Date.now();
    inFlight = rpc('rt_heartbeat', {
      p_profile_id: sent.id,
      p_session_id: sessionId(),
      p_device_id: deviceId(),
      p_full_name: sent.name
    }).then(function (r) {
      confirmed = sent;
      setBlocked(sent.id, !!(r && r.blocked));
      markVerified(sent.id);
      log('heartbeat ok');
      return true;
    }, function (e) {
      log('heartbeat failed: ' + e.message);
      return false;
    }).then(function (ok) {
      inFlight = null;
      if (ok && !flushing) later(flushOutbox);
      if (ok && !sendingProfile) later(sendProfile);
      /* The name or profile changed while the request was out. */
      if (ok && (profile.id !== confirmed.id || profile.name !== confirmed.name)) scheduleBeat(500);
      return ok;
    });
    return inFlight;
  }

  function scheduleBeat(ms) {
    clearTimeout(nameTimer);
    nameTimer = setTimeout(function () { later(heartbeat); }, ms);
  }

  function onProfile(p) {
    queueProfile(p);
    var next = current(p);
    if (next.id === profile.id && next.name === profile.name) return;
    if (next.id && profile.id && next.id !== profile.id) newSession();
    profile = next;
    if (profile.id && (profile.id !== confirmed.id || profile.name !== confirmed.name)) scheduleBeat(2500);
  }

  /* --------------------------------------------------- profile copy --- */
  /* Every field on the Profile page, as the app saved it. Only the newest copy
     matters, so this is one slot in localStorage rather than a queue: each
     change overwrites it, and it is cleared once the server has that exact
     copy. A hash of the last stored copy stops an unchanged profile from being
     sent again on every visit. */

  function hashText(s) {   // FNV-1a, 32-bit: enough to notice a change
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return ('0000000' + h.toString(16)).slice(-8) + ':' + s.length;
  }

  function profileData(p) {
    var out = {}, k;
    for (k in p) {
      if (!Object.prototype.hasOwnProperty.call(p, k)) continue;
      if (k === 'rtProfileId' || k === 'webhookId') continue;   // the row id already / leftover from the webhook
      out[k] = p[k];
    }
    return out;
  }

  function queueProfile(p) {
    if (!cfg() || !p || typeof p !== 'object' || Array.isArray(p)) return;
    var id = current(p).id;
    if (!id) return;
    var data = profileData(p), text = JSON.stringify(data);
    if (text.length > MAX_PROFILE) { log('profile too large to store (' + text.length + ' chars)'); return; }
    var hash = hashText(text);
    var synced = readJSON(localStorage, SYNCED_KEY, null);
    var pending = readJSON(localStorage, PENDING_PROFILE_KEY, null);
    if (synced && synced.id === id && synced.hash === hash) {
      // Back to what the server already has: nothing to send for this profile.
      if (pending && pending.id === id) { try { localStorage.removeItem(PENDING_PROFILE_KEY); } catch (e) { /* ignore */ } }
      return;
    }
    if (pending && pending.id === id && pending.hash === hash) return;   // already waiting
    writeJSON(localStorage, PENDING_PROFILE_KEY, { id: id, hash: hash, data: data });
    clearTimeout(profileTimer);
    profileTimer = setTimeout(function () { later(sendProfile); }, PROFILE_DEBOUNCE);
  }

  var profileTimer = null;
  var sendingProfile = false;

  function sendProfile() {
    if (!cfg() || sendingProfile) return;
    var pend = readJSON(localStorage, PENDING_PROFILE_KEY, null);
    if (!pend || !validId(pend.id) || !pend.data) return;
    sendingProfile = true;
    var stillPending = function () {
      var now = readJSON(localStorage, PENDING_PROFILE_KEY, null);
      return !!(now && now.id === pend.id && now.hash === pend.hash);
    };
    ensureProfile(pend.id).then(function () {
      return rpc('rt_save_profile', { p_profile_id: pend.id, p_data: pend.data });
    }).then(function (r) {
      writeJSON(localStorage, SYNCED_KEY, { id: pend.id, hash: pend.hash });
      if (stillPending()) { try { localStorage.removeItem(PENDING_PROFILE_KEY); } catch (e) { /* ignore */ } }
      if (r) { setBlocked(pend.id, !!r.blocked); markVerified(pend.id); }
      log('profile stored');
    }, function (e) {
      if (e.retry || /unknown profile/.test(e.message)) { log('profile waits: ' + e.message); return; }   // next heartbeat retries
      if (stillPending()) { try { localStorage.removeItem(PENDING_PROFILE_KEY); } catch (e2) { /* ignore */ } }
      log('profile refused: ' + e.message);
    }).then(function () {
      sendingProfile = false;
      var next = readJSON(localStorage, PENDING_PROFILE_KEY, null);
      if (next && next.hash !== pend.hash) later(sendProfile);   // changed again while sending
    });
  }

  /* --------------------------------------------------------- outbox --- */

  var memoryOutbox = [];   // records that did not fit in localStorage
  var flushing = false;
  var flushAgain = false;

  function readOutbox() {
    var q = readJSON(localStorage, OUTBOX_KEY, []);
    if (!Array.isArray(q)) return [];
    var changed = false;
    q = q.filter(function (it) { return it && it.body; });
    q.forEach(function (it) { if (!validId(it.key)) { it.key = uuid(); changed = true; } });
    if (changed) writeJSON(localStorage, OUTBOX_KEY, q);
    return q;
  }

  function addToOutbox(item) {
    var q = readOutbox();
    q.push(item);
    while (q.length > MAX_OUTBOX) q.shift();
    if (!writeJSON(localStorage, OUTBOX_KEY, q)) memoryOutbox.push(item);   // too big to store: send from memory
  }

  /* Replace (or with null, remove) one stored record, re-reading first so a
     record another tab added meanwhile is kept. */
  function replaceStored(key, item) {
    var q = readOutbox(), out = [];
    for (var i = 0; i < q.length; i++) {
      if (q[i].key !== key) out.push(q[i]);
      else if (item) out.push(item);
    }
    writeJSON(localStorage, OUTBOX_KEY, out);
  }

  /* The server only accepts a record for a profile it has seen this session. */
  function ensureProfile(id) {
    if (confirmed.id === id || id !== profile.id) return Promise.resolve();
    return heartbeat();
  }

  /* A database set up by an older setup.sql has an older rt_log_generation:
     without p_generated_at, or without p_client_key as well. Rather than wait
     for it to be updated, drop the newest argument and try again; the
     server's 30-second duplicate check still applies. */
  var OPTIONAL_ARGS = ['p_generated_at', 'p_client_key'];   // newest first

  function without(body, name) {
    var b = {}, k;
    for (k in body) if (k !== name) b[k] = body[k];
    return b;
  }

  function logRpc(body) {
    return rpc('rt_log_generation', body).catch(function (e) {
      if (!e.missing) throw e;
      for (var i = 0; i < OPTIONAL_ARGS.length; i++) {
        if (OPTIONAL_ARGS[i] in body) {
          log('database lacks ' + OPTIONAL_ARGS[i] + '; sending without it');
          return logRpc(without(body, OPTIONAL_ARGS[i]));
        }
      }
      throw e;
    });
  }

  // 'sent' | 'drop' | 'retry' | 'offline'
  function deliver(item) {
    return ensureProfile(item.body.p_profile_id).then(function () {
      return logRpc(item.body);
    }).then(function (r) {
      if (r) { setBlocked(item.body.p_profile_id, !!r.blocked); markVerified(item.body.p_profile_id); }
      log('generation ' + (r && r.saved ? 'saved' : 'already saved'));
      return 'sent';
    }, function (e) {
      if (e.offline || e.missing) return 'offline';   // wait, without using up attempts
      if (e.retry || /unknown profile/.test(e.message)) return 'retry';
      log('generation refused: ' + e.message);
      return 'drop';
    });
  }

  /* ---- batches ----
     Everything waiting goes up in ONE request (rt_log_generations): a browser
     that was offline for a while sends all its stored resumes together once it
     is back, rather than one request each. Only a very large backlog is split,
     to keep each request a sensible size. A database whose setup.sql predates
     rt_log_generations gets one request per record, as before. */

  var batchMissing = false;   // this database has no rt_log_generations

  function batchRecord(item) {
    var b = item.body;
    return {
      profile_id: b.p_profile_id,
      session_id: b.p_session_id,
      company: b.p_company,
      role: b.p_role,
      resume: b.p_resume,
      client_key: validId(b.p_client_key) ? b.p_client_key : item.key,
      generated_at: b.p_generated_at || item.at || null
    };
  }

  /* Splits [item, inStore] pairs into request-sized groups. */
  function chunks(list) {
    var out = [], cur = [], size = 0;
    list.forEach(function (pair) {
      var n = JSON.stringify(pair[0].body).length;
      if (cur.length && (cur.length >= BATCH_MAX_ITEMS || size + n > BATCH_MAX_CHARS)) { out.push(cur); cur = []; size = 0; }
      cur.push(pair);
      size += n;
    });
    if (cur.length) out.push(cur);
    return out;
  }

  /* One request for a group. Resolves to one outcome per pair, in order:
     'sent' | 'drop' | 'retry' | 'wait' | 'offline', or null for "send these one by one". */
  function deliverBatch(group) {
    return rpc('rt_log_generations', { p_items: group.map(function (pair) { return batchRecord(pair[0]); }) })
      .then(function (r) {
        var byKey = {};
        ((r && r.results) || []).forEach(function (x) { if (x && x.key) byKey[x.key] = x; });
        var saved = 0;
        var outcomes = group.map(function (pair) {
          var x = byKey[batchRecord(pair[0]).client_key];
          if (!x) return 'retry';
          if (x.status === 'saved' || x.status === 'duplicate') {
            if (x.status === 'saved') saved++;
            setBlocked(pair[0].body.p_profile_id, !!x.blocked);
            markVerified(pair[0].body.p_profile_id);
            return 'sent';
          }
          if (x.status === 'retry') return 'retry';
          if (x.status === 'later') return 'wait';   // rate limited: keep, without using up attempts
          log('generation refused: ' + (x.error || x.status));
          return 'drop';
        });
        log(group.length + ' generation(s) sent in one request, ' + saved + ' newly saved');
        return outcomes;
      }, function (e) {
        if (e.missing) { batchMissing = true; log('database lacks rt_log_generations; sending one by one'); return null; }
        if (e.offline) return group.map(function () { return 'offline'; });
        if (e.retry) return group.map(function () { return 'retry'; });
        log('batch refused (' + e.message + '); sending one by one');
        return null;
      });
  }

  /* One request per record: the fallback. Stops at the first 'offline'. */
  function deliverEach(group) {
    var outcomes = [], offline = false;
    return group.reduce(function (chain, pair) {
      return chain.then(function () {
        if (offline) { outcomes.push('offline'); return; }
        return deliver(pair[0]).then(function (res) {
          if (res === 'offline') offline = true;
          outcomes.push(res);
        });
      });
    }, Promise.resolve()).then(function () { return outcomes; });
  }

  function deliverGroup(group) {
    if (batchMissing) return deliverEach(group);
    return deliverBatch(group).then(function (outcomes) { return outcomes || deliverEach(group); });
  }

  function browserOffline() {
    try { return typeof navigator !== 'undefined' && navigator.onLine === false; } catch (e) { return false; }
  }

  function drain() {
    var list = readOutbox().map(function (it) { return [it, true]; })
      .concat(memoryOutbox.splice(0).map(function (it) { return [it, false]; }));
    var keepMemory = [], offline = false;

    /* What happened to one record: keep it, count an attempt, or let it go. */
    function settle(pair, res) {
      var item = pair[0], inStore = pair[1];
      if (res === 'offline' || res === 'wait') { if (!inStore) keepMemory.push(item); return; }
      if (res === 'retry') {
        item.attempts = (item.attempts || 0) + 1;
        if (item.attempts < MAX_ATTEMPTS) {
          if (inStore) replaceStored(item.key, item); else keepMemory.push(item);
          return;
        }
        log('generation dropped after ' + item.attempts + ' attempts');
      }
      if (inStore) replaceStored(item.key, null);
    }

    var finish = function () { memoryOutbox = keepMemory.concat(memoryOutbox); };
    // Offline: everything stays where it is until the 'online' event.
    if (!list.length || browserOffline()) { list.forEach(function (pair) { settle(pair, 'offline'); }); finish(); return Promise.resolve(); }

    // The server only takes records for a profile it has seen this session.
    var needsBeat = list.some(function (pair) { return pair[0].body.p_profile_id === profile.id; });
    return (needsBeat ? ensureProfile(profile.id) : Promise.resolve()).then(function () {
      return chunks(list).reduce(function (chain, group) {
        return chain.then(function () {
          if (offline) { group.forEach(function (pair) { settle(pair, 'offline'); }); return; }
          return deliverGroup(group).then(function (outcomes) {
            group.forEach(function (pair, i) {
              if (outcomes[i] === 'offline') offline = true;
              settle(pair, outcomes[i]);
            });
          });
        });
      }, Promise.resolve());
    }).then(finish, function (e) {
      // Nothing was settled past the failure: keep what was in memory.
      warn(e);
      list.forEach(function (pair) { if (!pair[1] && keepMemory.indexOf(pair[0]) === -1) keepMemory.push(pair[0]); });
      finish();
    });
  }

  /* Sends whatever is waiting. One tab at a time holds the outbox; a record
     added while sending triggers one more pass. Records that keep failing wait
     for the next heartbeat, which is the retry interval. */
  function flushOutbox() {
    if (!cfg()) return;
    if (flushing) { flushAgain = true; return; }
    flushing = true;
    var finished = false;
    var done = function () {
      if (finished) return;
      finished = true;
      flushing = false;
      if (flushAgain) { flushAgain = false; later(flushOutbox); }
    };
    var run = function () { return drain().then(done, function (e) { warn(e); done(); }); };
    try {
      if (navigator.locks && typeof navigator.locks.request === 'function') {
        navigator.locks.request(LOCK_NAME, run).catch(function (e) { warn(e); done(); });
        return;
      }
    } catch (e) { /* no Web Locks */ }
    run();
  }

  /* ------------------------------------------------------ generations --- */

  /* The JSON as pasted from the AI: possibly fenced or wrapped in prose. */
  function parseResponse(v) {
    if (v && typeof v === 'object') return v;
    var text = typeof v === 'string' ? v : '';
    if (!text.trim()) return null;
    var tries = [text], fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i), a = text.indexOf('{'), b = text.lastIndexOf('}');
    if (fence) tries.push(fence[1]);
    if (a !== -1 && b > a) tries.push(text.slice(a, b + 1));
    for (var i = 0; i < tries.length; i++) {
      try {
        var o = JSON.parse(tries[i]);
        if (o && typeof o === 'object') return o;
      } catch (e) { /* next */ }
    }
    return { unparsed: text.slice(0, MAX_RAW) };
  }

  function logGeneration(ctx) {
    if (!cfg()) return;
    // The profile as saved right now - the generating tab may not have emitted yet.
    var p = current(readJSON(localStorage, PROFILE_KEY, null));
    if (!p.id) p = profile;
    if (!p.id) { log('generation not recorded: profile has no id yet'); return; }

    var resume = ctx && ctx.resume && typeof ctx.resume === 'object' ? ctx.resume : {};
    var json = parseResponse(ctx && ctx.json);
    if (!json) json = { resume: resume };
    var text = JSON.stringify(json);
    if (text.length > MAX_RAW) json = { truncated: true, unparsed: text.slice(0, MAX_RAW) };

    var key = uuid(), at = new Date().toISOString();
    addToOutbox({
      key: key,
      at: at,
      attempts: 0,
      body: {
        p_profile_id: p.id,
        p_session_id: sessionId(),
        p_company: str(ctx && ctx.company).slice(0, 300),
        p_role: str(resume.jobTitle).slice(0, 300),
        p_resume: json,
        p_client_key: key,
        p_generated_at: at   // when it was made, which may be well before it is delivered
      }
    });
    flushOutbox();
  }

  /* ------------------------------------------------------------ boot --- */

  /* Runs synchronously, before the app's first render, and only touches
     localStorage: a saved profile gets its id here so the very first render
     already carries it. A brand-new visitor has no saved profile yet; the app
     assigns the id when it first saves one. */
  try {
    var saved = readJSON(localStorage, PROFILE_KEY, null);
    if (saved && typeof saved === 'object' && !Array.isArray(saved) && !validId(saved.rtProfileId)) {
      saved.rtProfileId = uuid();
      localStorage.setItem(PROFILE_KEY, JSON.stringify(saved));
      profile = current(saved);
    }
  } catch (e) { /* storage unavailable */ }

  /* Everything else waits until the app has rendered and the browser is idle. */
  function start() {
    var i;
    for (i = 0; i < LEGACY_LOCAL.length; i++) { try { localStorage.removeItem(LEGACY_LOCAL[i]); } catch (e) { /* ignore */ } }
    for (i = 0; i < LEGACY_SESSION.length; i++) { try { sessionStore && sessionStore.removeItem(LEGACY_SESSION[i]); } catch (e) { /* ignore */ } }

    if (!cfg()) return;
    // A profile saved before this existed (or changed while offline) goes up now.
    queueProfile(readJSON(localStorage, PROFILE_KEY, null));
    check();   // the heartbeat also flushes anything left in the outbox from last time
    var every = Math.max(20, Number(cfg().heartbeatSeconds) || 60) * 1000;
    setInterval(function () { if (Date.now() - lastBeat >= every - 1000) later(check); }, every);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && Date.now() - lastBeat > 30000) later(check);
    });
    window.addEventListener('online', function () { later(check); });
    window.addEventListener('offline', announceConnection);
    // Time passing alone can expire the lease, so re-check the tabs regularly.
    if (requireOnline()) setInterval(refreshAccess, 15000);
  }

  /* Normally wait for the app to settle. When Preview is locked waiting for
     the server, ask straight away so it unlocks as soon as possible. */
  if (profile.id && leaseExpired(profile.id)) setTimeout(start, 0);
  else later(start, 3000);

  /* ------------------------------------------------ console shortcut --- */
  /* Five quick clicks on the logo icon open the admin console. The bundle's
     logo calls RTLogoTap(event) on every click; only clicks on the icon (the
     square drawn before the name) count, each within TAP_GAP ms of the last.
     The folder name is stored encrypted (encryptedConsolePath). This is only
     a way in: the console still requires the admin sign-in. Works even with
     tracking switched off. */
  var TAPS = 5, TAP_GAP = 700, ICON_WIDTH = 44;
  var taps = 0, lastTap = 0, opening = false;

  function logoTap(e) {
    var el = e && e.currentTarget;
    if (el && typeof el.getBoundingClientRect === 'function' && typeof e.clientX === 'number') {
      if (e.clientX - el.getBoundingClientRect().left > ICON_WIDTH) { taps = 0; return; }   // the name, not the icon
    }
    var now = Date.now();
    taps = now - lastTap <= TAP_GAP ? taps + 1 : 1;
    lastTap = now;
    if (taps < TAPS) return;
    taps = 0;
    openConsole();
  }

  function openConsole() {
    var c = window.RT_TRACKER_CONFIG || {};
    if (opening || !str(c.urlKey) || !str(c.encryptedConsolePath)) return;
    opening = true;
    decrypt(c.urlKey, c.encryptedConsolePath).then(function (path) {
      window.location.assign(new URL(path, document.baseURI).href);
    }, function (e) { opening = false; warn(e); });
  }

  /* Hands the event over and returns immediately; see the top of the file. */
  function emit(type, ctx) {
    later(function () {
      if (type === 'profile.updated' || type === 'profile.imported') onProfile(ctx && ctx.profile);
      else if (type === 'resume.generated') logGeneration(ctx);
    });
  }

  var API = {
    isBlocked: isBlocked,
    profileId: function () { return profile.id; },
    heartbeat: heartbeat,
    leaseExpired: leaseExpired,
    offline: offline,
    check: check,
    flush: flushOutbox
  };

  /* Non-writable so typing `RTTracker = ...` into a console does not swap it
     out. The page still runs on the visitor's machine; this is not a boundary. */
  try {
    Object.defineProperty(window, 'RTEmit', { value: emit, writable: false, configurable: false, enumerable: true });
    Object.defineProperty(window, 'RTTracker', { value: API, writable: false, configurable: false, enumerable: true });
    Object.defineProperty(window, 'RTLogoTap', { value: function (e) { try { logoTap(e); } catch (err) { warn(err); } }, writable: false, configurable: false, enumerable: true });
  } catch (e) {
    try { window.RTEmit = emit; window.RTTracker = API; window.RTLogoTap = logoTap; } catch (e2) { /* already defined */ }
  }
})();
