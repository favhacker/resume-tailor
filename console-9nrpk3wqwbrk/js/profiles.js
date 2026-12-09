/* Resume Tailor console - admin: Active now, Profiles, profile and person pages
 *
 * A profile is one browser. A person (group) is every profile with the same
 * full name and email; blocking applies to the whole person.
 */
(function (C) {
  'use strict';

  var h = C.h, fill = C.fill, append = C.append;
  var ACTIVE_REFRESH_MS = 15000;

  /* ------------------------------------------------------ Active now --- */

  C.renderActive = function () {
    C.view('#/active', function (slot, guard) {
      var stamp = h('span', { class: 'muted' });
      var body = h('div', null, C.loading());
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'Active now' }), stamp),
        C.muted('Tabs that reported within the last 2 minutes. Refreshes every 15 seconds.'),
        body));
      var load = function () {
        C.get('active_sessions?select=*&order=last_seen.desc').then(guard(function (rows) {
          rows = C.visible(rows, 'profile_id');
          stamp.textContent = rows.length + ' active · updated ' + C.fmtTime(new Date().toISOString()).slice(11);
          fill(body, C.table(['Name', 'Status', 'IP address', 'Browser', 'Started', 'Last seen'], rows.map(function (r) {
            return [C.link('#/p/' + r.profile_id, C.nameOf(r.full_name)), C.status(r.blocked), r.ip || '', C.browser(r.user_agent), C.when(r.started_at), C.when(r.last_seen)];
          }), 'No one is active right now.'));
        }), guard(function (e) { fill(body, C.errorBox(e)); }));
      };
      load();
      C.state.timers.push(setInterval(load, ACTIVE_REFRESH_MS));
    });
  };

  /* -------------------------------------------------------- Profiles --- */

  /* mode:   'grouped' (one row per full name + email) | 'individual' (one row
             per profile, i.e. per browser).
     status: 'all' | 'allowed' | 'blocked'.
     All is sorted allowed first, then blocked; each newest-created first.
     Kept while moving between pages. */
  var profileFilter = { q: '', status: 'all', mode: 'grouped' };
  var STATUS_FILTERS = [['all', 'All'], ['allowed', 'Allowed'], ['blocked', 'Blocked']];
  var MODES = [['grouped', 'Grouped'], ['individual', 'Individual']];

  function byCreated(a, b) { return String(b.first_seen).localeCompare(String(a.first_seen)); }
  function byStatusThenCreated(a, b) {
    if (!!a.blocked !== !!b.blocked) return a.blocked ? 1 : -1;
    return byCreated(a, b);
  }

  /* A group row as it will be once pending changes land: deleted profiles
     dropped, a block being saved applied to the whole group. */
  function groupWithPending(g) {
    var ids = (g.ids || []).filter(function (id) { return !C.pending.del.p[id]; });
    if (!ids.length) return null;
    var r = C.merge(g, { ids: ids, profiles: ids.length });
    for (var i = 0; i < ids.length; i++) {
      var o = C.pending.block[ids[i]];
      if (o) { r.blocked = o.blocked; r.all_blocked = o.blocked; break; }
    }
    return r;
  }

  function groupStatus(g) {
    if (g.blocked && !g.all_blocked) return C.badge('Partly blocked', 'bad');
    return C.status(g.blocked);
  }

  /* Address of a person: their group page, or the profile page if they only
     have one profile. */
  C.groupLink = function (g) {
    return g.profiles > 1 ? '#/group/' + encodeURIComponent(g.group_key) : '#/p/' + g.ids[0];
  };

  C.renderProfiles = function () {
    C.view('#/profiles', function (slot, guard) {
      var body = h('div', null, C.loading());
      var hint = h('p', { class: 'muted' });
      var search = C.searchBox(profileFilter.q, '', function (v) { profileFilter.q = v; load(); });
      var setLabels = function () {
        var grouped = profileFilter.mode === 'grouped';
        var ph = grouped ? 'Search name or email' : 'Search full name';
        search.setAttribute('placeholder', ph);
        search.setAttribute('aria-label', ph);
        hint.textContent = grouped
          ? 'One row per person: profiles with the same full name and email, from any browser or IP address. Profiles without an email are listed on their own.'
          : 'One row per profile (each browser has its own).';
      };
      var load = function () {
        var st = profileFilter.status, grouped = profileFilter.mode === 'grouped';
        var order = st === 'all' ? '&order=blocked.asc,first_seen.desc' : '&order=first_seen.desc';
        var q;
        if (grouped) {
          q = 'profile_groups?select=group_key,full_name,email,ids,profiles,blocked,all_blocked,first_seen,last_seen,ips,resumes&limit=200' + order;
          if (profileFilter.q) {
            var v = C.quote('*' + profileFilter.q + '*');
            q += '&or=' + encodeURIComponent('(full_name.ilike.' + v + ',email.ilike.' + v + ')');
          }
        } else {
          q = 'profiles?select=id,full_name,email:data->>email,first_seen,last_seen,blocked,generations(count)&limit=200' + order;
          if (profileFilter.q) q += '&full_name=ilike.' + encodeURIComponent('*' + profileFilter.q + '*');
        }
        if (st === 'blocked') q += '&blocked=is.true';
        if (st === 'allowed') q += '&blocked=is.false';
        var empty = profileFilter.q || st !== 'all' ? 'No profiles match.' : 'No profiles yet.';

        C.get(q).then(guard(function (rows) {
          // Apply changes still being saved, then filter and sort again on that basis.
          rows = grouped ? rows.map(groupWithPending).filter(Boolean) : C.visible(rows, 'id');
          if (st === 'blocked') rows = rows.filter(function (r) { return r.blocked; });
          if (st === 'allowed') rows = rows.filter(function (r) { return !r.blocked; });
          rows.sort(st === 'all' ? byStatusThenCreated : byCreated);
          if (grouped) {
            fill(body, C.table(['Name', 'Email', 'Status', 'Profiles', 'IPs', 'Resumes', 'Created', 'Last seen'], rows.map(function (g) {
              return [C.link(C.groupLink(g), C.nameOf(g.full_name)), g.email || '', groupStatus(g), String(g.profiles), String(g.ips || 0),
                String(g.resumes || 0), C.when(g.first_seen), C.seen(g.last_seen)];
            }), empty));
          } else {
            fill(body, C.table(['Name', 'Email', 'Status', 'Resumes', 'Created', 'Last seen'], rows.map(function (r) {
              var n = r.generations && r.generations[0] ? r.generations[0].count : 0;
              return [C.link('#/p/' + r.id, C.nameOf(r.full_name)), r.email || '', C.status(r.blocked), String(n), C.when(r.first_seen), C.seen(r.last_seen)];
            }), empty));
          }
        }), guard(function (e) { fill(body, C.errorBox(e)); }));
      };
      setLabels();
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'Profiles' })),
        h('div', { class: 'tools' }, search,
          C.segmented('Show profiles', STATUS_FILTERS, function () { return profileFilter.status; }, function (v) { profileFilter.status = v; load(); }),
          C.segmented('Group profiles', MODES, function () { return profileFilter.mode; }, function (v) { profileFilter.mode = v; setLabels(); load(); })),
        hint,
        body));
      load();
    });
  };

  /* ---------------------------------------------------- shared parts --- */

  var RESUME_SELECT = 'id,created_at,generated_at,company,role,profile_blocked,profile_id';

  /* The recent-resumes section of an admin page. memberLink(profile id), when
     given, adds a Profile column (person pages). */
  function adminResumes(res, person, memberLink) {
    var rows = res.rows.filter(function (g) { return !C.pending.del.g[g.id]; });
    var hidden = res.rows.length - rows.length;   // being deleted, maybe still counted
    return C.recentResumes({
      rows: rows,
      total: res.total == null ? rows.length : Math.max(rows.length, res.total - hidden),
      person: person,
      columns: memberLink ? ['Time', 'Company', 'Role', 'Profile', ''] : ['Time', 'Company', 'Role', ''],
      cell: function (g) {
        var cells = [C.link('#/g/' + g.id, C.fmtTime(C.madeAt(g))), g.company || '', g.role || ''];
        if (memberLink) cells.push(memberLink(g.profile_id));
        cells.push(C.resumeFlags(g));
        return cells;
      }
    });
  }

  /* ---------------------------------------------------- profile page --- */

  C.renderProfile = function (id) {
    C.view('#/profiles', function (slot, guard) {
      var gone = function () { C.notFound(slot, 'Profile not found. It may have been deleted.', '#/profiles', 'Profiles'); };
      if (C.pending.del.p[id]) { gone(); return; }
      var eq = 'eq.' + encodeURIComponent(id);
      Promise.all([
        C.get('profiles?id=' + eq + '&select=*'),
        C.get('profile_names?profile_id=' + eq + '&select=full_name,seen_at&order=seen_at.asc'),
        C.get('sessions?profile_id=' + eq + '&select=id,ip,user_agent,started_at,last_seen&order=last_seen.desc&limit=200'),
        C.recentQuery('generations', 'profile_id=' + eq, RESUME_SELECT)
      ]).then(function (r) {
        // The other profiles with the same full name and email: the same person.
        var key = r[0] && r[0][0] && r[0][0].identity_key;
        if (!key) return r.concat([[]]);
        return C.get('profiles?identity_key=eq.' + encodeURIComponent(key) + '&id=neq.' + encodeURIComponent(id) + '&select=id&limit=500')
          .then(function (g) { return r.concat([g]); });
      }).then(guard(function (r) {
        var base = r[0] && r[0][0];
        if (!base || C.pending.del.p[id]) { gone(); return; }
        var others = r[4].map(function (x) { return x.id; }).filter(function (x) { return !C.pending.del.p[x]; });
        var sessions = r[2];
        var linkedSlot = h('div', null, C.loading());
        var top = h('div');
        var reason = h('input', { type: 'text', maxlength: '500', placeholder: 'Reason (only you see this)', 'aria-label': 'Block reason' });

        /* Only the part a block changes is redrawn, so a typed reason or the
           linked-profiles table is not thrown away. */
        var drawTop = function () {
          var p = C.withPending(base, 'id');
          top.textContent = '';
          append(top, [
            h('div', { class: 'head' }, h('h1', { text: C.nameOf(p.full_name) }), C.status(p.blocked)),
            C.facts([
              ['Profile id', h('span', { class: 'mono', text: p.id })],
              ['First seen', C.fmtTime(p.first_seen)],
              ['Last seen', h('span', null, C.fmtTime(p.last_seen) + ' (', C.when(p.last_seen), ')')],
              p.blocked ? ['Blocked', C.fmtTime(p.blocked_at) + (p.block_reason ? ' - ' + p.block_reason : '')] : null,
              others.length ? ['Same person', h('span', null,
                others.length + ' other profile' + (others.length === 1 ? '' : 's') + ' with this full name and email - ',
                C.link('#/group/' + encodeURIComponent(base.identity_key), 'view the group'))] : null
            ]),
            blockPanel(p, reason, function (flag) { setBlock(base, flag, reason.value.trim(), drawTop, others); }, others.length + 1)
          ]);
        };
        drawTop();

        fill(slot, h('section', null,
          C.backLink('#/profiles', 'Profiles'),
          top,
          C.moderatorsPanel(base.identity_key || 'id:' + base.id),
          C.detailsSection(base),
          C.nameHistory(r[1]),
          h('h2', { text: 'Sessions' }),
          C.table(['IP address', 'Browser', 'Started', 'Last seen'], sessions.map(function (s) {
            return [s.ip || '', C.browser(s.user_agent), C.fmtTime(s.started_at), C.seen(s.last_seen)];
          }), 'No sessions.'),
          adminResumes(r[3], { label: C.nameOf(base.full_name), ids: [id] }),
          h('h2', { text: 'Linked profiles' }),
          C.muted('Other profiles seen on the same browser or IP address - useful for spotting a blocked person starting over.'),
          linkedSlot,
          h('h2', { class: 'danger-title', text: 'Delete' }),
          C.muted('Removes this profile with its name history, sessions and resumes. This cannot be undone.'),
          h('button', {
            type: 'button', class: 'danger', text: 'Delete profile and records',
            onclick: function () {
              var label = C.nameOf(base.full_name);
              if (!confirm('Delete "' + label + '" and all of its records? This cannot be undone.')) return;
              C.pending.del.p[id] = true;
              location.hash = '#/profiles';
              C.background(function () { return C.del('profiles?id=' + eq); },
                'Deleted "' + label + '"', 'Could not delete "' + label + '"',
                function () { delete C.pending.del.p[id]; if (location.hash === '#/profiles') C.route(); },
                function () { delete C.pending.del.p[id]; });
            }
          })));

        loadLinked(base, sessions, linkedSlot, guard);
      }), guard(function (e) { fill(slot, C.errorBox(e)); }));
    });
  };

  /* Other profiles seen on the same browser (device id) or IP address. */
  function loadLinked(p, sessions, slot, guard) {
    var ips = [];
    sessions.forEach(function (s) { if (s.ip && ips.indexOf(s.ip) === -1) ips.push(s.ip); });
    var notMe = '&id=neq.' + encodeURIComponent(p.id);
    Promise.all([
      p.device_id ? C.get('profiles?device_id=eq.' + encodeURIComponent(p.device_id) + notMe + '&select=id,full_name,blocked,last_seen&limit=100') : Promise.resolve([]),
      ips.length ? C.get('sessions?ip=' + C.inList(ips.slice(0, 50)) + '&profile_id=neq.' + encodeURIComponent(p.id) +
        '&select=profile_id,ip,profiles(full_name,blocked,last_seen)&order=last_seen.desc&limit=500') : Promise.resolve([])
    ]).then(guard(function (r) {
      var map = {};
      r[0].forEach(function (x) { map[x.id] = { id: x.id, name: x.full_name, blocked: x.blocked, last: x.last_seen, why: ['same browser'] }; });
      r[1].forEach(function (s) {
        var pr = s.profiles || {};
        var m = map[s.profile_id] || (map[s.profile_id] = { id: s.profile_id, name: pr.full_name, blocked: pr.blocked, last: pr.last_seen, why: [] });
        var tag = 'IP ' + s.ip;
        if (m.why.indexOf(tag) === -1) m.why.push(tag);
      });
      var rows = C.visible(Object.keys(map).map(function (k) { return map[k]; }), 'id');
      rows.sort(function (a, b) { return String(b.last).localeCompare(String(a.last)); });
      fill(slot, C.table(['Name', 'Status', 'Shared', 'Last seen'], rows.map(function (m) {
        return [C.nameCell(m.name, '#/p/' + m.id), C.status(m.blocked), m.why.join(', '), C.when(m.last)];
      }), 'No other profiles share this browser or IP address.'));
    }), guard(function (e) { fill(slot, C.errorBox(e)); }));
  }

  /* ----------------------------------------------------- person page --- */

  /* One person: every profile with the same full name and email. Shows each
     profile (browser), every IP address they used, and their recent resumes;
     block / unblock applies to all of them. */
  C.renderGroup = function (key) {
    C.view('#/profiles', function (slot, guard) {
      var g = null;
      C.get('profile_groups?group_key=eq.' + encodeURIComponent(key) + '&select=*').then(function (rows) {
        g = rows && rows[0];
        var ids = g ? (g.ids || []).filter(function (x) { return !C.pending.del.p[x]; }) : [];
        if (!ids.length) return null;
        var inIds = 'in.(' + ids.join(',') + ')';
        return Promise.all([
          C.get('profiles?id=' + encodeURIComponent(inIds) + '&select=id,full_name,device_id,first_seen,last_seen,blocked,block_reason,blocked_at,generations(count)&order=first_seen.asc'),
          C.get('sessions?profile_id=' + encodeURIComponent(inIds) + '&select=profile_id,ip,user_agent,started_at,last_seen&order=last_seen.desc&limit=1000'),
          C.recentQuery('generations', 'profile_id=' + encodeURIComponent(inIds), RESUME_SELECT)
        ]);
      }).then(guard(function (r) {
        var members = r ? r[0].filter(function (m) { return !C.pending.del.p[m.id]; }) : [];
        if (!members.length) { C.notFound(slot, 'Person not found. They may have been deleted.', '#/profiles', 'Profiles'); return; }
        var sessions = r[1];

        var number = {};   // profile id -> "Profile 1", "Profile 2"... in creation order
        members.forEach(function (m, i) { number[m.id] = 'Profile ' + (i + 1); });
        var memberLink = function (pid) { return C.link('#/p/' + pid, number[pid] || 'Profile'); };
        var base = members[0], others = members.slice(1);
        var otherIds = others.map(function (m) { return m.id; });
        var resumes = adminResumes(r[2], { label: C.nameOf(g.full_name), ids: members.map(function (m) { return m.id; }) }, memberLink);
        var shownResumes = r[2].rows.filter(function (x) { return !C.pending.del.g[x.id]; }).length;
        var resumeTotal = r[2].total == null ? shownResumes : Math.max(shownResumes, r[2].total - (r[2].rows.length - shownResumes));

        // IP addresses across all of this person's profiles.
        var byIp = {};
        sessions.forEach(function (s) {
          var k = s.ip || '(unknown)';
          var e = byIp[k] || (byIp[k] = { ip: k, browsers: {}, profiles: {}, first: s.started_at, last: s.last_seen });
          var b = C.browser(s.user_agent);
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
          var shown = members.map(function (m) { return C.withPending(m, 'id'); });
          var all = shown.every(function (m) { return m.blocked; }), any = shown.some(function (m) { return m.blocked; });
          var first = shown.reduce(function (a, m) { return !a || m.first_seen < a ? m.first_seen : a; }, '');
          var last = shown.reduce(function (a, m) { return !a || m.last_seen > a ? m.last_seen : a; }, '');
          top.textContent = '';
          append(top, [
            h('div', { class: 'head' }, h('h1', { text: C.nameOf(g.full_name) }), any && !all ? C.badge('Partly blocked', 'bad') : C.status(all)),
            C.facts([
              ['Email', g.email || ''],
              ['Profiles', shown.length + ' (one per browser)'],
              ['IP addresses', String(ips.filter(function (e) { return e.ip !== '(unknown)'; }).length)],
              ['Resumes', String(resumeTotal)],
              ['Created', C.fmtTime(first)],
              ['Last seen', h('span', null, C.fmtTime(last) + ' (', C.when(last), ')')]
            ]),
            blockPanel({ id: base.id, blocked: all }, reason, function (flag) {
              setBlock(base, flag, reason.value.trim(), draw, otherIds, others);
            }, shown.length)
          ]);
          fill(listSlot, C.table(['Profile', 'Status', 'Resumes', 'Created', 'Last seen'], shown.map(function (m) {
            var n = m.generations && m.generations[0] ? m.generations[0].count : 0;
            return [memberLink(m.id), C.status(m.blocked), String(n), C.fmtTime(m.first_seen), C.seen(m.last_seen)];
          })));
        };
        draw();

        fill(slot, h('section', null,
          C.backLink('#/profiles', 'Profiles'),
          top,
          C.moderatorsPanel(g.group_key),
          h('h2', { text: 'Profiles (' + members.length + ')' }),
          C.muted('Each profile is one browser. Open one for its full details, name history and sessions.'),
          listSlot,
          h('h2', { text: 'IP addresses (' + ips.length + ')' }),
          C.table(['IP address', 'Browsers', 'Used by', 'First seen', 'Last seen'], ips.map(function (e) {
            return [e.ip, Object.keys(e.browsers).join(', '),
              Object.keys(e.profiles).map(function (pid) { return number[pid] || 'Profile'; }).join(', '),
              C.fmtTime(e.first), C.seen(e.last)];
          }), 'No sessions.'),
          resumes));
      }), guard(function (e) { fill(slot, C.errorBox(e)); }));
    });
  };

  /* -------------------------------------------------------- blocking --- */

  var blockInFlight = {};

  /* Block or unblock in the background. The screen shows the new state at
     once; `base` (the row as loaded) is updated when the server confirms, or
     the change is undone if it refuses.
     groupIds: the other profiles with the same full name and email - the
     server blocks the whole group (rt_set_block). groupRows: loaded rows for
     them, updated when it is confirmed. */
  function setBlock(base, flag, reason, redraw, groupIds, groupRows) {
    var id = base.id;
    if (blockInFlight[id]) return;
    var ids = [id];
    (groupIds || []).forEach(function (x) { if (ids.indexOf(x) === -1) ids.push(x); });
    var change = flag
      ? { blocked: true, block_reason: reason || null, blocked_at: new Date().toISOString() }
      : { blocked: false, block_reason: null, blocked_at: null };
    ids.forEach(function (x) { C.pending.block[x] = change; blockInFlight[x] = true; });
    redraw();
    var finish = function () {
      ids.forEach(function (x) { delete blockInFlight[x]; if (C.pending.block[x] === change) delete C.pending.block[x]; });
      redraw();
    };
    var what = ids.length > 1 ? ids.length + ' profiles with this name and email' : 'Profile';
    C.background(function () { return C.rpc('rt_set_block', { p_profile_id: id, p_blocked: flag, p_reason: flag ? (reason || null) : null }); },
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
    var saving = !!blockInFlight[p.id];
    var group = size > 1;
    var savingNote = saving ? h('span', { class: 'muted', text: 'Saving…' }) : null;
    if (p.blocked) {
      return h('div', { class: 'panel' },
        h('p', { text: group
          ? 'All ' + size + ' profiles with this full name and email are blocked: they cannot open the Preview tab, and a new profile with the same name and email is blocked as soon as it is saved. Their other activity is still recorded.'
          : 'This profile cannot open the Preview tab, and a new profile with the same full name and email is blocked as soon as it is saved. Its other activity is still recorded.' }),
        h('div', { class: 'tools' },
          h('button', { type: 'button', text: group ? 'Unblock all ' + size : 'Unblock profile', disabled: saving, onclick: function () { onChange(false); } }),
          savingNote));
    }
    return h('div', { class: 'panel' },
      h('p', { text: group
        ? 'Blocking hides the Preview tab for all ' + size + ' profiles with this full name and email within a minute, on every browser and IP address, and for any new profile that uses the same name and email. Other people are not affected.'
        : 'Blocking hides the Preview tab for this profile within a minute, on every browser it is used in, and for any new profile that uses the same full name and email. Other people are not affected.' }),
      h('div', { class: 'tools' }, reason,
        h('button', { type: 'button', class: 'danger', text: group ? 'Block all ' + size : 'Block profile', disabled: saving, onclick: function () { onChange(true); } }),
        savingNote));
  }
})(window.RTConsole = window.RTConsole || {});
