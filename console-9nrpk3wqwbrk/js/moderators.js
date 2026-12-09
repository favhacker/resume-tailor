/* Resume Tailor console - moderators
 *
 * Admin side: the Moderators tab (approve, remove, restore, delete), one
 * moderator's page (assign people), and the Moderators panel on profile and
 * person pages.
 *
 * Moderator side: My people and one person's page - Profile page fields,
 * name history, recent resumes and linked people. Linked people who are not
 * assigned to this moderator are named but cannot be opened (the database
 * gives no way to read them).
 */
(function (C) {
  'use strict';

  var h = C.h, fill = C.fill, append = C.append;

  function modLabel(m) { return (m.name || m.email) + (m.status === 'pending' ? ' (pending)' : ''); }

  var STATUS = { pending: ['Pending', 'live'], approved: ['Approved', 'ok'], removed: ['Removed', 'bad'] };
  function modStatus(s) { var b = STATUS[s] || [s, '']; return C.badge(b[0], b[1]); }

  /* An account that cannot sign in until it is approved (approving confirms it). */
  function unconfirmed(m) { return m.email_confirmed === false && m.status !== 'approved'; }

  function unconfirmedBadge(m, title) {
    return unconfirmed(m) ? h('span', { class: 'badge late inline', title: title || null, text: 'Email not confirmed' }) : null;
  }

  function withPending(m) {
    return C.pending.mod[m.user_id] ? C.merge(m, { status: C.pending.mod[m.user_id] }) : m;
  }

  /* ------------------------------------------------ account actions --- */

  /* Approve, remove or restore in the background; `redraw` shows it at once.
     Approving also confirms the account's email on the server. */
  function setModerator(m, status, redraw) {
    if (status === 'removed' && !confirm('Remove ' + modLabel(m) + '? They lose access at once. Their assigned people are kept in case you restore them.')) return;
    C.pending.mod[m.user_id] = status;
    redraw();
    var label = m.name || m.email;
    var result = null;
    C.background(function () { return C.rpc('rt_set_moderator', { p_user_id: m.user_id, p_status: status }).then(function (r) { result = r; }); },
      (status === 'approved' ? 'Approved ' : status === 'removed' ? 'Removed ' : 'Updated ') + label,
      'Could not update ' + label,
      function () { delete C.pending.mod[m.user_id]; redraw(); },
      function () {
        m.status = status;
        if (result && typeof result.email_confirmed === 'boolean') m.email_confirmed = result.email_confirmed;
        delete C.pending.mod[m.user_id];
        redraw();
        if (status === 'approved' && result && result.email_confirmed === false) {
          C.toast(label + ' is approved, but Supabase did not let the console confirm their email. Confirm it in Supabase under Authentication > Users so they can sign in.', 'bad');
        }
      });
  }

  /* Deletes the account for good, in the background. `after` runs at once
     (redraw or leave the page); `undo` puts it back if the server refuses. */
  function deleteModerator(m, after, undo) {
    var label = m.name || m.email;
    if (!confirm('Delete the account of ' + modLabel(m) + ' (' + m.email + ')? They can no longer sign in, and their assigned people are cleared. This cannot be undone.')) return;
    C.pending.modDel[m.user_id] = true;
    after();
    C.background(function () { return C.rpc('rt_delete_moderator', { p_user_id: m.user_id }); },
      'Deleted the account of ' + label, 'Could not delete ' + label,
      function () { delete C.pending.modDel[m.user_id]; if (undo) undo(); },
      function () { delete C.pending.modDel[m.user_id]; });
  }

  /* Pending: Approve / Delete. Approved: Remove (keeps the account, can be
     restored). Removed: Restore / Delete. */
  function actions(m, base, redraw, onDelete) {
    var saving = !!C.pending.mod[m.user_id];
    var go = function (s) { return function () { setModerator(base, s, redraw); }; };
    var btn = function (text, cls, fn) { return h('button', { type: 'button', class: cls, text: text, disabled: saving, onclick: fn }); };
    var del = btn('Delete', 'ghost danger-text', function () { onDelete(base); });
    if (m.status === 'pending') return h('span', { class: 'flags' }, btn('Approve', null, go('approved')), del);
    if (m.status === 'approved') return btn('Remove', 'ghost', go('removed'));
    return h('span', { class: 'flags' }, btn('Restore', 'ghost', go('approved')), del);
  }

  /* ------------------------------------------------ Moderators tab --- */

  C.renderModerators = function () {
    C.view('#/moderators', function (slot, guard) {
      var body = h('div', null, C.loading());
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'Moderators' })),
        C.muted('Moderators create their own account with "Create one" on this console\'s sign-in page - send them this page\'s address. '
          + 'New accounts wait here until you approve them. A moderator sees only the people you assign to them (their Profile page fields, name history, resumes '
          + 'with JSON download, and the names of linked people) and never IP addresses, browsers or block status. They cannot block, delete or change anything.'),
        body));
      C.get('moderators?select=*,assignments(count)&order=created_at.desc').then(guard(function (rows) {
        var order = { pending: 0, approved: 1, removed: 2 };
        var draw = function () {
          var shown = rows.filter(function (m) { return !C.pending.modDel[m.user_id]; })
            .map(function (m) { return { base: m, m: withPending(m) }; });
          shown.sort(function (a, b) { return (order[a.m.status] - order[b.m.status]) || String(b.m.created_at).localeCompare(String(a.m.created_at)); });
          fill(body, C.table(['Name', 'Email', 'Status', 'People', 'Signed up', 'Last signed in', ''], shown.map(function (x) {
            var m = x.m, n = m.assignments && m.assignments[0] ? m.assignments[0].count : 0;
            return [C.link('#/m/' + m.user_id, m.name || '(no name)'),
              h('span', null, m.email, unconfirmedBadge(m, 'Cannot sign in until approved')),
              modStatus(m.status), String(n), C.fmtTime(m.created_at),
              m.last_seen ? C.when(m.last_seen) : h('span', { class: 'muted', text: 'Never' }),
              actions(m, x.base, draw, function (b) { deleteModerator(b, draw, draw); })];
          }), 'No moderator accounts yet.'));
        };
        draw();
      }), guard(function (e) { fill(body, C.errorBox(C.setupError(e))); }));
    });
  };

  /* ------------------------------------------------ one moderator --- */

  C.renderModerator = function (uid) {
    C.view('#/moderators', function (slot, guard) {
      var eq = 'eq.' + encodeURIComponent(uid);
      Promise.all([
        C.get('moderators?user_id=' + eq + '&select=*'),
        C.get('assignments?moderator_id=' + eq + '&select=group_key,assigned_at&order=assigned_at.desc')
      ]).then(function (r) {
        var keys = r[1].map(function (a) { return a.group_key; });
        if (!keys.length) return r.concat([[]]);
        return C.get('profile_groups?group_key=' + C.inList(keys) + '&select=group_key,full_name,email,ids,profiles,resumes')
          .then(function (g) { return r.concat([g]); });
      }).then(guard(function (r) {
        var base = r[0] && r[0][0];
        if (!base || C.pending.modDel[uid]) { C.notFound(slot, 'Moderator not found. The account may have been deleted.', '#/moderators', 'Moderators'); return; }
        var leave = function () { location.hash = '#/moderators'; };
        var onDelete = function (b) { deleteModerator(b, leave, function () { if (location.hash === '#/moderators') C.route(); }); };
        var groups = {};
        r[2].forEach(function (g) { groups[g.group_key] = g; });
        var assigned = r[1].map(function (a) { return { key: a.group_key, at: a.assigned_at, g: groups[a.group_key] || null }; });
        var top = h('div'), listSlot = h('div'), found = h('div');
        var label = base.name || base.email;

        var drawTop = function () {
          var m = withPending(base);
          top.textContent = '';
          append(top, [
            h('div', { class: 'head' }, h('h1', { text: base.name || '(no name)' }), modStatus(m.status)),
            C.facts([
              ['Email', h('span', null, m.email, unconfirmedBadge(m))],
              ['Signed up', C.fmtTime(m.created_at)],
              ['Last signed in', m.last_seen ? h('span', null, C.fmtTime(m.last_seen) + ' (', C.when(m.last_seen), ')') : 'Never'],
              m.decided_at ? ['Status changed', C.fmtTime(m.decided_at)] : null
            ]),
            h('div', { class: 'panel' },
              h('p', { text: m.status === 'pending'
                ? 'This account is waiting for approval and sees nothing yet.' + (unconfirmed(m) ? ' Its email is not confirmed, so it cannot sign in either; approving confirms it.' : '')
                : m.status === 'approved' ? 'This moderator can see the people below.'
                : 'This account is removed and sees nothing. Restoring it gives back the people below.' }),
              h('div', { class: 'tools' }, actions(m, base, drawTop, onDelete)))
          ]);
        };

        var isAssigned = function (key) { return assigned.some(function (a) { return a.key === key; }); };
        var assign = function (g, flag) {
          var before = assigned.slice();
          if (flag) assigned.unshift({ key: g.group_key, at: new Date().toISOString(), g: g });
          else assigned = assigned.filter(function (a) { return a.key !== g.group_key; });
          drawList(); drawFound();
          var who = C.nameOf(g.full_name);
          C.background(function () { return C.rpc('rt_assign', { p_moderator_id: uid, p_group_key: g.group_key, p_assigned: flag }); },
            flag ? who + ' assigned to ' + label : who + ' unassigned from ' + label,
            flag ? 'Could not assign ' + who : 'Could not unassign ' + who,
            function () { assigned = before; drawList(); drawFound(); });
        };

        var drawList = function () {
          fill(listSlot, C.table(['Name', 'Email', 'Resumes', 'Assigned', ''], assigned.map(function (a) {
            var g = a.g || { group_key: a.key, full_name: null, ids: [], profiles: 0 };
            return [a.g ? C.link(C.groupLink(g), C.nameOf(g.full_name)) : h('span', { class: 'muted', text: '(no profiles left)' }),
              g.email || '', String(g.resumes || 0), C.fmtTime(a.at),
              h('button', { type: 'button', class: 'ghost', text: 'Unassign', onclick: function () { assign(g, false); } })];
          }), 'No one assigned yet. Find people below.'));
        };

        var results = [], term = '', seq = 0;
        var drawFound = function () {
          fill(found, results.length ? C.table(['Name', 'Email', 'Profiles', 'Resumes', ''], results.map(function (g) {
            return [C.link(C.groupLink(g), C.nameOf(g.full_name)), g.email || '', String(g.profiles), String(g.resumes || 0),
              isAssigned(g.group_key) ? h('span', { class: 'muted', text: 'Assigned' })
                : h('button', { type: 'button', text: 'Assign', onclick: function () { assign(g, true); } })];
          })) : C.empty(term ? 'No one matches.' : 'Type a name or email to find people.'));
        };
        var search = C.searchBox('', 'Find a person by name or email', function (s) {
          var mine = ++seq;
          term = s;
          if (!s) { results = []; drawFound(); return; }
          var v = C.quote('*' + s + '*');
          C.get('profile_groups?select=group_key,full_name,email,ids,profiles,resumes&order=last_seen.desc&limit=20&or=' + encodeURIComponent('(full_name.ilike.' + v + ',email.ilike.' + v + ')'))
            .then(guard(function (rows) { if (mine === seq) { results = rows; drawFound(); } }), guard(function (e) { if (mine === seq) fill(found, C.errorBox(e)); }));
        });

        drawTop(); drawList(); drawFound();
        fill(slot, h('section', null,
          C.backLink('#/moderators', 'Moderators'),
          top,
          h('h2', { text: 'Assigned people' }),
          C.muted('Each person is one full name and email: every browser they use, now or later, is included.'),
          listSlot,
          h('h2', { text: 'Assign a person' }),
          h('div', { class: 'tools' }, search),
          found));
      }), guard(function (e) { fill(slot, C.errorBox(C.setupError(e))); }));
    });
  };

  /* --------------------------------- Moderators panel (person pages) --- */

  /* Which moderators can see a person, with controls to change it. key is
     the person's group key. */
  C.moderatorsPanel = function (key) {
    var box = h('div', { class: 'panel' }, h('h3', { text: 'Moderators' }), C.loading());
    Promise.all([
      C.get('assignments?group_key=eq.' + encodeURIComponent(key) + '&select=moderator_id'),
      C.get('moderators?status=neq.removed&select=user_id,name,email,status&order=created_at.asc')
    ]).then(function (r) {
      var assigned = {};
      r[0].forEach(function (a) { assigned[a.moderator_id] = true; });
      var mods = r[1];
      var change = function (m, flag) {
        if (flag) assigned[m.user_id] = true; else delete assigned[m.user_id];
        draw();
        C.background(function () { return C.rpc('rt_assign', { p_moderator_id: m.user_id, p_group_key: key, p_assigned: flag }); },
          flag ? 'Assigned to ' + modLabel(m) : 'Unassigned from ' + modLabel(m),
          flag ? 'Could not assign' : 'Could not unassign',
          function () { if (flag) delete assigned[m.user_id]; else assigned[m.user_id] = true; draw(); });
      };
      var draw = function () {
        var on = mods.filter(function (m) { return assigned[m.user_id]; });
        var off = mods.filter(function (m) { return !assigned[m.user_id]; });
        var pick = C.select([['', 'Choose a moderator…']].concat(off.map(function (m) { return [m.user_id, modLabel(m)]; })), '', null, 'Moderator to assign');
        box.textContent = '';
        append(box, [
          h('h3', { text: 'Moderators' }),
          on.length ? h('div', { class: 'chips' }, on.map(function (m) {
            return C.chip(modLabel(m), function () { change(m, false); }, 'Unassign');
          })) : C.muted('No moderator can see this person.'),
          !mods.length ? C.muted('No moderators yet: they sign up on the console\'s sign-in page, then you approve them under Moderators.')
            : off.length ? h('div', { class: 'tools' }, pick, h('button', {
              type: 'button', class: 'ghost', text: 'Assign',
              onclick: function () {
                var m = mods.filter(function (x) { return x.user_id === pick.value; })[0];
                if (m) change(m, true);
              }
            })) : null
        ]);
      };
      draw();
    }, function (e) {
      box.textContent = '';
      append(box, [h('h3', { text: 'Moderators' }), C.errorBox(C.setupError(e))]);
    });
    return box;
  };

  /* ------------------------------------------ moderator: My people --- */

  var peopleFilter = { q: '' };

  C.renderPeople = function () {
    C.view('#/people', function (slot, guard) {
      var body = h('div', null, C.loading());
      var load = function () {
        var q = 'mod_people?select=group_key,full_name,email,first_seen,resumes,last_resume&order=last_resume.desc.nullslast,first_seen.desc&limit=1000';
        if (peopleFilter.q) {
          var v = C.quote('*' + peopleFilter.q + '*');
          q += '&or=' + encodeURIComponent('(full_name.ilike.' + v + ',email.ilike.' + v + ')');
        }
        C.get(q).then(guard(function (rows) {
          fill(body, C.table(['Name', 'Email', 'Resumes', 'Last resume', 'First seen'], rows.map(function (p) {
            return [C.link('#/person/' + encodeURIComponent(p.group_key), C.nameOf(p.full_name)), p.email || '', String(p.resumes || 0),
              p.last_resume ? C.when(p.last_resume) : '', C.fmtTime(p.first_seen)];
          }), peopleFilter.q ? 'No one matches.' : 'No one is assigned to you yet. The admin chooses who you can see.'));
        }), guard(function (e) { fill(body, C.errorBox(e)); }));
      };
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'My people' })),
        C.muted('The people the admin assigned to you: one row per full name and email, from any browser.'),
        h('div', { class: 'tools' }, C.searchBox(peopleFilter.q, 'Search name or email', function (v) { peopleFilter.q = v; load(); })),
        body));
      load();
    });
  };

  /* ---------------------------------------- moderator: one person --- */

  C.renderPerson = function (key) {
    C.view('#/people', function (slot, guard) {
      var k = 'eq.' + encodeURIComponent(key);
      var linkedSlot = h('div', null, C.loading());
      Promise.all([
        C.get('mod_people?group_key=' + k + '&select=group_key,full_name,email,ids,first_seen,resumes,last_resume'),
        C.get('mod_profiles?group_key=' + k + '&select=id,full_name,email,data,data_updated_at,first_seen&order=data_updated_at.desc.nullslast,first_seen.desc'),
        C.get('mod_profile_names?group_key=' + k + '&select=full_name,seen_at&order=seen_at.asc'),
        C.recentQuery('mod_generations', 'group_key=' + k, 'id,company,role,created_at,generated_at')
      ]).then(guard(function (r) {
        var p = r[0][0];
        if (!p) { C.notFound(slot, 'This person is not assigned to you, or no longer exists.', '#/people', 'My people'); return; }
        var profiles = r[1], latest = profiles[0], res = r[3];
        var total = res.total == null ? res.rows.length : res.total;
        var all = h('button', {
          type: 'button', class: 'ghost', text: 'Download all resumes (JSON)',
          onclick: function () {
            all.disabled = true; all.textContent = 'Preparing…';
            C.get('mod_generations?group_key=' + k + '&select=id,company,role,created_at,generated_at,resume&order=created_at.desc&limit=1000')
              .then(function (rows) {
                C.saveFile(JSON.stringify(rows.map(function (g) {
                  return { company: g.company, role: g.role, generated: C.madeAt(g), resume: g.resume };
                }), null, 2), 'resumes-' + C.safeFile(p.full_name, 'person') + '.json');
              }, function (e) { C.toast('Could not download: ' + ((e && e.message) || e), 'bad'); })
              .then(function () { all.disabled = false; all.textContent = 'Download all resumes (JSON)'; });
          }
        });
        fill(slot, h('section', null,
          C.backLink('#/people', 'My people'),
          h('div', { class: 'head' }, h('h1', { text: C.nameOf(p.full_name) })),
          C.facts([
            ['Email', p.email || ''],
            ['Resumes', String(total)],
            ['First seen', C.fmtTime(p.first_seen)],
            p.last_resume ? ['Last resume', h('span', null, C.fmtTime(p.last_resume) + ' (', C.when(p.last_resume), ')')] : null
          ]),
          C.detailsSection(latest, profiles.length > 1 ? 'the latest of ' + profiles.length + ' browsers' : null),
          C.nameHistory(r[2]),
          C.recentResumes({
            rows: res.rows, total: total,
            person: { label: C.nameOf(p.full_name), ids: p.ids || profiles.map(function (x) { return x.id; }) },
            columns: ['Time', 'Company', 'Role'],
            cell: function (g) { return [C.link('#/g/' + g.id, C.fmtTime(C.madeAt(g))), g.company || '', g.role || '']; }
          }),
          total ? h('div', { class: 'tools' }, all) : null,
          h('h2', { text: 'Linked profiles' }),
          C.muted('Other people seen on the same browser or network as this person. You can open only the ones assigned to you.'),
          linkedSlot));
        loadModLinked(key, linkedSlot, guard);
      }), guard(function (e) { fill(slot, C.errorBox(e)); }));
    });
  };

  /* Linked people, from rt_mod_linked: names and how they are linked only;
     a link only for people assigned to this moderator. */
  function loadModLinked(key, slot, guard) {
    C.rpc('rt_mod_linked', { p_group_key: key }).then(guard(function (rows) {
      fill(slot, C.table(['Name', 'Linked by'], (rows || []).map(function (l) {
        var how = [l.same_browser ? 'Same browser' : null, l.same_network ? 'Same network' : null].filter(Boolean).join(', ');
        return [C.nameCell(l.full_name, l.assigned && l.group_key ? '#/person/' + encodeURIComponent(l.group_key) : null, l.assigned ? null : 'Not assigned to you'), how];
      }), 'No other people share this person\'s browser or network.'));
    }), guard(function (e) { fill(slot, C.errorBox(C.setupError(e))); }));
  }
})(window.RTConsole = window.RTConsole || {});
