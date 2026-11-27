// YouTube Data API v3: load a channel, its recent videos (full stats) and playlists.
//   fetchMyChannel(token)    - signed-in user's own channel (OAuth), incl. private/unlisted
//   fetchChannel(input, key) - any channel by link/@handle (public data, API key)
// Cost: ~10 quota units for 200 videos (channels 1 + playlistItems 4 + videos 4 + playlists 1).

const API = "https://www.googleapis.com/youtube/v3";
export const MAX_VIDEOS = 200;

/** Parse a channel link / @handle / channel id. Returns {id}|{handle}|{username} or throws. */
export function parseChannelInput(input) {
  const s = String(input || "").trim();
  if (!s) throw new Error("Paste your channel link or @handle.");
  if (/^UC[\w-]{22}$/.test(s)) return { id: s };
  if (/^@[\w.\-·]+$/u.test(s)) return { handle: s };

  let url;
  try {
    url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch (e) {
    url = null;
  }
  if (url && /(^|\.)youtube\.com$/i.test(url.hostname)) {
    const parts = url.pathname.split("/").filter(Boolean);
    if (parts[0] && parts[0].startsWith("@")) return { handle: decodeURIComponent(parts[0]) };
    if (parts[0] === "channel" && parts[1]) return { id: parts[1] };
    if (parts[0] === "user" && parts[1]) return { username: parts[1] };
    if (parts[0] === "c") {
      throw new Error("Old /c/ links can't be looked up. Open your channel and copy the link with @handle.");
    }
    throw new Error("That doesn't look like a channel link. Use youtube.com/@yourhandle.");
  }
  if (/^[\w.\-·]{3,}$/u.test(s)) return { handle: `@${s}` };
  throw new Error("Paste your channel link (youtube.com/@handle) or @handle.");
}

/** ISO 8601 duration (PT1H2M3S) -> seconds. */
export function parseDuration(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(iso || ""));
  if (!m) return 0;
  return (Number(m[1] || 0) * 86400) + (Number(m[2] || 0) * 3600) + (Number(m[3] || 0) * 60) + Number(m[4] || 0);
}

/** One API call. auth = {key} for public data or {token} for the signed-in user. */
async function call(path, params, auth, fetchImpl) {
  const qs = new URLSearchParams(auth.key ? { ...params, key: auth.key } : params);
  const init = auth.token ? { headers: { Authorization: `Bearer ${auth.token}` } } : undefined;
  const res = await fetchImpl(`${API}/${path}?${qs}`, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = body.error && body.error.errors && body.error.errors[0] && body.error.errors[0].reason;
    if (path === "commentThreads") {
      const e = new Error(reason === "commentsDisabled" ? "Comments are off for this video." : `Comments unavailable (${res.status}${reason ? `, ${reason}` : ""}).`);
      e.status = res.status; e.reason = reason || "";
      throw e;
    }
    if (reason === "quotaExceeded") throw new Error("Daily YouTube quota used up. Try again tomorrow.");
    if (reason === "accessNotConfigured" || reason === "SERVICE_DISABLED") {
      throw new Error("YouTube Data API v3 isn't enabled in the Google Cloud project.");
    }
    if (auth.token && res.status === 401) throw new Error("Google sign-in expired. Please sign in again.");
    if (auth.token && res.status === 403) {
      throw new Error("YouTube access wasn't granted. Sign in again and allow \"View your YouTube account\".");
    }
    if (res.status === 400 || res.status === 403) {
      throw new Error("YouTube API key rejected (check the key and its website restrictions).");
    }
    throw new Error(`YouTube API error (${res.status}).`);
  }
  return body;
}

const thumbOf = (thumbs, ...sizes) => {
  for (const s of sizes) if (thumbs && thumbs[s] && thumbs[s].url) return thumbs[s].url;
  return "";
};

function mapVideo(v) {
  const sn = v.snippet || {};
  const st = v.statistics || {};
  return {
    id: v.id,
    title: sn.title || "",
    tags: (sn.tags || []).slice(0, 15),
    publishedAt: sn.publishedAt,
    scheduledAt: (v.status && v.status.publishAt) || "",
    lang: sn.defaultAudioLanguage || sn.defaultLanguage || "",
    privacy: (v.status && v.status.privacyStatus) || "public",
    views: Number(st.viewCount || 0),
    likes: Number(st.likeCount || 0),
    comments: Number(st.commentCount || 0),
    durationSec: parseDuration(v.contentDetails && v.contentDetails.duration),
    live: sn.liveBroadcastContent && sn.liveBroadcastContent !== "none" ? sn.liveBroadcastContent : "",
    thumb: thumbOf(sn.thumbnails, "medium", "high", "default"),
  };
}

function mapChannel(c) {
  const sn = c.snippet || {};
  const st = c.statistics || {};
  const banner = c.brandingSettings && c.brandingSettings.image && c.brandingSettings.image.bannerExternalUrl;
  return {
    id: c.id,
    title: sn.title || "Your channel",
    handle: sn.customUrl || "",
    description: (sn.description || "").slice(0, 1000),
    country: sn.country || "",
    createdAt: sn.publishedAt || "",
    thumb: thumbOf(sn.thumbnails, "high", "medium", "default"),
    banner: banner ? `${banner}=w1280` : "",
    lang: sn.defaultLanguage || "",
    subscribers: st.hiddenSubscriberCount ? null : Number(st.subscriberCount || 0),
    totalViews: Number(st.viewCount || 0),
    videoCount: Number(st.videoCount || 0),
  };
}

