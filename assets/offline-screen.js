/* Resume Tailor - offline screen
 *
 * Embedded into the app bundle by embed-access.mjs, after tracker.js. Edit,
 * then run `node embed-access.mjs && node stamp-cache-version.mjs`.
 *
 * With requireOnline on (tracker.config.js) the app cannot be used offline at
 * all: this covers the whole page - every tab - with the splash image,
 * blurred, and a spinner, and makes the app underneath unreachable (inert:
 * no clicks, no typing) until the connection is back. It shows as soon as
 *   - the browser reports it is offline, or
 *   - a request to the server gets no answer, or
 *   - the server has not answered for offlineGraceMinutes.
 * While it is up, it asks the server again every 10 seconds; the moment an
 * answer arrives it fades away by itself. Styles are in theme.css (.rt-offline).
 *
 * The decision is RTTracker.offline(); the tracker announces changes with the
 * 'resume-tailor:connection' event, and this also re-checks every few seconds
 * because the lease can run out with nothing happening.
 */
(function () {
  'use strict';

  var EVENT = 'resume-tailor:connection';
  var RETRY_MS = 10000;
  var screen = null;
  var retryTimer = null;

  /* The background must not need the network - by the time this shows, there
     is none. So keep the image the boot screen already loaded (the element
     survives the boot screen being removed, decoded and ready), or start
     loading a copy now, while still online. */
  var image = null;
  function keepImage() {
    if (image) return;
    image = document.querySelector('#rt-boot img');
    if (!image) { image = new Image(); image.src = 'assets/splash.jpg'; }
  }
  function takeImage() {
    keepImage();
    // Still on show in the boot screen: leave that one in place, use a copy.
    var img = image.isConnected && document.getElementById('rt-boot') ? image.cloneNode() : image;
    img.className = 'rt-offline-bg';
    img.alt = '';
    return img;
  }

  function isOffline() {
    try { return !!(window.RTTracker && window.RTTracker.offline && window.RTTracker.offline()); } catch (e) { return false; }
  }

  // Static markup only - nothing here comes from the visitor or the server.
  function build() {
    var el = document.createElement('div');
    el.className = 'rt-offline';
    el.setAttribute('role', 'alert');
    el.innerHTML =
      '<div class="rt-offline-card">' +
        '<div class="rt-offline-spin" aria-hidden="true"></div>' +
        '<p class="rt-offline-title">You are offline</p>' +
        '<p class="rt-offline-text">Resume Tailor needs an internet connection. It will carry on as soon as you are back online.</p>' +
      '</div>';
    el.insertBefore(takeImage(), el.firstChild);
    return el;
  }

  function setInert(on) {
    var root = document.getElementById('root');
    if (!root) return;
    if (on) { root.setAttribute('inert', ''); root.setAttribute('aria-hidden', 'true'); }
    else { root.removeAttribute('inert'); root.removeAttribute('aria-hidden'); }
  }

  function retry() {
    try { if (window.RTTracker) (window.RTTracker.check || window.RTTracker.heartbeat)(); } catch (e) { /* ignore */ }
  }

  function update() {
    var off = isOffline();
    if (off && !screen) {
      if (!document.body) return;
      screen = build();
      document.body.appendChild(screen);
      setInert(true);
      var shown = screen;
      requestAnimationFrame(function () { requestAnimationFrame(function () { shown.classList.add('rt-offline-on'); }); });
      retryTimer = setInterval(retry, RETRY_MS);
    } else if (!off && screen) {
      var leaving = screen;
      screen = null;
      clearInterval(retryTimer);
      setInert(false);
      leaving.classList.remove('rt-offline-on');
      setTimeout(function () { if (leaving.parentNode) leaving.parentNode.removeChild(leaving); }, 400);
    }
  }

  keepImage();
  document.addEventListener(EVENT, update);
  window.addEventListener('online', update);
  window.addEventListener('offline', update);
  setInterval(update, 5000);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', update);
  else update();
})();
