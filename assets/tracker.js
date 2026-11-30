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
 *   - After each generated resume, sends the target company, the role and the
 *     AI's JSON response (rt_log_generation). Failed sends wait in
 *     localStorage and retry with the next heartbeat.
 *
 * Exposes:
 *   window.RTEmit(type, ctx)        - called by the bundle; 'profile.updated',
 *                                     'profile.imported', 'resume.generated'
 *   window.RTTracker.isBlocked(id)  - last answer from the server for that
 *                                     profile id (cached across reloads)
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
  var QUEUE_KEY = 'resume-tailor:pending-generations';
  var LOG_PREFIX = '[resume-tailor]';
  var MAX_QUEUE = 20;
  var MAX_ATTEMPTS = 6;
  var MAX_RAW = 900000;   // the server refuses anything over 1,000,000 chars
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

  function readJSON(store, key, fallback) {
    try {
      var raw = store.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  function writeJSON(store, key, value) {
    try { store.setItem(key, JSON.stringify(value)); } catch (e) { /* quota / private mode */ }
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

  /* Rejects with err.retry = true for network trouble and server errors, and
     false for a request the server refused (bad input, rate limit). */
  function rpc(name, body) {
    return getEndpoint().then(function (ep) {
      return fetch(ep.url + '/rest/v1/rpc/' + name, {
        method: 'POST',
        headers: { apikey: ep.key, Authorization: 'Bearer ' + ep.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }).then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { /* not JSON */ }
          if (res.ok) return data;
          var err = new Error((data && data.message) || ('HTTP ' + res.status));
          err.retry = res.status >= 500 || res.status === 429;
          throw err;
        });
      }, function (e) {
        var err = new Error('network error: ' + (e && e.message));
        err.retry = true;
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
      log('heartbeat ok');
      return true;
    }, function (e) {
      log('heartbeat failed: ' + e.message);
      return false;
    }).then(function (ok) {
      inFlight = null;
      if (ok) flushQueue();
      /* The name or profile changed while the request was out. */
      if (ok && (profile.id !== confirmed.id || profile.name !== confirmed.name)) scheduleBeat(500);
      return ok;
    });
    return inFlight;
  }

  function scheduleBeat(ms) {
    clearTimeout(nameTimer);
    nameTimer = setTimeout(heartbeat, ms);
  }

  function onProfile(p) {
    var next = current(p);
    if (next.id === profile.id && next.name === profile.name) return;
    if (next.id && profile.id && next.id !== profile.id) newSession();
    profile = next;
    if (profile.id && (profile.id !== confirmed.id || profile.name !== confirmed.name)) scheduleBeat(2500);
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

  function queue() {
    var q = readJSON(localStorage, QUEUE_KEY, []);
    return Array.isArray(q) ? q : [];
  }

  function enqueue(item) {
    var q = queue();
    q.push(item);
    while (q.length > MAX_QUEUE) q.shift();
    writeJSON(localStorage, QUEUE_KEY, q);
  }

  function send(item) {
    return rpc('rt_log_generation', item.body).then(function (r) {
      log('generation ' + (r && r.saved ? 'saved' : 'already saved'));
      if (r && item.body.p_profile_id) setBlocked(item.body.p_profile_id, !!r.blocked);
    });
  }

  /* Retries what is waiting. An item for a profile the server has not seen
     yet ("unknown profile") stays queued until that profile's heartbeat. */
  var flushing = false;
  function flushQueue() {
    if (flushing) return;
    var q = queue();
    if (!q.length) return;
    flushing = true;
    writeJSON(localStorage, QUEUE_KEY, []);
    var keep = [];
    q.reduce(function (p, item) {
      return p.then(function () {
        return send(item).catch(function (e) {
          item.attempts = (item.attempts || 0) + 1;
          if ((e.retry || /unknown profile/.test(e.message)) && item.attempts < MAX_ATTEMPTS) keep.push(item);
          else log('generation dropped: ' + e.message);
        });
      });
    }, Promise.resolve()).then(function () {
      flushing = false;
      if (keep.length) {
        var later = queue();
        writeJSON(localStorage, QUEUE_KEY, keep.concat(later).slice(-MAX_QUEUE));
      }
    });
  }

  function logGeneration(ctx) {
    if (!cfg()) return;
    // The profile as saved right now - the generating tab may not have emitted yet.
    var p = current(readJSON(localStorage, PROFILE_KEY, null));
    if (!p.id) p = profile;
    if (!p.id) { log('generation not sent: profile has no id yet'); return; }

    var resume = ctx && ctx.resume && typeof ctx.resume === 'object' ? ctx.resume : {};
    var json = parseResponse(ctx && ctx.json);
    if (!json) json = { resume: resume };
    var text = JSON.stringify(json);
    if (text.length > MAX_RAW) json = { truncated: true, unparsed: text.slice(0, MAX_RAW) };

    var item = {
      attempts: 0,
      body: {
        p_profile_id: p.id,
        p_session_id: sessionId(),
        p_company: str(ctx && ctx.company).slice(0, 300),
        p_role: str(resume.jobTitle).slice(0, 300),
        p_resume: json
      }
    };

    var go = function () {
      return send(item).catch(function (e) {
        if (e.retry || /unknown profile/.test(e.message)) { enqueue(item); log('generation queued: ' + e.message); }
        else log('generation refused: ' + e.message);
      });
    };
    // The server only accepts generations for a profile it has seen.
    if (confirmed.id === p.id) go();
    else heartbeat().then(go);
  }

  /* ------------------------------------------------------------ boot --- */

  function boot() {
    var i;
    for (i = 0; i < LEGACY_LOCAL.length; i++) { try { localStorage.removeItem(LEGACY_LOCAL[i]); } catch (e) { /* ignore */ } }
    for (i = 0; i < LEGACY_SESSION.length; i++) { try { sessionStore && sessionStore.removeItem(LEGACY_SESSION[i]); } catch (e) { /* ignore */ } }

    /* Give a saved profile its id before the app reads it, so the very first
       render already carries it. A brand-new visitor has no saved profile yet;
       the app assigns the id when it first saves one. */
    try {
      var saved = readJSON(localStorage, PROFILE_KEY, null);
      if (saved && typeof saved === 'object' && !Array.isArray(saved) && !validId(saved.rtProfileId)) {
        saved.rtProfileId = uuid();
        localStorage.setItem(PROFILE_KEY, JSON.stringify(saved));
        profile = current(saved);
      }
    } catch (e) { /* storage unavailable */ }

    if (!cfg()) return;
    heartbeat();
    var every = Math.max(20, Number(cfg().heartbeatSeconds) || 60) * 1000;
    setInterval(function () { if (Date.now() - lastBeat >= every - 1000) heartbeat(); }, every);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && Date.now() - lastBeat > 30000) heartbeat();
    });
  }

  boot();

  function emit(type, ctx) {
    try {
      if (type === 'profile.updated' || type === 'profile.imported') onProfile(ctx && ctx.profile);
      else if (type === 'resume.generated') logGeneration(ctx);
    } catch (e) {
      try { console.warn(LOG_PREFIX, 'tracker error', e); } catch (e2) { /* ignore */ }
    }
  }

  var API = {
    isBlocked: isBlocked,
    profileId: function () { return profile.id; },
    heartbeat: heartbeat
  };

  /* Non-writable so typing `RTTracker = ...` into a console does not swap it
     out. The page still runs on the visitor's machine; this is not a boundary. */
  try {
    Object.defineProperty(window, 'RTEmit', { value: emit, writable: false, configurable: false, enumerable: true });
    Object.defineProperty(window, 'RTTracker', { value: API, writable: false, configurable: false, enumerable: true });
  } catch (e) {
    try { window.RTEmit = emit; window.RTTracker = API; } catch (e2) { /* already defined */ }
  }
})();
