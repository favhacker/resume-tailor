/* Resume Tailor console - Generations
 *
 * The Generations list (filters, sort, endless scrolling) and the page of one
 * resume. Both serve the admin and moderators: a moderator's list comes from
 * mod_generations (only their people) and offers only the filters that don't
 * reveal IPs, browsers or block status.
 */
(function (C) {
  'use strict';

  var h = C.h, fill = C.fill;

  /* ---------------------------------------------------------- filters --- */

  /* Filters, kept while moving between pages. Text filters match anywhere in
     the value, ignoring case; IP address matches from the start, so
     "203.0.113" finds the whole block. person: { label, ids } limits the list
     to one person's profiles (set by "See all" on a profile or person page). */
  var DEFAULTS = {
    q: '', company: '', role: '', name: '', email: '', ip: '', text: '',
    browser: '', os: '', when: 'any', from: '', to: '',
    whileBlocked: 'all', profileNow: 'all', late: 'all', sort: 'newest', open: false, person: null
  };
  var PAGE = 50;

  C.genDefaults = function () { return C.merge(DEFAULTS, {}); };
  C.genFilter = C.genDefaults();

  /* True once the database turns out to predate the generation_list view: the
     admin's page then reads the plain table with the filters that allows. */
  var viewMissing = false;

  /* Who may use a filter. caps = { view: the joined view is available,
     admin: signed in as the admin }. A moderator gets ANY and VIEW only. */
  var ANY = 0, VIEW = 1, ADMIN_VIEW = 2, ADMIN = 3;
  function can(level, caps) {
    if (level === VIEW) return caps.view;
    if (level === ADMIN_VIEW) return caps.view && caps.admin;
    if (level === ADMIN) return caps.admin;
    return true;
  }

  //        key        label              column        match       who
  var TEXT = [
    ['company', 'Company',         'company',     'contains', ANY],
    ['role',    'Role',            'role',        'contains', ANY],
    ['name',    'Name',            'full_name',   'contains', VIEW],
    ['email',   'Email',           'email',       'contains', VIEW],
    ['ip',      'IP address',      'ip',          'starts',   ADMIN_VIEW],
    ['text',    'Resume contains', 'resume_text', 'contains', VIEW]
  ];
  var BROWSERS = [['', 'Any browser'], ['Chrome', 'Chrome'], ['Edge', 'Edge'], ['Firefox', 'Firefox'], ['Safari', 'Safari'], ['Opera', 'Opera'], ['Other', 'Other']];
  var OSES = [['', 'Any device'], ['Windows', 'Windows'], ['macOS', 'macOS'], ['iOS', 'iOS'], ['Android', 'Android'], ['Linux', 'Linux'], ['ChromeOS', 'ChromeOS'], ['Other', 'Other']];
  var WHEN = [['any', 'Any time'], ['24h', 'Last 24 hours'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['month', 'This month'], ['custom', 'Choose dates']];
  var SORT = [['newest', 'Newest'], ['oldest', 'Oldest']];
  var YES_NO = [['all', 'All'], ['yes', 'Yes'], ['no', 'No']];
  var NOW_STATUS = [['all', 'All'], ['allowed', 'Allowed'], ['blocked', 'Blocked']];

  function labelOf(options, v) {
    for (var i = 0; i < options.length; i++) if (options[i][0] === v) return options[i][1];
    return v;
  }

  /* The time range a filter asks for: { from, to } as Dates, either may be
     missing. Chosen dates are whole days in local time, "to" included. */
  function range(f) {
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
  function query(f, caps) {
    var p = [];
    if (f.q) {
      var v = C.quote('*' + f.q + '*');
      var cols = caps.view ? ['company', 'role', 'full_name', 'email'] : ['company', 'role'];
      p.push('or=' + encodeURIComponent('(' + cols.map(function (c) { return c + '.ilike.' + v; }).join(',') + ')'));
    }
    if (f.person && f.person.ids && f.person.ids.length) p.push('profile_id=' + C.inList(f.person.ids));
    TEXT.forEach(function (t) {
      var val = f[t[0]];
      if (!val || !can(t[4], caps)) return;
      p.push(t[2] + '=ilike.' + encodeURIComponent(t[3] === 'starts' ? val + '*' : '*' + val + '*'));
    });
    var full = can(ADMIN_VIEW, caps);
    if (full && f.browser) p.push('browser=eq.' + encodeURIComponent(f.browser));
    if (full && f.os) p.push('os=eq.' + encodeURIComponent(f.os));
    var r = range(f), col = caps.view ? 'made_at' : 'created_at';
    if (r.from) p.push(col + '=gte.' + encodeURIComponent(r.from.toISOString()));
    if (r.to) p.push(col + '=lt.' + encodeURIComponent(r.to.toISOString()));
    if (caps.admin && f.whileBlocked !== 'all') p.push('profile_blocked=is.' + (f.whileBlocked === 'yes'));
    if (full && f.profileNow !== 'all') p.push('profile_now_blocked=is.' + (f.profileNow === 'blocked'));
    if (full && f.late !== 'all') p.push('late=is.' + (f.late === 'yes'));
    return p.join('&');
  }

  /* Filters that are on, as [label, clear] pairs (shown as chips). */
  function active(f, caps) {
    var out = [];
    var full = can(ADMIN_VIEW, caps);
    if (f.person) out.push(['Person: ' + f.person.label, function () { f.person = null; }]);
    TEXT.forEach(function (t) {
      if (f[t[0]] && can(t[4], caps)) out.push([t[1] + ': ' + f[t[0]], function () { f[t[0]] = ''; }]);
    });
    if (full && f.browser) out.push(['Browser: ' + f.browser, function () { f.browser = ''; }]);
    if (full && f.os) out.push(['Device: ' + f.os, function () { f.os = ''; }]);
    if (f.when === 'custom') {
      if (f.from || f.to) {
        out.push([f.from && f.to ? (f.from === f.to ? 'On ' + f.from : f.from + ' to ' + f.to) : f.from ? 'From ' + f.from : 'Until ' + f.to,
          function () { f.when = 'any'; f.from = ''; f.to = ''; }]);
      }
    } else if (f.when !== 'any') {
      out.push([labelOf(WHEN, f.when), function () { f.when = 'any'; }]);
    }
    if (caps.admin && f.whileBlocked !== 'all') out.push([f.whileBlocked === 'yes' ? 'Made while blocked' : 'Not made while blocked', function () { f.whileBlocked = 'all'; }]);
    if (full && f.profileNow !== 'all') out.push(['Profile now ' + f.profileNow, function () { f.profileNow = 'all'; }]);
    if (full && f.late !== 'all') out.push([f.late === 'yes' ? 'Sent late' : 'Not sent late', function () { f.late = 'all'; }]);
    return out;
  }

  /* Opens Generations showing only `person`'s resumes ({ label, ids }). */
  C.showResumesOf = function (person) {
    var keep = C.genFilter;
    C.genFilter = C.genDefaults();
    C.genFilter.sort = keep.sort;
    C.genFilter.open = keep.open;
    C.genFilter.person = person;
    if (location.hash === '#/generations') C.route(); else location.hash = '#/generations';
  };

  /* ------------------------------------------------------------- list --- */

  C.renderGenerations = function () {
    C.view('#/generations', function (slot, guard) {
      var f = C.genFilter;
      var mod = C.state.role === 'moderator';
      var caps = { view: mod || !viewMissing, admin: !mod };
      var summary = h('span', { class: 'muted' });
      var chips = h('div', { class: 'chips' });

      /* ---- controls */

      var changed = function () { drawChips(); list.reset(); };
      var textBox = function (key, placeholder) {
        return C.searchBox(f[key], placeholder || '', function (v) { f[key] = v; changed(); }, 'text');
      };
      var dateBox = function (key) {
        var el = h('input', { type: 'date', value: f[key] });
        el.addEventListener('change', function () { f[key] = el.value; changed(); });
        return el;
      };
      /* A control for `level`: left out for a moderator who may not use it,
         greyed out for the admin when the database needs updating first. */
      var gate = function (level, node) {
        if (mod && !can(level, caps)) return null;
        if (can(level, caps)) return node;
        [].forEach.call(node.querySelectorAll('input, select, button'), function (c) { c.disabled = true; });
        node.classList.add('off');
        node.title = 'Needs the latest database setup';
        return node;
      };
      var seg = function (label, options, key) {
        return C.field(label, C.segmented(label, options, function () { return f[key]; }, function (v) { f[key] = v; changed(); }));
      };

      var searchLabel = caps.view ? 'Search company, role, name or email' : 'Search company or role';
      var search = C.searchBox(f.q, searchLabel, function (v) { f.q = v; changed(); });

      var fromField = C.field('From', dateBox('from'));
      var toField = C.field('To', dateBox('to'));
      var showDates = function () { fromField.hidden = toField.hidden = f.when !== 'custom'; };
      showDates();

      var panel = h('div', { class: 'filters', id: 'gen-filters', hidden: !f.open },
        TEXT.map(function (t) {
          return gate(t[4], C.field(t[1], textBox(t[0], t[0] === 'ip' ? 'Starts with…' : '')));
        }),
        gate(ADMIN_VIEW, C.field('Browser', C.select(BROWSERS, f.browser, function (v) { f.browser = v; changed(); }))),
        gate(ADMIN_VIEW, C.field('Device', C.select(OSES, f.os, function (v) { f.os = v; changed(); }))),
        C.field('When made', C.select(WHEN, f.when, function (v) { f.when = v; showDates(); changed(); })),
        fromField, toField,
        gate(ADMIN, seg('Made while blocked', YES_NO, 'whileBlocked')),
        gate(ADMIN_VIEW, seg('Profile now', NOW_STATUS, 'profileNow')),
        gate(ADMIN_VIEW, seg('Sent late', YES_NO, 'late')),
        caps.view ? null : h('p', { class: 'note', text: 'Name, email, IP address, browser, device, resume text, profile status and late filters need the latest database setup. Re-run supabase/setup.sql in the Supabase SQL Editor to turn them on.' }));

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
          C.genFilter = C.genDefaults();
          C.genFilter.sort = keep.sort;
          C.genFilter.open = keep.open;
          C.renderGenerations();
        }
      });

      var drawChips = function () {
        var on = active(f, caps);
        var panelOn = on.filter(function (a) { return a[0].indexOf('Person: ') !== 0; }).length;
        toggle.textContent = panelOn ? 'Filters (' + panelOn + ')' : 'Filters';
        clearAll.hidden = !on.length && !f.q;
        chips.textContent = '';
        C.append(chips, on.map(function (a) {
          return C.chip(a[0], function () { a[1](); C.renderGenerations(); });
        }));
      };

      /* ---- rows */

      var columns, row, source;
      if (mod) {
        source = 'mod_generations?select=id,created_at,generated_at,company,role,profile_id,group_key,full_name';
        columns = ['Time', 'Name', 'Company', 'Role'];
        row = function (r) {
          return [C.link('#/g/' + r.id, C.fmtTime(C.madeAt(r))), C.link('#/person/' + encodeURIComponent(r.group_key), C.nameOf(r.full_name)),
            r.company || '', r.role || ''];
        };
      } else {
        source = caps.view
          ? 'generation_list?select=id,created_at,generated_at,company,role,profile_blocked,profile_id,full_name,ip,browser,os'
          : 'generations?select=id,created_at,generated_at,company,role,profile_blocked,profile_id,profiles(full_name)';
        columns = caps.view ? ['Time', 'Name', 'Company', 'Role', 'IP address', 'Browser', ''] : ['Time', 'Name', 'Company', 'Role', ''];
        row = function (r) {
          var cells = [C.link('#/g/' + r.id, C.fmtTime(C.madeAt(r))),
            C.link('#/p/' + r.profile_id, C.nameOf(caps.view ? r.full_name : r.profiles && r.profiles.full_name)),
            r.company || '', r.role || ''];
          if (caps.view) cells.push(r.ip || '', r.browser ? r.browser + (r.os ? ' · ' + r.os : '') : '');
          cells.push(C.resumeFlags(r));
          return cells;
        };
      }

      var list = C.pagedTable({
        columns: columns,
        row: row,
        pageSize: PAGE,
        guard: guard,
        noun: ['resume', 'resumes'],
        keep: function (rows) { return C.visible(rows, 'profile_id', 'id'); },
        fetch: function (last) {
          /* Pages continue from the last row shown (created_at, then id), not
             from a row count, so resumes arriving or deleted meanwhile never
             shift the list into duplicates or gaps. */
          var asc = f.sort === 'oldest', dir = asc ? 'asc' : 'desc', op = asc ? 'gt' : 'lt';
          var q = source + '&order=created_at.' + dir + ',id.' + dir + '&limit=' + PAGE;
          var filters = query(f, caps);
          if (filters) q += '&' + filters;
          if (!last) return C.getCounted(q);
          var at = C.quote(last.created_at);
          q += '&and=' + encodeURIComponent('(or(created_at.' + op + '.' + at + ',and(created_at.eq.' + at + ',id.' + op + '.' + last.id + ')))');
          return C.get(q).then(function (rows) { return { rows: rows, total: null }; });
        },
        empty: function () {
          return f.q || active(f, caps).length ? 'No resumes match.' : mod ? 'No resumes from your people yet.' : 'No resumes generated yet.';
        },
        onTotal: function (total) {
          if (total == null) { summary.textContent = ''; return; }
          var filtered = f.q || active(f, caps).length;
          summary.textContent = total + (total === 1 ? ' resume' : ' resumes') + (filtered ? ' match' + (total === 1 ? 'es' : '') : '');
        },
        onError: function (e, first) {
          // The database predates the view: switch to the plain table.
          if (!mod && caps.view && first && C.isMissing(e)) {
            viewMissing = true;
            C.renderGenerations();
            return true;
          }
          return false;
        }
      });

      drawChips();
      fill(slot, h('section', null,
        h('div', { class: 'head' }, h('h1', { text: 'Generations' }), summary),
        mod ? C.muted('Resumes generated by the people assigned to you.') : null,
        h('div', { class: 'tools' }, search,
          C.segmented('Sort', SORT, function () { return f.sort; }, function (v) { f.sort = v; list.reset(); }),
          toggle, clearAll),
        panel,
        chips,
        list.body,
        list.more));
      list.reset();
    });
  };

  /* "While blocked" and "Sent late" badges for one resume (admin only). */
  C.resumeFlags = function (r) {
    return h('span', { class: 'flags' },
      r.profile_blocked ? C.badge('While blocked', 'bad') : null,
      C.lateBy(r) ? C.badge('Sent late', 'late') : null);
  };

  /* ------------------------------------------------------- one resume --- */

  /* The page of one resume, for admin and moderator alike.
     o: { owner: [label, href, name] - who made it,
          badges: nodes beside the title, facts: extra [label, value] pairs,
          actions: extra buttons } */
  C.resumePage = function (slot, g, o) {
    var text = JSON.stringify(g.resume, null, 2);
    var name = o.owner[2];
    fill(slot, h('section', null,
      C.backLink('#/generations', 'Generations'),
      h('div', { class: 'head' }, h('h1', { text: (g.company || 'Unknown company') + (g.role ? ' · ' + g.role : '') }), o.badges || null),
      C.facts([
        [o.owner[0], C.link(o.owner[1], name)],
        ['Company', g.company || ''],
        ['Role', g.role || ''],
        ['Generated', C.fmtTime(C.madeAt(g))]
      ].concat(o.facts || [])),
      h('div', { class: 'tools' },
        C.downloadButton('Download JSON', function () { return text; },
          'resume-' + C.safeFile(name, 'profile') + '-' + C.safeFile(g.company, 'company') + '-' + String(C.madeAt(g)).slice(0, 10) + '.json'),
        C.copyButton(text),
        o.actions || null),
      h('pre', { class: 'json', text: text })));
  };

  /* Admin: any resume, with Delete. */
  C.renderGeneration = function (id) {
    C.view('#/generations', function (slot, guard) {
      C.get('generations?id=eq.' + encodeURIComponent(id) + '&select=*,profiles(full_name)').then(guard(function (rows) {
        var g = rows && rows[0];
        var del = C.pending.del;
        if (!g || del.g[g.id] || del.p[g.profile_id]) { C.notFound(slot, 'Resume not found. It may have been deleted.', '#/generations', 'Generations'); return; }
        C.resumePage(slot, g, {
          owner: ['Profile', '#/p/' + g.profile_id, C.nameOf(g.profiles && g.profiles.full_name)],
          badges: g.profile_blocked ? C.badge('While blocked', 'bad') : null,
          facts: [C.lateBy(g) ? ['Received', C.fmtTime(g.created_at) + ' (sent late - the browser was offline or waiting)'] : null],
          actions: h('button', {
            type: 'button', class: 'danger', text: 'Delete',
            onclick: function () {
              if (!confirm('Delete this resume record? This cannot be undone.')) return;
              var back = '#/p/' + g.profile_id;
              del.g[g.id] = true;
              location.hash = back;
              C.background(function () { return C.del('generations?id=eq.' + encodeURIComponent(g.id)); },
                'Resume record deleted', 'Could not delete the resume record',
                function () { delete del.g[g.id]; if (location.hash === back || location.hash === '#/generations') C.route(); },
                function () { delete del.g[g.id]; });
            }
          })
        });
      }), guard(function (e) { fill(slot, C.errorBox(e)); }));
    });
  };

  /* Moderator: a resume of one of their people, read-only. */
  C.renderModGeneration = function (id) {
    C.view('#/generations', function (slot, guard) {
      C.get('mod_generations?id=eq.' + encodeURIComponent(id) + '&select=id,group_key,full_name,company,role,created_at,generated_at,resume').then(guard(function (rows) {
        var g = rows && rows[0];
        if (!g) { C.notFound(slot, 'Resume not found, or its person is not assigned to you.', '#/generations', 'Generations'); return; }
        C.resumePage(slot, g, { owner: ['Person', '#/person/' + encodeURIComponent(g.group_key), C.nameOf(g.full_name)] });
      }), guard(function (e) { fill(slot, C.errorBox(e)); }));
    });
  };
})(window.RTConsole = window.RTConsole || {});
