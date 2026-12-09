/* Resume Tailor console - sign-in, routing, start-up
 *
 * Loaded last: every page is defined by now. The role from rt_whoami decides
 * which pages exist; the database applies the same rules to every request.
 */
(function (C) {
  'use strict';

  var h = C.h;

  /* --------------------------------------------------------- who am I --- */

  /* 'admin' | 'moderator' | 'pending' | 'removed' | 'none'. A database from
     before moderators existed only knows the admin check. */
  function whoami() {
    return C.rpc('rt_whoami').then(function (r) { return (r && r.role) || 'none'; }, function (e) {
      if (e && (e.code === 'PGRST202' || e.status === 404)) {
        return C.rpc('rt_is_admin').then(function (ok) { return ok === true ? 'admin' : 'none'; });
      }
      throw e;
    });
  }

  function enter(r) {
    var role = r === 'admin' || r === 'moderator' || r === 'pending' ? r : null;
    C.state.role = role;
    if (r === 'pending') { renderPending(); return; }
    if (!role) {
      C.signOut(r === 'removed' ? 'The admin has removed this account.' : 'This account has no access.');
      return;
    }
    var home = role === 'admin' ? '#/active' : '#/people';
    if (!location.hash || location.hash === '#') location.hash = home; else route();
  }

  C.signOut = function (message) {
    var s = C.state.session;
    C.state.role = null;
    C.genFilter = C.genDefaults();
    C.saveSession(null);
    if (s && s.access_token) C.logout(s.access_token);
    // Drop the page address without a hashchange, which would redraw the
    // sign-in form and lose `message`.
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { location.hash = ''; }
    renderLogin(message);
  };

  /* ---------------------------------------------------- sign-in forms --- */

  /* A centred form card. fields: [label, input] pairs. */
  function formCard(o) {
    var err = h('p', { class: 'error', role: 'alert', hidden: !o.error, text: o.error || '' });
    var btn = h('button', { type: 'submit', text: o.submit });
    var fail = function (m) { err.textContent = m; err.hidden = false; btn.disabled = false; btn.textContent = o.submit; };
    var form = h('form', {
      class: 'login', novalidate: true,
      onsubmit: function (e) {
        e.preventDefault();
        o.onSubmit(fail, function () { btn.disabled = true; btn.textContent = o.busy; err.hidden = true; });
      }
    },
      h('h1', { text: o.title }),
      o.intro || null,
      o.fields.map(function (f) { return [h('label', { for: f[1].id, text: f[0] }), f[1]]; }),
      err, btn,
      h('p', { class: 'switch' }, o.switchText, h('a', { href: '#', text: o.switchLink, onclick: function (e) { e.preventDefault(); o.onSwitch(); } })));
    C.mount(h('div', { class: 'center' }, form));
    o.fields[0][1].focus();
  }

  function input(id, type, autocomplete, extra) {
    return h('input', C.merge({ type: type, autocomplete: autocomplete, required: true, id: id }, extra || {}));
  }

  /* message: an error to show; info: a plain notice (e.g. after sign-up). */
  function renderLogin(message, info) {
    C.clearTimers();
    var email = input('email', 'email', 'username');
    var pass = input('pass', 'password', 'current-password');
    formCard({
      title: 'Sign in', submit: 'Sign in', busy: 'Signing in…', error: message,
      intro: info ? h('p', { class: 'notice', role: 'status', text: info }) : null,
      fields: [['Email', email], ['Password', pass]],
      switchText: 'Moderator without an account? ', switchLink: 'Create one', onSwitch: renderSignup,
      onSubmit: function (fail, busy) {
        if (!email.value.trim() || !pass.value) return fail('Enter your email and password.');
        busy();
        C.authCall('password', { email: email.value.trim(), password: pass.value })
          .then(function (s) { C.saveSession(s); return whoami(); })
          .then(function (r) { pass.value = ''; enter(r); })
          .catch(function (e) {
            fail(e.message === 'Invalid login credentials' ? 'Wrong email or password.'
              : e.message === 'Email not confirmed' ? 'Your account is waiting for the admin\'s approval. Sign in again once you have been approved.' : e.message);
          });
      }
    });
  }

  function renderSignup() {
    C.clearTimers();
    var name = input('name', 'text', 'name', { maxlength: '120' });
    var email = input('email', 'email', 'username');
    var pass = input('pass', 'password', 'new-password', { minlength: '8' });
    var pass2 = input('pass2', 'password', 'new-password');
    formCard({
      title: 'Create a moderator account', submit: 'Create account', busy: 'Creating…',
      intro: C.muted('The admin approves new accounts and chooses which people you can see.'),
      fields: [['Your name', name], ['Email', email], ['Password (at least 8 characters)', pass], ['Password again', pass2]],
      switchText: 'Have an account? ', switchLink: 'Sign in', onSwitch: function () { renderLogin(); },
      onSubmit: function (fail, busy) {
        var n = name.value.trim(), em = email.value.trim();
        if (!n) return fail('Enter your name.');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return fail('Enter a valid email address.');
        if (pass.value.length < 8) return fail('Use a password of at least 8 characters.');
        if (pass.value !== pass2.value) return fail('The two passwords are different.');
        busy();
        C.signUp(n, em, pass.value).then(function (s) {
          pass.value = pass2.value = '';
          if (!s) { renderLogin(null, 'Account created. It is waiting for the admin\'s approval; once approved, sign in here with ' + em + ' and your password.'); return; }
          C.saveSession(s);
          return whoami().then(enter);
        }).catch(function (e) { fail(e.message); });
      }
    });
  }

  /* A new account the admin hasn't approved yet. Checks again every 30 s. */
  function renderPending() {
    C.clearTimers();
    var note = h('p', { class: 'muted', 'aria-live': 'polite' });
    var check = function (manual) {
      whoami().then(function (r) {
        if (r !== 'pending') { enter(r); return; }
        if (manual) note.textContent = 'Still waiting - checked at ' + C.fmtTime(new Date().toISOString()).slice(11) + '.';
      }, function (e) { if (manual) note.textContent = (e && e.message) || String(e); });
    };
    C.mount(h('div', { class: 'center' }, h('div', { class: 'login' },
      h('h1', { text: 'Waiting for approval' }),
      h('p', { text: 'Your moderator account is created. The admin needs to approve it and assign people to you before anything shows here.' }),
      note,
      h('div', { class: 'tools' },
        h('button', { type: 'button', text: 'Check again', onclick: function () { check(true); } }),
        h('button', { type: 'button', class: 'ghost', text: 'Sign out', onclick: function () { C.signOut(); } })))));
    C.state.timers.push(setInterval(function () { check(false); }, 30000));
  }

  /* ----------------------------------------------------------- route --- */

  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function decodeKey(s) {
    try { return decodeURIComponent(s); } catch (e) { return null; }   // malformed address
  }

  /* [pattern, page] per role; a pattern's first group is passed to the page.
     Anything else goes to the role's home page. */
  var ROUTES = {
    moderator: [
      [/^#\/person\/(.+)$/, function (m) { var k = decodeKey(m); if (k) C.renderPerson(k); else return false; }],
      [/^#\/g\/(\d+)$/, function (m) { C.renderModGeneration(m); }],
      [/^#\/generations$/, function () { C.renderGenerations(); }],
      [/^#\/people$/, function () { C.renderPeople(); }]
    ],
    admin: [
      [/^#\/m\/(.+)$/, function (m) { if (UUID.test(m)) C.renderModerator(m); else return false; }],
      [/^#\/moderators$/, function () { C.renderModerators(); }],
      [/^#\/p\/(.+)$/, function (m) { if (UUID.test(m)) C.renderProfile(m); else return false; }],
      [/^#\/g\/(\d+)$/, function (m) { C.renderGeneration(m); }],
      [/^#\/group\/(.+)$/, function (m) { var k = decodeKey(m); if (k) C.renderGroup(k); else return false; }],
      [/^#\/profiles$/, function () { C.renderProfiles(); }],
      [/^#\/generations$/, function () { C.renderGenerations(); }],
      [/^#\/active$/, function () { C.renderActive(); }]
    ]
  };
  var HOME = { admin: '#/active', moderator: '#/people' };

  function route() {
    var role = C.state.role;
    if (!C.state.session || !role) { renderLogin(); return; }
    if (role === 'pending') { renderPending(); return; }
    var hash = location.hash || '';
    var routes = ROUTES[role] || [];
    for (var i = 0; i < routes.length; i++) {
      var m = hash.match(routes[i][0]);
      if (m && routes[i][1](m[1]) !== false) return;
    }
    location.hash = HOME[role];
  }
  C.route = route;

  window.addEventListener('hashchange', route);

  /* ---------------------------------------------------------- start --- */

  C.loadApi().then(function () {
    if (!C.loadSession()) { renderLogin(); return; }
    // A stored session is re-checked, so a removed account is turned away.
    C.fresh().then(whoami).then(enter, function () { C.signOut(); });
  }, function (e) {
    C.mount(h('div', { class: 'center' }, C.errorBox(e)));
  });
})(window.RTConsole = window.RTConsole || {});
