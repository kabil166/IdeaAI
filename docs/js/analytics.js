// YouTube Analytics API v2 (needs yt-analytics.readonly). Every report is fetched
// independently: one failing (e.g. too little data for demographics) never
// breaks the others.

const API = "https://youtubeanalytics.googleapis.com/v2/reports";
export const PERIOD_DAYS = 28;

const TRAFFIC_LABELS = {
  YT_SEARCH: "YouTube search", SUBSCRIBER: "Browse & subscriptions", RELATED_VIDEO: "Suggested videos",
  SHORTS: "Shorts feed", EXT_URL: "External sites", YT_CHANNEL: "Channel pages", PLAYLIST: "Playlists",
  YT_PLAYLIST_PAGE: "Playlist pages", NOTIFICATION: "Notifications", NO_LINK_OTHER: "Direct / unknown",
  NO_LINK_EMBEDDED: "Embedded players", YT_OTHER_PAGE: "Other YouTube pages", END_SCREEN: "End screens",
  ANNOTATION: "Cards & annotations", CAMPAIGN_CARD: "Campaign cards", HASHTAGS: "Hashtag pages",
  ADVERTISING: "YouTube ads", PROMOTED: "Promoted", LIVE_REDIRECT: "Live redirects", SOUND_PAGE: "Sound pages",
  VIDEO_REMIXES: "Remixes", PRODUCT_PAGE: "Product pages", IMMERSIVE_LIVE: "Immersive live",
};
const DEVICE_LABELS = {
  MOBILE: "Mobile", DESKTOP: "Computer", TABLET: "Tablet", TV: "TV", GAME_CONSOLE: "Game console",
  UNKNOWN_PLATFORM: "Unknown",
};
const GENDER_LABELS = { female: "Female", male: "Male", user_specified: "User-specified" };

export function trafficLabel(code) {
  return TRAFFIC_LABELS[code] || String(code || "").toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

export function countryLabel(code) {
  try {
    return new Intl.DisplayNames(undefined, { type: "region" }).of(code) || code;
  } catch (e) {
    return code;
  }
}

/** API response {columnHeaders, rows} -> [{colName: value}] */
export function rowsToObjects(resp) {
  const cols = ((resp && resp.columnHeaders) || []).map((c) => c.name);
  return ((resp && resp.rows) || []).map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]])));
}

const ymd = (d) => d.toISOString().slice(0, 10);