/** Channel item -> {channel, videos, playlists}. */
async function loadAll(c, auth, fetchImpl) {
  const uploads = c.contentDetails && c.contentDetails.relatedPlaylists && c.contentDetails.relatedPlaylists.uploads;
  const ids = [];
  let pageToken = "";
  while (uploads && ids.length < MAX_VIDEOS) {
    const pl = await call("playlistItems", {
      part: "contentDetails", playlistId: uploads, maxResults: "50", ...(pageToken ? { pageToken } : {}),
    }, auth, fetchImpl);
    ids.push(...(pl.items || []).map((i) => i.contentDetails && i.contentDetails.videoId).filter(Boolean));
    pageToken = pl.nextPageToken || "";
    if (!pageToken) break;
  }
  const videos = [];
  for (let i = 0; i < Math.min(ids.length, MAX_VIDEOS); i += 50) {
    const vs = await call("videos", {
      part: "snippet,statistics,status,contentDetails", id: ids.slice(i, i + 50).join(","),
    }, auth, fetchImpl);
    videos.push(...(vs.items || []).map(mapVideo));
  }
  videos.sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));

  let playlists = [];
  try {
    const pls = await call("playlists", { part: "snippet,contentDetails,status", channelId: c.id, maxResults: "50" }, auth, fetchImpl);
    playlists = (pls.items || []).map((p) => ({
      id: p.id,
      title: (p.snippet && p.snippet.title) || "",
      count: Number((p.contentDetails && p.contentDetails.itemCount) || 0),
      privacy: (p.status && p.status.privacyStatus) || "public",
      thumb: thumbOf(p.snippet && p.snippet.thumbnails, "medium", "default"),
    }));
  } catch (e) { /* playlists are optional */ }

  return { channel: mapChannel(c), videos, playlists };
}

const CHANNEL_PARTS = "snippet,contentDetails,statistics,brandingSettings";

/** Signed-in user's own channel (includes their private/unlisted uploads). */
export async function fetchMyChannel(accessToken, fetchImpl = fetch) {
  const auth = { token: accessToken };
  const ch = await call("channels", { part: CHANNEL_PARTS, mine: "true" }, auth, fetchImpl);
  const c = ch.items && ch.items[0];
  if (!c) throw new Error("This Google account has no YouTube channel. Sign in with the account (or brand account) that owns your channel.");
  return loadAll(c, auth, fetchImpl);
}

/** Any channel by link / @handle / id (public data only). */
export async function fetchChannel(input, apiKey, fetchImpl = fetch) {
  if (!apiKey) throw new Error("Channel connect isn't set up on this site yet (missing YouTube API key).");
  const ref = parseChannelInput(input);
  const lookup = ref.id ? { id: ref.id } : ref.handle ? { forHandle: ref.handle } : { forUsername: ref.username };
  const auth = { key: apiKey };
  const ch = await call("channels", { part: CHANNEL_PARTS, ...lookup }, auth, fetchImpl);
  const c = ch.items && ch.items[0];
  if (!c) throw new Error("Channel not found. Check the link or @handle.");
  return loadAll(c, auth, fetchImpl);
}

/** Light summary of any channel (competitor watch): info + last 30 uploads. ~3 quota units. */
export async function fetchChannelSummary(input, auth, fetchImpl = fetch) {
  const ref = parseChannelInput(input);
  const lookup = ref.id ? { id: ref.id } : ref.handle ? { forHandle: ref.handle } : { forUsername: ref.username };
  const ch = await call("channels", { part: "snippet,contentDetails,statistics", ...lookup }, auth, fetchImpl);
  const c = ch.items && ch.items[0];
  if (!c) throw new Error(`Channel not found: ${input}`);
  const uploads = c.contentDetails && c.contentDetails.relatedPlaylists && c.contentDetails.relatedPlaylists.uploads;
  let videos = [];
  if (uploads) {
    const pl = await call("playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: "30" }, auth, fetchImpl);
    const ids = (pl.items || []).map((i) => i.contentDetails && i.contentDetails.videoId).filter(Boolean);
    if (ids.length) {
      const vs = await call("videos", { part: "snippet,statistics,contentDetails", id: ids.join(",") }, auth, fetchImpl);
      videos = (vs.items || []).map(mapVideo).sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
    }
  }
  return { input, channel: mapChannel(c), videos, fetchedAt: new Date().toISOString() };
}

/**
 * Top comments (by relevance) on the given videos. 1 quota unit per video.
 * Returns {comments: [{text, likes, videoId, videoTitle}], error}. Videos with
 * comments turned off are skipped; an auth failure stops early.
 */
export async function fetchComments(videos, auth, fetchImpl = fetch, perVideo = 50) {
  const comments = [];
  let error = null;
  for (const v of videos) {
    try {
      const r = await call("commentThreads", {
        part: "snippet", videoId: v.id, maxResults: String(perVideo), order: "relevance", textFormat: "plainText",
      }, auth, fetchImpl);
      for (const t of r.items || []) {
        const s = t.snippet && t.snippet.topLevelComment && t.snippet.topLevelComment.snippet;
        if (s && s.textDisplay) comments.push({ text: s.textDisplay, likes: Number(s.likeCount || 0), videoId: v.id, videoTitle: v.title });
      }
    } catch (e) {
      if (e.reason === "commentsDisabled") continue;
      error = e.message;
      if (e.status === 401 || e.status === 403) break;
    }
  }
  return { comments, error: comments.length ? null : error };
}
