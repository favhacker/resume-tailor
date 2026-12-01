/* Resume Tailor - activity tracking (Supabase)
 *
 * Read by assets/tracker.js, which is baked into the app bundle together with
 * the access guard (see embed-access.mjs), and by the admin console. After
 * editing, run:
 *
 *     node embed-access.mjs && node stamp-cache-version.mjs
 *
 * What is recorded, and nothing else:
 *   - each profile's id and full name, plus a row whenever the name changes
 *   - each open tab (session): IP address and browser, recorded by the server
 *   - each generated resume: target company, role, and the AI's JSON response
 *
 * The server decides whether a profile is blocked; blocked profiles lose the
 * Preview tab the same way a blocklisted name does.
 *
 * ENCRYPTED VALUES: the project url and the publishable key are stored
 * AES-256-GCM encrypted with `urlKey`. Make a new value with:
 *
 *     node encrypt-value.mjs "<url or key>"
 *
 * The key ships with the page, so this keeps the values out of the repo as
 * plain text and away from scrapers. It does not make them secret, and the
 * browser shows the decrypted url and key in devtools on every request. That
 * is fine for these two: the database rules decide what they can do.
 *
 * NEVER put the service_role / secret key here, encrypted or not.
 */
window.RT_TRACKER_CONFIG = {
  // Master switch. false sends nothing and leaves blocking to the name rules.
  enabled: true,

  // Console logging of what is sent. Leave false in production.
  log: false,

  /* AES-256-GCM key (base64url) for the two values below. Changing it means
     re-encrypting both with encrypt-value.mjs. */
  urlKey: '6r1N7XVrYnr5n01oCcvBhThBOlq7wiXhvlb0Bey2MW0',

  // Supabase project url and publishable key, encrypted with urlKey.
  encryptedUrl: 'N0SB1W48xGJ-X3XmvnqkzVeHXYgEkd1xfYqFJGGRaZ2rpXzihZKe_-l8LLAX8Ljv-kMfg2cfZswOMX_nQ9tdFsHyZMQ',
  encryptedKey: 'a5RncJ9aUX_S5bBDkCmYZl19l-QUBZuYZlkyWYtdvNECYx9GMAFZuIrCxmFu7U-mxG_hAGIYnEcvdmNRvUlA1djdlsoaHbNdysw',

  /* The admin console's folder, relative to the site root, encrypted with
     urlKey like the values above. Five quick clicks on the logo icon open it.
     Moving the console means re-encrypting its new folder name here. */
  encryptedConsolePath: 'ztkDv-Wp8DHnNS-b-SrciMXpr5BNDthqi_Os-G-cYSK_CgfezX6ljhMTSKpNA557Cw',

  /* Block offline use. A browser that cannot reach the server cannot hear
     that its profile was blocked, so with this on the whole app - every tab -
     is covered by the offline screen (assets/offline-screen.js) whenever:
       - the browser is offline, or
       - a request to the server gets no answer, or
       - the server has not answered for offlineGraceMinutes (a safety net
         for requests that silently stop).
     It clears by itself as soon as the server answers again. Preview also
     stays locked for a profile the server has not answered for within
     offlineGraceMinutes, which covers switching to another profile.

     Trade-off: if Supabase itself is down, nobody can use the app until it
     is back. Set requireOnline: false to allow offline use again. */
  requireOnline: true,
  offlineGraceMinutes: 3,

  /* How often an open tab reports that it is still open. The admin console
     treats a session as active when it reported within the last 2 minutes. */
  heartbeatSeconds: 60
};