async function report(token, params, fetchImpl) {
  const qs = new URLSearchParams({ ids: "channel==MINE", ...params });
  const res = await fetchImpl(`${API}?${qs}`, { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (body.error && body.error.message) || `HTTP ${res.status}`;
    const err = new Error(res.status === 403 && /not been used|disabled/i.test(msg)
      ? "YouTube Analytics API isn't enabled in the Google Cloud project."
      : res.status === 401 || res.status === 403 ? "Analytics access wasn't granted." : `Analytics error: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return rowsToObjects(body);
}

function sum(rows, key) { return rows.reduce((s, r) => s + (Number(r[key]) || 0), 0); }

/** Totals for one period of daily rows. */
export function periodTotals(rows) {
  const views = sum(rows, "views");
  const minutes = sum(rows, "estimatedMinutesWatched");
  return {
    views,
    watchHours: minutes / 60,
    avgViewDuration: views ? (minutes * 60) / views : 0,   // seconds, view-weighted
    subscribersNet: sum(rows, "subscribersGained") - sum(rows, "subscribersLost"),
    subscribersGained: sum(rows, "subscribersGained"),
    subscribersLost: sum(rows, "subscribersLost"),
    likes: sum(rows, "likes"),
    comments: sum(rows, "comments"),
    shares: sum(rows, "shares"),
  };
}

/**
 * Fetch the analytics bundle for the signed-in channel.
 * Returns {range, daily, current, previous, traffic, countries, devices, age, gender, topVideos, errors}.
 */
export async function fetchAnalytics(token, fetchImpl = fetch, now = new Date()) {
  const end = new Date(now.getTime() - 86400000);                          // yesterday
  const start = new Date(end.getTime() - (2 * PERIOD_DAYS - 1) * 86400000); // two periods back
  const curStart = new Date(end.getTime() - (PERIOD_DAYS - 1) * 86400000);
  const range = { startDate: ymd(curStart), endDate: ymd(end) };
  const errors = {};
  const safe = async (name, fn) => {
    try { return await fn(); } catch (e) { errors[name] = e.message; return []; }
  };

  const daily = await safe("daily", () => report(token, {
    startDate: ymd(start), endDate: ymd(end), dimensions: "day", sort: "day",
    metrics: "views,estimatedMinutesWatched,subscribersGained,subscribersLost,likes,comments,shares",
  }, fetchImpl));
  // If the main report failed for auth/API reasons, the rest will too: stop early.
  if (errors.daily && /enabled|granted/.test(errors.daily)) {
    return { range, daily: [], current: null, previous: null, traffic: [], countries: [], devices: [], age: [], gender: [], topVideos: [], errors };
  }

  const cur = range;
  const [traffic, countries, devices, demo, top] = await Promise.all([
    safe("traffic", () => report(token, { ...cur, dimensions: "insightTrafficSourceType", metrics: "views", sort: "-views" }, fetchImpl)),
    safe("countries", () => report(token, { ...cur, dimensions: "country", metrics: "views", sort: "-views", maxResults: "10" }, fetchImpl)),
    safe("devices", () => report(token, { ...cur, dimensions: "deviceType", metrics: "views", sort: "-views" }, fetchImpl)),
    safe("demographics", () => report(token, { ...cur, dimensions: "ageGroup,gender", metrics: "viewerPercentage" }, fetchImpl)),
    safe("topVideos", () => report(token, {
      ...cur, dimensions: "video", sort: "-views", maxResults: "10",
      metrics: "views,estimatedMinutesWatched,averageViewPercentage,likes,subscribersGained",
    }, fetchImpl)),
  ]);

  const dailyRows = daily.map((r) => ({ ...r, views: Number(r.views) || 0 }));
  const curRows = dailyRows.filter((r) => r.day >= range.startDate);
  const prevRows = dailyRows.filter((r) => r.day < range.startDate);

  const age = {};
  const gender = {};
  for (const r of demo) {
    const a = String(r.ageGroup || "").replace(/^age/, "").replace("-", "–");
    age[a] = (age[a] || 0) + Number(r.viewerPercentage || 0);
    const g = GENDER_LABELS[r.gender] || r.gender;
    gender[g] = (gender[g] || 0) + Number(r.viewerPercentage || 0);
  }
  const pctList = (obj) => Object.entries(obj).map(([label, value]) => ({ label, value }));

  return {
    range,
    fetchedAt: now.toISOString(),
    daily: curRows.map((r) => ({ day: r.day, views: r.views, minutes: Number(r.estimatedMinutesWatched) || 0 })),
    current: curRows.length ? periodTotals(curRows) : null,
    previous: prevRows.length ? periodTotals(prevRows) : null,
    traffic: traffic.map((r) => ({ label: trafficLabel(r.insightTrafficSourceType), value: Number(r.views) || 0 })),
    countries: countries.map((r) => ({ label: countryLabel(r.country), value: Number(r.views) || 0 })),
    devices: devices.map((r) => ({ label: DEVICE_LABELS[r.deviceType] || r.deviceType, value: Number(r.views) || 0 })),
    age: pctList(age).sort((a, b) => a.label.localeCompare(b.label)),
    gender: pctList(gender).sort((a, b) => b.value - a.value),
    topVideos: top.map((r) => ({
      id: r.video, views: Number(r.views) || 0, watchHours: (Number(r.estimatedMinutesWatched) || 0) / 60,
      avgViewPct: Number(r.averageViewPercentage) || 0, likes: Number(r.likes) || 0,
      subscribers: Number(r.subscribersGained) || 0,
    })),
    errors,
  };
}
