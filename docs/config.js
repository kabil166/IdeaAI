// Site settings. Everything here is PUBLIC: anyone can read it in the browser.
export const CONFIG = {
  // Google OAuth Client ID (Web application), used for "Sign in with Google".
  // Google Cloud Console -> APIs & Services -> Credentials -> OAuth client ID:
  //   Authorized JavaScript origins: http://localhost:8000 and https://<username>.github.io
  googleClientId: "170742497478-bugah8kbql3lgalhk501tgvsuib9oqdi.apps.googleusercontent.com",

  // Optional fallback: YouTube Data API v3 key for "paste a channel link" (public data only).
  // Google Cloud Console -> Credentials -> your key:
  //   Application restrictions: Websites -> https://<username>.github.io/*  (+ http://localhost:8000/* for testing)
  //   API restrictions: YouTube Data API v3 only
  youtubeApiKey: "AIzaSyBSoG_ku5aw532ddB5SVWFqwt4iXotTtrk",

  // Optional: Cloudflare Worker URL for "Ideas for my channel" (see worker/README.md).
  // Leave empty to hide that button.
  ideasWorkerUrl: "",
};
