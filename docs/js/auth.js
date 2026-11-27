// "Sign in with Google" via Google Identity Services (token model, browser only).
// Gives a short-lived (1h) access token. The token is kept in memory only.

const GIS_SRC = "https://accounts.google.com/gsi/client";
export const YT_SCOPE = "https://www.googleapis.com/auth/youtube.readonly";
export const ANALYTICS_SCOPE = "https://www.googleapis.com/auth/yt-analytics.readonly";

let loading = null;
let tokenClient = null;
let pending = null;      // {resolve, reject} for the current sign-in
let lastToken = null;
let tokenExpiry = 0;

/** The current sign-in token if it is still valid (tokens last ~1 hour), else null. */
export function currentToken() {
  return lastToken && Date.now() < tokenExpiry ? lastToken : null;
}

/** Load Google's script early: the sign-in popup must open directly from a click. */
export function preloadGoogle() {
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    if (googleReady()) return resolve();
    const s = document.createElement("script");
    s.src = GIS_SRC;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => { loading = null; reject(new Error("Couldn't load Google sign-in. Check your connection or ad blocker.")); };
    document.head.append(s);
  });
  return loading;
}

export function googleReady() {
  return Boolean(window.google && window.google.accounts && window.google.accounts.oauth2);
}

function client(clientId) {
  if (tokenClient) return tokenClient;
  const oauth2 = window.google.accounts.oauth2;
  tokenClient = oauth2.initTokenClient({
    client_id: clientId,
    scope: `${YT_SCOPE} ${ANALYTICS_SCOPE}`,
    callback: (resp) => {
      const p = pending;
      pending = null;
      if (!p) return;
      if (resp.error) return p.reject(new Error(resp.error === "access_denied" ? "Sign-in cancelled." : `Google sign-in failed (${resp.error}).`));
      if (!oauth2.hasGrantedAllScopes(resp, YT_SCOPE)) {
        return p.reject(new Error("Please allow \"View your YouTube account\" so we can read your videos."));
      }
      lastToken = resp.access_token;
      tokenExpiry = Date.now() + (Number(resp.expires_in) || 3599) * 1000 - 60000;
      p.resolve({ token: resp.access_token, analytics: oauth2.hasGrantedAllScopes(resp, ANALYTICS_SCOPE) });
    },
    error_callback: (err) => {
      const p = pending;
      pending = null;
      if (!p) return;
      const type = err && err.type;
      p.reject(new Error(
        type === "popup_closed" ? "Sign-in window was closed." :
        type === "popup_failed_to_open" ? "The sign-in popup was blocked. Allow popups for this site and try again." :
        "Google sign-in failed."));
    },
  });
  return tokenClient;
}

/** Open Google's consent popup. Call synchronously from a click handler.
 *  Resolves {token, analytics} where analytics = analytics scope granted. */
export function signIn(clientId) {
  if (!googleReady()) {
    // Make sure the script is on its way (e.g. if an earlier load failed), then ask for another tap:
    // the popup must open directly from a click, so we can't wait here and open it later.
    preloadGoogle().catch(() => {});
    return Promise.reject(new Error("Google sign-in is still loading, tap again in a second. If this keeps happening, check that an ad/script blocker isn't blocking accounts.google.com."));
  }
  return new Promise((resolve, reject) => {
    pending = { resolve, reject };
    client(clientId).requestAccessToken();
  });
}

/** Revoke the in-memory token, if any (disconnect). */
export function revoke() {
  if (lastToken && googleReady()) {
    try { window.google.accounts.oauth2.revoke(lastToken, () => {}); } catch (e) { /* ignore */ }
  }
  lastToken = null;
  tokenExpiry = 0;
}
