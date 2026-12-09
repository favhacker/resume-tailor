/* Resume Tailor console - reusable components
 *
 * Small building blocks used by every page: badges, tables, facts lists,
 * search boxes, segmented buttons, filter chips, the page shell, the
 * endlessly scrolled table, the "recent resumes" section, JSON buttons and the
 * Profile page details. None of them fetch on their own except pagedTable,
 * which calls the fetch function it is given.
 */
(function (C) {
  'use strict';

  var h = C.h, fill = C.fill, append = C.append;

  /* How many resumes a profile or person page lists before pointing to the
     Generations page for the rest. */
  C.RECENT = 30;

  /* ----------------------------------------------------------- basics --- */

  C.badge = function (text, kind) { return h('span', { class: 'badge ' + (kind || ''), text: text }); };

  C.status = function (blocked) { return blocked ? C.badge('Blocked', 'bad') : C.badge('Allowed', 'ok'); };

  C.link = function (href, text) { return h('a', { href: href, text: text }); };

  /* "5m ago", with the exact time on hover. */
  C.when = function (iso) { return h('span', { title: C.fmtTime(iso), text: C.ago(iso) }); };

  /* Last-seen time with an Active badge when recent. */
  C.seen = function (iso) { return h('span', null, C.when(iso), C.isActive(iso) ? C.badge('Active', 'live') : null); };

  C.loading = function () { return h('p', { class: 'empty', text: 'Loading…' }); };

  C.errorBox = function (e) { return h('p', { class: 'error', role: 'alert', text: (e && e.message) || String(e) }); };

  C.empty = function (text) { return h('p', { class: 'empty', text: text }); };

  C.muted = function (text) { return h('p', { class: 'muted', text: text }); };

  C.backLink = function (href, label) { return C.link(href, '← ' + label); };

  C.notFound = function (slot, text, back, label) {
    fill(slot, h('section', null, C.empty(text), C.backLink(back, label)));
  };

  /* cols: header labels; rows: arrays of cells (text or nodes). */
  C.table = function (cols, rows, empty) {
    if (!rows.length) return C.empty(empty || 'Nothing here yet.');
    return h('div', { class: 'scroll' },
      h('table', null,
        h('thead', null, h('tr', null, cols.map(function (c) { return h('th', { text: c }); }))),
        h('tbody', null, rows.map(C.tableRow))));
  };

  C.tableRow = function (cells) {
    return h('tr', null, cells.map(function (cell) { return h('td', null, cell); }));
  };

  /* A definition list. pairs: [label, value] - value is text or a node; a
     pair that is null, or whose value is null/'' is left out. */
  C.facts = function (pairs) {
    var kids = [];
    pairs.forEach(function (p) {
      if (!p || p[1] == null || p[1] === '') return;
      kids.push(h('dt', { text: p[0] }), typeof p[1] === 'object' ? h('dd', null, p[1]) : h('dd', { text: String(p[1]) }));
    });
    return kids.length ? h('dl', { class: 'facts' }, kids) : null;
  };

  /* A section heading, with an optional small note beside it. */
  C.heading = function (text, note) {
    return h('h2', null, text, note ? h('span', { class: 'h2-note', text: note }) : null);
  };

  /* A name that is a link when `href` is given, plain text otherwise, with an
     optional muted note after it (e.g. "not assigned to you"). */
  C.nameCell = function (name, href, note) {
    return h('span', null, href ? C.link(href, C.nameOf(name)) : h('span', { text: C.nameOf(name) }),
      note ? h('span', { class: 'badge late inline', text: note }) : null);
  };

  /* -------------------------------------------------------- controls --- */

  /* A search box that calls onChange(trimmed value) after typing pauses. */
  C.searchBox = function (value, placeholder, onChange, type) {
    var el = h('input', { type: type || 'search', value: value || '', placeholder: placeholder, 'aria-label': placeholder, autocomplete: 'off' });
    var t = null;
    el.addEventListener('input', function () {
      clearTimeout(t);
      t = setTimeout(function () { onChange(el.value.trim()); }, 300);
    });
    return el;
  };

  /* A row of toggle buttons. options: [[value, label]...]; current() gives
     the selected value; onPick(value) is called on a click. */
  C.segmented = function (label, options, current, onPick) {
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
  };

  /* A labelled form field. */
  var fieldSeq = 0;
  C.field = function (label, control) {
    if (control.tagName === 'INPUT' || control.tagName === 'SELECT') {
      control.id = 'f' + (++fieldSeq);
      return h('div', { class: 'field' }, h('label', { for: control.id, text: label }), control);
    }
    return h('div', { class: 'field' }, h('span', { class: 'field-label', text: label }), control);
  };

  /* A select. options: [[value, label]...]. */
  C.select = function (options, value, onChange, label) {
    var el = h('select', label ? { 'aria-label': label } : null, options.map(function (o) { return h('option', { value: o[0], text: o[1] }); }));
    el.value = value;
    if (onChange) el.addEventListener('change', function () { onChange(el.value); });
    return el;
  };

  /* A removable chip: clicking it calls onRemove. */
  C.chip = function (label, onRemove, verb) {
    return h('button', {
      type: 'button', class: 'chip', title: verb || 'Remove this filter', 'aria-label': (verb || 'Remove filter') + ': ' + label,
      onclick: onRemove
    }, label, h('span', { 'aria-hidden': 'true', text: ' ×' }));
  };

  /* ------------------------------------------------------------ shell --- */

  var TABS = {
    admin: [['#/active', 'Active now'], ['#/profiles', 'Profiles'], ['#/generations', 'Generations'], ['#/moderators', 'Moderators']],
    moderator: [['#/people', 'My people'], ['#/generations', 'Generations']]
  };

  C.shell = function (current, content) {
    var role = C.state.role;
    return h('div', { class: 'shell' },
      h('header', { class: 'top' },
        h('strong', { class: 'brand' }, 'Console', role === 'moderator' ? h('span', { class: 'role-tag', text: 'Moderator' }) : null),
        h('nav', null, (TABS[role] || []).map(function (t) {
          return h('a', { href: t[0], class: current === t[0] ? 'on' : '', text: t[1] });
        })),
        h('button', { class: 'ghost', type: 'button', text: 'Sign out', onclick: function () { C.signOut(); } })),
      h('main', null, content));
  };

  /* Renders a page inside the shell. build(slot, guard): fill `slot`; wrap
     async callbacks in guard() so results arriving after the user moved to
     another page are dropped. */
  C.view = function (current, build) {
    C.clearTimers();
    var seq = ++C.state.renderSeq;
    var slot = h('div', null, C.loading());
    C.mount(C.shell(current, slot));
    var guard = function (fn) { return function (x) { if (seq === C.state.renderSeq) return fn(x); }; };
    build(slot, guard);
  };

  /* ------------------------------------------------------------- JSON --- */

  C.copyButton = function (text) {
    var btn = h('button', {
      type: 'button', class: 'ghost', text: 'Copy JSON',
      onclick: function () {
        navigator.clipboard.writeText(text).then(function () { btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = 'Copy JSON'; }, 1500); },
          function () { C.toast('Copy failed - select the text below instead.', 'bad'); });
      }
    });
    return btn;
  };

  C.downloadButton = function (label, getText, fileName, ghost) {
    return h('button', { type: 'button', class: ghost ? 'ghost' : null, text: label, onclick: function () { C.saveFile(getText(), fileName); } });
  };

  /* --------------------------------------------- endlessly scrolled table --- */

  /* A table that loads a page at a time as it is scrolled to the end.
     o: {
       columns: header labels,
       row(r): cells for one row,
       fetch(last): Promise of { rows, total } - the page after row `last`
         (null for the first page; total only needed for the first),
       pageSize, guard (from view), noun: ['resume', 'resumes'],
       keep(rows): rows to show (e.g. minus ones being deleted),
       empty(): text when there is nothing,
       onTotal(total), onError(e, first): return true when handled
     }
     Returns { body, more, reset }: put body and more on the page, call
     reset() to (re)load from the top. */
  C.pagedTable = function (o) {
    var body = h('div', null, C.loading());
    var more = h('div', { class: 'more' });
    var noun = o.noun || ['item', 'items'];
    var list = null, seq = 0, observer = null;

    var footer = function () {
      more.textContent = '';
      if (!list) return;
      if (list.error) {
        append(more, [h('span', { class: 'error', role: 'alert', text: list.error }),
          h('button', { type: 'button', class: 'ghost', text: 'Try again', onclick: function () { list.error = null; page(); } })]);
      } else if (list.busy && list.count) {
        append(more, [h('span', { class: 'muted', text: 'Loading more…' })]);
      } else if (list.done) {
        if (list.count) append(more, [h('span', { class: 'muted', text: list.count === 1 ? '1 ' + noun[0] + ' shown. That is all.' : 'All ' + list.count + ' ' + noun[1] + ' shown.' })]);
      } else if (list.count) {
        append(more, [h('span', { class: 'muted', text: list.count + (list.total != null ? ' of ' + list.total : '') + ' shown' }),
          h('button', { type: 'button', class: 'ghost', text: 'Load more', onclick: function () { page(); } })]);
      }
    };

    /* Observing again makes the browser report at once, so a page that still
       leaves the end in view loads the next one without a scroll. */
    var watch = function () {
      if (!observer || !list || list.done) return;
      observer.unobserve(more);
      observer.observe(more);
    };

    var page = function () {
      var l = list;
      if (!l || l.busy || l.done || l.error) return;
      l.busy = true;
      footer();
      var first = !l.last;
      o.fetch(l.last).then(o.guard(function (res) {
        if (l.seq !== seq) return;   // reset meanwhile
        l.busy = false;
        var rows = res.rows || [];
        if (first) { l.total = res.total; if (o.onTotal) o.onTotal(res.total); }
        if (rows.length) l.last = rows[rows.length - 1];
        if (rows.length < o.pageSize) l.done = true;
        var shown = (o.keep ? o.keep(rows) : rows).filter(function (r) {
          if (l.seen[r.id]) return false;
          l.seen[r.id] = true;
          return true;
        });
        if (!l.tbody) {
          if (!shown.length && l.done) {
            fill(body, C.empty(o.empty()));
          } else {
            l.tbody = h('tbody');
            fill(body, h('div', { class: 'scroll' }, h('table', null,
              h('thead', null, h('tr', null, o.columns.map(function (c) { return h('th', { text: c }); }))),
              l.tbody)));
          }
        }
        if (l.tbody) append(l.tbody, shown.map(function (r) { return C.tableRow(o.row(r)); }));
        l.count += shown.length;
        footer();
        watch();
        // Every row of this page was hidden (being deleted): keep going.
        if (!l.tbody && !l.done) page();
      }), o.guard(function (e) {
        if (l.seq !== seq) return;
        l.busy = false;
        if (o.onError && o.onError(e, first)) return;
        if (!l.tbody) { fill(body, C.errorBox(e)); l.done = true; return; }
        l.error = 'Could not load more: ' + ((e && e.message) || e);
        footer();
      }));
    };

    if (typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(function (entries) {
        if (!more.isConnected) { observer.disconnect(); return; }
        if (entries.some(function (e) { return e.isIntersecting; })) page();
      }, { rootMargin: '0px 0px 600px 0px' });
    }

    return {
      body: body,
      more: more,
      reset: function () {
        list = { tbody: null, seen: {}, count: 0, total: null, last: null, done: false, busy: false, error: null, seq: ++seq };
        if (o.onTotal) o.onTotal(null);
        fill(body, C.loading());
        more.textContent = '';
        page();
      }
    };
  };

  /* ------------------------------------------------- recent resumes --- */

  /* The resumes section of a profile or person page: the C.RECENT most
     recent, and - when there are more - a link to all of them on the
     Generations page, filtered to this person.
     o: { rows (newest first, at most C.RECENT), total, columns, cell(g),
          person: { label, ids } } */
  C.recentResumes = function (o) {
    var total = o.total == null ? o.rows.length : o.total;
    var more = total > o.rows.length;
    return h('div', { class: 'recent' },
      C.heading('Generated resumes (' + total + ')', more ? 'the ' + o.rows.length + ' most recent' : null),
      C.table(o.columns, o.rows.map(o.cell), 'No resumes generated yet.'),
      more ? h('p', { class: 'see-all' },
        h('a', {
          href: '#/generations', text: 'See all ' + total + ' resumes in Generations →',
          onclick: function (e) { e.preventDefault(); C.showResumesOf(o.person); }
        })) : null);
  };

  /* Query for the C.RECENT most recent resumes, with the total count. */
  C.recentQuery = function (source, filter, select) {
    return C.getCounted(source + '?' + filter + '&select=' + select + '&order=created_at.desc,id.desc&limit=' + C.RECENT);
  };

  /* --------------------------------------------- Profile page details --- */

  /* Every field from the visitor's Profile page, as last saved. Plain text
     only: links are shown, not made clickable, since they come from visitors. */
  C.profileDetails = function (p) {
    var d = p.data;
    if (!d || typeof d !== 'object') {
      return C.empty('No profile details stored yet. They are sent the next time this profile is used.');
    }
    var text = function (v) { return v == null ? '' : String(v).trim(); };
    var list = function (v) { return Array.isArray(v) ? v.filter(function (x) { return x && typeof x === 'object'; }) : []; };
    var facts = function (pairs) { return C.facts(pairs.map(function (pr) { return [pr[0], text(pr[1])]; })); };
    var known = { fullName: 1, email: 1, phone: 1, location: 1, linkedIn: 1, gitHub: 1, website: 1, roleBasedJobTitle: 1, seniority: 1, jobTitle: 1, workExperiences: 1, educations: 1, certifications: 1 };
    var other = Object.keys(d).filter(function (k) { return !known[k] && d[k] !== '' && d[k] != null; });

    var work = list(d.workExperiences).filter(function (w) { return text(w.company) || text(w.jobTitle) || text(w.bulletPoints); });
    var edu = list(d.educations).filter(function (e) { return text(e.institution) || text(e.degreeMajor); });
    var certs = list(d.certifications).filter(function (c) { return text(c.institution) || text(c.certification); });

    return h('div', { class: 'details' },
      h('div', { class: 'panel' },
        h('h3', { text: 'Personal information' }),
        facts([['Full name', d.fullName], ['Email', d.email], ['Phone', d.phone], ['Location', d.location]]) || C.muted('Not filled in.'),
        h('h3', { text: 'Online presence' }),
        facts([['LinkedIn', d.linkedIn], ['GitHub', d.gitHub], ['Website', d.website]]) || C.muted('Not filled in.'),
        h('h3', { text: 'Job titles' }),
        facts([['Mode', d.roleBasedJobTitle ? 'Role-based (titles entered per job)' : 'From seniority level'], ['Seniority', d.seniority], ['Job title', d.jobTitle]]),
        other.length ? [h('h3', { text: 'Other fields' }), facts(other.map(function (k) { return [k, typeof d[k] === 'object' ? JSON.stringify(d[k]) : d[k]]; }))] : null),
      h('h3', { text: 'Work experience (' + work.length + ')' }),
      work.length ? work.map(function (w) {
        return h('div', { class: 'panel job' },
          h('div', { class: 'job-head' },
            h('strong', { text: text(w.company) || '(no company)' }),
            text(w.jobTitle) ? h('span', { text: ' · ' + text(w.jobTitle) }) : null),
          text(w.period) || text(w.location) ? C.muted([text(w.period), text(w.location)].filter(Boolean).join(' · ')) : null,
          text(w.bulletPoints) ? h('div', { class: 'bullets', text: text(w.bulletPoints) }) : null);
      }) : C.empty('None entered.'),
      h('h3', { text: 'Education (' + edu.length + ')' }),
      C.table(['Institution', 'Degree / major', 'Period'], edu.map(function (e) { return [text(e.institution), text(e.degreeMajor), text(e.period)]; }), 'None entered.'),
      h('h3', { text: 'Certifications (' + certs.length + ')' }),
      C.table(['Institution', 'Certification', 'Date'], certs.map(function (c) { return [text(c.institution), text(c.certification), text(c.date)]; }), 'None entered.'),
      h('div', { class: 'tools' },
        C.downloadButton('Download profile JSON', function () { return JSON.stringify(d, null, 2); },
          'profile-' + C.safeFile(d.fullName || p.full_name, 'profile') + '.json', true)));
  };

  /* "Profile details" heading plus the details of the latest saved profile. */
  C.detailsSection = function (p, note) {
    return [
      C.heading('Profile details', p && p.data_updated_at ? 'saved ' + C.fmtTime(p.data_updated_at) + (note ? ' · ' + note : '') : null),
      p ? C.profileDetails(p) : C.empty('No profile details stored yet.')
    ];
  };

  /* Name history: each name once, in the order first used. */
  C.nameHistory = function (rows) {
    var seen = {};
    var names = rows.filter(function (n) { if (seen[n.full_name]) return false; seen[n.full_name] = 1; return true; });
    return [h('h2', { text: 'Name history' }),
      C.table(['Full name', 'First used'], names.map(function (n) { return [n.full_name, C.fmtTime(n.seen_at)]; }), 'No name recorded.')];
  };
})(window.RTConsole = window.RTConsole || {});
