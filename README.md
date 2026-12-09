# Resume Tailor

A browser-based resume tailoring tool. The app runs client-side with no build
step. Activity is recorded in Supabase: each profile's full name (and its name
history), each open session's IP address and browser, and each generated
resume's company, role and JSON. See "Tracking and the admin console" below.

## Live site

Published with GitHub Pages from the `main` branch, root folder.

## Running locally

Because the app ships as an ES-module build and loads its PDF fonts with `fetch()`,
opening `index.html` directly from disk (`file://`) will not work — browsers block
both. Serve the folder over HTTP instead:

```sh
# Python
python -m http.server 8080

# or Node
npx serve .
```

Then open <http://localhost:8080/>.

## Contents

| Path                      | What it is                                             |
| ------------------------- | ------------------------------------------------------ |
| `index.html`              | App entry point                                        |
| `assets/`                 | Compiled JS/CSS bundles                                |
| `assets/access.config.js` | Who may generate resumes (hashed blocklist, name rule)  |
| `assets/tracker.config.js`| Supabase tracking settings (encrypted url + key)        |
| `assets/tracker.js`       | Sends sessions and generations to Supabase              |
| `console-*/`              | Unlisted admin console (sign-in required)               |
| `fonts/`                  | TTF files embedded into generated PDFs                  |
| `.nojekyll`               | Stops GitHub Pages from running Jekyll on the site      |
| `embed-access.mjs`        | Bakes the two configs + their runtimes into the bundle   |
| `hash-name.mjs`           | Turns a name into a blocklist entry                     |
| `encrypt-value.mjs`       | Encrypts a url or key for `tracker.config.js`          |
| `stamp-cache-version.mjs` | Refreshes the `?v=` cache markers in both index.html files |

## Changing who can generate resumes

`assets/access.config.js` and `assets/tracker.config.js` are the editable
sources, but they are **not served on their own** — they are compiled into the
app bundle so that blocking a request cannot switch the guard off. Editing them
through GitHub's web UI alone changes nothing on the live site.

```sh
node hash-name.mjs "Some Name"     # prints the blocklist entry to paste
# paste it into assets/access.config.js
node embed-access.mjs              # bake the configs into the bundle
node stamp-cache-version.mjs       # bust the browser cache
```

Then commit and push. `node hash-name.mjs --check "Some Name"` confirms a name
is matched before you deploy.

The guard fails closed: if the embedded block is ever stripped out, the gated
tabs stay hidden instead of opening up. It is a UI guard on the visitor's own
machine, though — it raises the cost of tampering, it is not a security
boundary.

## Tracking and the admin console

`assets/tracker.js` gives every profile a permanent id (stored in the profile,
so it survives renames and export/import) and calls two Supabase functions:

- `rt_heartbeat` when a tab opens and about once a minute while it stays open.
  The server records the IP address and browser, keeps the full-name history,
  and answers whether the profile is blocked.
- `rt_log_generations` after each generated resume: company, role and the AI's
  JSON response. It takes a list, so resumes made while offline are stored in
  the browser and all go up together in one request once it is back online.
  (A database without it gets one `rt_log_generation` call per resume.)

All of it runs in the background: the app never waits on the database. A
generated resume is written to an outbox in localStorage first and sent from
there, so it survives a closed tab or being offline, and carries a key so a
resend is stored once. Nothing is attempted while the browser is offline. In the admin console, block / unblock / delete update
the screen at once and are undone with a notice if the server refuses.

The visitor's key cannot read any table. Everything else is behind the admin
console in the `console-*` folder: active sessions, each profile's name history,
IP addresses and resumes (with JSON download), and per-profile block / unblock.
Only the one admin account configured inside Supabase can sign in to it; the
unlisted address is not what protects it.

Moderators create their own account with "Create one" on the console's sign-in
page. A new account sees nothing until the admin approves it under
**Moderators**, and then only the people (full name + email) the admin assigns
to it: their Profile page fields, name history and resumes, with JSON download.
No IP addresses, browsers or block status, and no block, delete or other
changes. The database enforces this (moderators read only the `mod_*` views).
For sign-ups to work, in Supabase under Authentication > Sign In / Providers >
Email, turn **Allow new users to sign up** on and **Confirm email** off.

The database itself is created by `supabase/setup.sql`, pasted into the
Supabase SQL Editor. Re-running it is safe and is how changes to it are applied. That file names the admin account, so it is kept out of
git (see `.gitignore`).

The Supabase url and publishable key are stored encrypted in
`assets/tracker.config.js`. To change one:

```sh
node encrypt-value.mjs "<url or key>"   # paste the output into tracker.config.js
node embed-access.mjs
node stamp-cache-version.mjs
```

Never put a `service_role` / secret key in the site, encrypted or not.
