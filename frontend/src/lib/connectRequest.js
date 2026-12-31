/**
 * An AI assistant that wants to connect sends the user to /connect-app?req=...
 * The user may have to sign in first, which can leave the site (Google) and
 * always lands on the dashboard, so the request waits in this tab's
 * sessionStorage meanwhile.
 */
const KEY    = 'vp_connect_request';
const MAX_MS = 30 * 60 * 1000; // the server refuses it after 30 minutes too

function read() {
  try {
    const r = JSON.parse(sessionStorage.getItem(KEY));
    return r && Date.now() - r.at < MAX_MS ? r : null;
  } catch { return null; }
}

function write(r) {
  try { sessionStorage.setItem(KEY, JSON.stringify(r)); } catch { /* storage blocked */ }
}

/** Run once at page load, before anything redirects. Also cleans the address bar. */
export function captureConnectRequest() {
  if (window.location.pathname !== '/connect-app') return;
  const req = new URLSearchParams(window.location.search).get('req');
  if (!req) return;
  write({ req, at: Date.now(), shown: false });
  window.history.replaceState(null, '', '/connect-app');
}

/** True while a request has not reached its page yet, so nobody is sent there twice. */
export function connectRequestWaiting() {
  const r = read();
  return !!r && !r.shown;
}

/** The request for the page to show, marked as shown. */
export function openConnectRequest() {
  const r = read();
  if (r) write({ ...r, shown: true });
  return r?.req ?? null;
}

export function clearConnectRequest() {
  try { sessionStorage.removeItem(KEY); } catch { /* storage blocked */ }
}
