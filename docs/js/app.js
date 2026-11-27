// Idea Dashboard: app shell, routing, news views and channel connect.
import { CONFIG } from "../config.js";
import { el, safeUrl, timeAgo, localTime, compactNumber, readStore, writeStore, copyText } from "./util.js";
import { fetchChannel, fetchMyChannel, fetchComments, fetchChannelSummary } from "./youtube.js";
import { fetchAnalytics, countryLabel } from "./analytics.js";
import { preloadGoogle, signIn, revoke, currentToken } from "./auth.js";
import { buildProfile, compileCategories, rankForChannel } from "./match.js";
import { playbook, nextPostTime, followUps, enrich } from "./insights.js";
import { icon } from "./icons.js";
import { redrawCharts } from "./charts.js";
import { renderAnalytics, renderVideos } from "./channel-views.js";
import { extractAsks } from "./comments.js";
import { summarize, breakouts, coveredByCompetitor } from "./competitors.js";
import { renderStudio, newBoardItem, scriptToText, openTeleprompter, STAGES } from "./studio.js";

const RELOAD_MS = 5 * 60 * 1000;
const PROFILE_REFRESH_DAYS = 7;
const PROFILE_MAX_DAYS = 30;       // YouTube API policy: don't keep API data longer without refresh
const MAX_SAVED_IDEAS = 40;
const KEYS = {
  status: "ideaDash.status",
  prefs: "ideaDash.prefs",
  channel: "ideaDash.channel",       // compact profile used for ranking
  channelData: "ideaDash.channelData", // full channel data (videos, playlists, analytics)
  myIdeas: "ideaDash.myIdeas",
  board: "ideaDash.board",           // Studio content board (this device only)
  competitors: "ideaDash.competitors", // competitor channel data (public)
};
const VIEWS = [
  { id: "stories", label: "Stories", icon: "news", title: "Stories", tab: true },
  { id: "foryou", label: "For You", icon: "sparkles", title: "For You", channel: true, tab: true },
  { id: "next", label: "Next videos", short: "Next", icon: "bulb", title: "Next videos", channel: true, tab: true },
  { id: "studio", label: "Studio", icon: "pen", title: "Studio", tab: true },
  { id: "analytics", label: "Analytics", icon: "chart", title: "Channel analytics", channel: true, tab: true },
  { id: "videos", label: "My videos", short: "Videos", icon: "video", title: "My videos", channel: true },
];
const MAX_COMPETITORS = 10;
const DEFAULT_PREFS = {
  region: "", lang: "", cat: "all", hours: 48, hotOnly: false, savedOnly: false, showDone: false,
  videoFilter: "all", videoSort: "newest", competitors: [], scriptFormat: "short30", scriptTone: "satire",
};

const state = {
  view: "stories",
  index: null,
  data: null,
  loadError: null,
  compiled: {},
  prefs: { ...DEFAULT_PREFS, ...readStore(KEYS.prefs, {}) },
  q: "",
  statuses: readStore(KEYS.status, {}),
  profile: readStore(KEYS.channel, null),
  channelData: readStore(KEYS.channelData, null),
  myIdeas: readStore(KEYS.myIdeas, {}),
  pendingIdeas: {},
  channelBusy: false,
  channelError: "",
  board: readStore(KEYS.board, []),
  studioId: "",
  pendingScript: {},
  competitors: readStore(KEYS.competitors, []),   // [{input, channel, videos, fetchedAt, error?}]
  compBusy: false,
  compError: "",
};

const $ = (id) => document.getElementById(id);
const fmt = compactNumber;

/* ================================================================ prefs / helpers */
function savePrefs() { writeStore(KEYS.prefs, state.prefs); }
function setPref(key, value) { state.prefs[key] = value; savePrefs(); render(); }

function guessRegion(codes, fallback) {
  let tz = "";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch (e) { /* ignore */ }
  const byTz = { "Asia/Kolkata": "IN", "Asia/Calcutta": "IN", "Asia/Karachi": "PK", "Europe/London": "GB" };
  if (byTz[tz] && codes.includes(byTz[tz])) return byTz[tz];
  if (tz.startsWith("America/") && codes.includes("US")) return "US";
  for (const l of navigator.languages || [navigator.language]) {
    const r = String(l || "").split("-")[1];
    if (r && codes.includes(r.toUpperCase())) return r.toUpperCase();
  }
  return fallback;
}

function regionInfo() {
  const regions = (state.index && state.index.regions) || [];
  const codes = regions.map((r) => r.code);
  const code = codes.includes(state.prefs.region)
    ? state.prefs.region
    : guessRegion(codes, state.index ? state.index.default_region : "");
  return regions.find((r) => r.code === code) || regions[0] || null;
}

function languages() { return (state.index && state.index.languages) || { en: "English" }; }

function autoLang() {
  const langs = languages();
  if (state.profile && langs[state.profile.lang]) return state.profile.lang;
  const r = regionInfo();
  if (r && langs[r.default_lang]) return r.default_lang;
  return "en";
}
function effectiveLang() { return languages()[state.prefs.lang] ? state.prefs.lang : autoLang(); }

/* ================================================================ routing */
function viewFromHash() {
  const [id, sub] = (location.hash || "").replace(/^#\/?/, "").split("/");
  if (id === "studio") state.studioId = sub || state.studioId;
  return VIEWS.some((v) => v.id === id) ? id : "stories";
}
function go(view) {
  closeDrawer();
  if (location.hash !== `#/${view}`) location.hash = `#/${view}`;
  else { state.view = view; render(); }
}

/* ================================================================ data */
async function getJson(path) {
  const res = await fetch(`data/${path}?t=${Date.now()}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function load() {
  $("refresh").classList.add("spinning");
  try {
    state.index = await getJson("regions.json");
    state.compiled = compileCategories(state.index.categories);
    const r = regionInfo();
    if (!r) throw new Error("no regions configured");
    state.data = await getJson(r.file);
    state.loadError = null;
  } catch (e) {
    state.loadError = location.protocol === "file:"
      ? "Open this page through a web server, e.g. python -m http.server -d docs"
      : `Could not load news (${e.message}).`;
  } finally {
    $("refresh").classList.remove("spinning");
  }
  renderSettings();
  render();
  maybeExpireChannel();
}

/* ================================================================ channel connect */
function profileAgeDays() {
  return state.profile ? (Date.now() - new Date(state.profile.fetchedAt).getTime()) / 86400000 : 0;
}

/** Shared connect flow. getBundle() -> {channel, videos, playlists, analytics?, analyticsGranted?} */
async function connectWith(source, getBundle, input) {
  state.channelBusy = true;
  state.channelError = "";
  renderChannelDialog();
  render();
  try {
    if (!state.index) await load();
    const bundle = await getBundle();
    if (!bundle.videos.length) throw new Error("No videos found on this channel yet.");
    const profile = buildProfile(bundle.channel, bundle.videos, state.compiled);
    profile.source = source;
    if (input) profile.input = input;
    const firstConnect = !state.profile;
    state.profile = profile;
    state.channelData = { ...bundle, source, fetchedAt: new Date().toISOString() };
    writeStore(KEYS.channel, profile);
    writeStore(KEYS.channelData, state.channelData);
    closeChannelDialog();
    if (state.prefs.competitors.length) refreshCompetitors();
    if (firstConnect) go("next");
  } catch (e) {
    state.channelError = e.message;
  } finally {
    state.channelBusy = false;
    renderChannelDialog();
    renderSettings();
    render();
  }
}

/** Read top comments on recent videos and keep only grouped questions (no author names). */
async function attachAsks(bundle, auth) {
  const recent = bundle.videos.filter((v) => v.privacy === "public" && v.views > 0).slice(0, 8);
  const tryFetch = (a) => fetchComments(recent, a).catch((e) => ({ comments: [], error: e.message }));
  // Public comments: prefer the API key. YouTube rejects the youtube.readonly sign-in token for
  // commentThreads (403 insufficientPermissions); only the broad youtube.force-ssl scope works.
  const key = CONFIG.youtubeApiKey ? { key: CONFIG.youtubeApiKey } : null;
  let r = await tryFetch(key || auth);
  if (!r.comments.length && key && auth.token) {
    const viaToken = await tryFetch(auth);
    // Keep the key's error: the token retry almost always fails with insufficientPermissions.
    r = viaToken.comments.length ? viaToken : r;
  }
  if (!r.comments.length && !key && /insufficientPermissions/.test(r.error || "")) {
    r.error = "Reading comments needs a YouTube API key on this site (youtubeApiKey in config.js).";
  }
  bundle.asks = extractAsks(r.comments);
  bundle.asksInfo = { analysed: r.comments.length, videos: recent.length, error: r.error || "" };
}

function connectChannel(input) {
  return connectWith("link", async () => {
    const bundle = await fetchChannel(input, CONFIG.youtubeApiKey);
    await attachAsks(bundle, { key: CONFIG.youtubeApiKey });
    return bundle;
  }, input);
}

/** Sign in with Google -> own channel + analytics + comments. Must run directly from a click. */
function signInWithGoogle() {
  const auth = signIn(CONFIG.googleClientId);   // opens the popup synchronously
  auth.catch(() => {});
  return connectWith("google", async () => {
    const { token, analytics } = await auth;
    const bundle = await fetchMyChannel(token);
    bundle.analyticsGranted = analytics;
    bundle.analytics = analytics
      ? await fetchAnalytics(token).catch((e) => ({ errors: { all: e.message } }))
      : null;
    await attachAsks(bundle, { token });
    return bundle;
  });
}

/* ================================================================ competitors */
function compAuth() {
  const t = currentToken();
  if (t) return { token: t };
  if (CONFIG.youtubeApiKey) return { key: CONFIG.youtubeApiKey };
  return null;
}
function compSummaries() {
  return state.competitors
    .filter((c) => c.channel && state.prefs.competitors.includes(c.input))
    .map((c) => summarize(c));
}
async function refreshCompetitors(only) {
  const auth = compAuth();
  if (!auth) {
    state.compError = "Sign in again (Refresh on this page) to update competitors. A Google sign-in lasts about an hour.";
    render();
    return;
  }
  state.compBusy = true;
  state.compError = "";
  render();
  for (const input of state.prefs.competitors.filter((i) => !only || i === only)) {
    const old = state.competitors.find((c) => c.input === input);
    let next;
    try {
      next = await fetchChannelSummary(input, auth);
    } catch (e) {
      next = { ...(old || { input, videos: [] }), error: e.message };
    }
    state.competitors = [...state.competitors.filter((c) => c.input !== input), next];
  }
  writeStore(KEYS.competitors, state.competitors);
  state.compBusy = false;
  render();
}
function addCompetitor(raw) {
  const input = String(raw || "").trim();
  if (!input) return;
  if (state.prefs.competitors.includes(input)) { state.compError = "Already in your list."; render(); return; }
  if (state.prefs.competitors.length >= MAX_COMPETITORS) { state.compError = `Up to ${MAX_COMPETITORS} competitors.`; render(); return; }
  state.prefs.competitors = [...state.prefs.competitors, input];
  savePrefs();
  refreshCompetitors(input);
}
function removeCompetitor(input) {
  state.prefs.competitors = state.prefs.competitors.filter((i) => i !== input);
  state.competitors = state.competitors.filter((c) => c.input !== input);
  savePrefs();
  writeStore(KEYS.competitors, state.competitors);
  render();
}

/* ================================================================ studio board */
function saveBoard() { writeStore(KEYS.board, state.board); }

function storySnapshot(c) {
  const brief = c.ai && c.ai.brief;
  return {
    headline: c.headline, region: c.region, sources: c.sources || [],
    links: (c.items || []).slice(0, 4).map((i) => ({ source: i.source, title: i.title, url: i.link })),
    safety: c.safety || null,
    facts: (brief && brief.facts) || [],
    unconfirmed: (brief && brief.unconfirmed) || [],
  };
}
function createFromStory(c) {
  let item = state.board.find((b) => b.storyId === c.id);
  if (!item) {
    const brief = (c.ai && c.ai.brief) || null;
    item = newBoardItem({
      storyId: c.id, title: (brief && brief.titles[0]) || c.headline, stage: brief ? "script" : "idea",
      story: storySnapshot(c), brief, briefLang: (c.ai && c.ai.brief_lang) || "",
      scriptText: brief ? scriptToText(brief.script) : "",
    });
    state.board.unshift(item);
    saveBoard();
  }
  go(`studio/${item.id}`);
}
function createIdea(title, notes) {
  const item = newBoardItem({ title, notes: notes || "", scriptText: notes ? `Idea: ${notes}\n\n` : "" });
  state.board.unshift(item);
  saveBoard();
  go(`studio/${item.id}`);
}
function updateBoardItem(id, patch, rerender = true) {
  const item = state.board.find((b) => b.id === id);
  if (!item) return;
  Object.assign(item, patch, { updatedAt: new Date().toISOString() });
  saveBoard();
  if (rerender) render();
}
function moveBoardItem(id, dir) {
  const item = state.board.find((b) => b.id === id);
  if (!item) return;
  const i = STAGES.findIndex((s) => s[0] === item.stage);
  updateBoardItem(id, { stage: STAGES[Math.max(0, Math.min(STAGES.length - 1, i + dir))][0] });
}
function removeBoardItem(id) {
  if (typeof window.confirm === "function" && !window.confirm("Delete this video from your board?")) return;
  state.board = state.board.filter((b) => b.id !== id);
  saveBoard();
  if (state.studioId === id) state.studioId = "";
  go("studio");
}
async function generateScript(item, opts) {
  state.prefs.scriptFormat = opts.format;
  state.prefs.scriptTone = opts.tone;
  savePrefs();
  state.pendingScript[item.id] = "loading";
  render();
  const p = state.profile;
  try {
    const res = await fetch(`${CONFIG.ideasWorkerUrl.replace(/\/+$/, "")}/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        lang: opts.lang, format: opts.format, tone: opts.tone,
        story: {
          id: item.storyId || item.id, title: item.title,
          headlines: item.story ? item.story.links.map((l) => `${l.title} (${l.source})`) : [],
          facts: item.story ? item.story.facts.map((f) => f.claim) : [],
        },
        channel: p ? { id: p.id, title: p.title, topics: p.terms.slice(0, 15).map((t) => t[0]), titles: (p.top || []).slice(0, 10) } : null,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    if (!body.kit || !body.kit.script) throw new Error("No script returned, try again.");
    updateBoardItem(item.id, { kit: body.kit, scriptText: scriptToText(body.kit.script),
      stage: item.stage === "idea" ? "script" : item.stage }, false);
    delete state.pendingScript[item.id];
  } catch (e) {
    state.pendingScript[item.id] = `Couldn't write the script: ${e.message}`;
  }
  render();
}

function refreshChannel() {
  if (state.profile && state.profile.source === "google") return signInWithGoogle();
  if (state.profile && state.profile.input) return connectChannel(state.profile.input);
  return openChannelDialog();
}
function canRefresh() {
  if (!state.profile) return false;
  return state.profile.source === "google" ? Boolean(CONFIG.googleClientId) : Boolean(CONFIG.youtubeApiKey);
}

function disconnectChannel() {
  revoke();
  state.profile = null;
  state.channelData = null;
  state.myIdeas = {};
  writeStore(KEYS.channel, null);
  writeStore(KEYS.channelData, null);
  writeStore(KEYS.myIdeas, null);
  renderSettings();
  go("stories");
}

function maybeExpireChannel() {
  if (!state.profile || state.channelBusy) return;
  const age = profileAgeDays();
  const auto = state.profile.source !== "google" && CONFIG.youtubeApiKey && state.profile.input;
  if (age > PROFILE_REFRESH_DAYS && auto) { connectChannel(state.profile.input); return; }
  if (age > PROFILE_MAX_DAYS) disconnectChannel();
}

async function requestMyIdeas(c) {
  const lang = effectiveLang();
  const key = `${c.id}|${lang}`;
  const p = state.profile;
  state.pendingIdeas[key] = "loading";
  render();
  try {
    const res = await fetch(`${CONFIG.ideasWorkerUrl.replace(/\/+$/, "")}/ideas`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        lang,
        story: { id: c.id, region: c.region, headlines: (c.items || []).slice(0, 6).map((i) => `${i.title} (${i.source})`) },
        channel: { id: p.id, title: p.title, topics: p.terms.slice(0, 15).map((t) => t[0]), titles: (p.top || []).slice(0, 10) },
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    const ideas = Array.isArray(body.ideas) ? body.ideas.filter((i) => i && i.title) : [];
    if (!ideas.length) throw new Error("No ideas returned, try again.");
    state.myIdeas[key] = ideas;
    const keys = Object.keys(state.myIdeas);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SAVED_IDEAS))) delete state.myIdeas[k];
    writeStore(KEYS.myIdeas, state.myIdeas);
    delete state.pendingIdeas[key];
  } catch (e) {
    state.pendingIdeas[key] = `Couldn't get ideas: ${e.message}`;
  }
  render();
}

/* ================================================================ filtering */
function filteredClusters({ ignoreTime = false } = {}) {
  const clusters = (state.data && Array.isArray(state.data.clusters)) ? state.data.clusters : [];
  const f = state.prefs;
  const cutoff = Date.now() - f.hours * 3600 * 1000;
  const q = state.q.trim().toLowerCase();
  return clusters.filter((c) => {
    const st = state.statuses[c.id];
    if (!f.showDone && (st === "done" || st === "skip")) return false;
    if (f.savedOnly && st !== "saved") return false;
    if (f.hotOnly && c.label !== "hot") return false;
    if (f.cat !== "all" && c.category !== f.cat) return false;
    if (!ignoreTime && new Date(c.last_seen).getTime() < cutoff) return false;
    if (q) {
      const ai = c.ai || {};
      const hay = [c.headline, ...(c.sources || []), ...(c.items || []).map((i) => i.title),
        ...(ai.tags || []), ...Object.values(ai.description || {})].join(" ").toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/* ================================================================ shell rendering */
function renderNav() {
  const mk = (v, cls, compact) => el("button", {
    class: `${cls}${state.view === v.id ? " active" : ""}`, type: "button",
    "aria-current": state.view === v.id ? "page" : null, onclick: () => go(v.id),
  },
  icon(v.icon, compact ? 22 : 20),
  el("span", null, compact ? (v.short || v.label) : v.label),
  !compact && v.id === "stories" && state.data && el("span", { class: "count" }, String((state.data.clusters || []).length)),
  !compact && v.channel && !state.profile && el("span", { class: "lock" }, "connect"));
  $("nav").replaceChildren(...VIEWS.map((v) => mk(v, "nav-item", false)));
  $("tabbar").replaceChildren(...VIEWS.filter((v) => v.tab).map((v) => mk(v, "tab-item", true)));
}

function renderSettings() {
  const r = regionInfo();
  $("region").replaceChildren(...((state.index && state.index.regions) || []).map((x) =>
    el("option", { value: x.code, selected: r && x.code === r.code }, x.name)));
  const langs = languages();
  const auto = autoLang();
  $("lang").replaceChildren(
    el("option", { value: "", selected: !langs[state.prefs.lang] }, `Auto · ${langs[auto] || auto}`),
    ...Object.entries(langs).map(([code, name]) => el("option", { value: code, selected: state.prefs.lang === code }, name)));

  const p = state.profile;
  const c = state.channelData && state.channelData.channel;
  $("side-channel").replaceChildren(p
    ? el("button", { class: "channel-mini", type: "button", onclick: () => go("analytics") },
      safeUrl((c && c.thumb) || p.thumb) && el("img", { src: safeUrl((c && c.thumb) || p.thumb), alt: "" }),
      el("div", null,
        el("strong", null, p.title),
        el("small", null, c && c.subscribers != null ? `${fmt(c.subscribers)} subscribers` : "Channel connected")))
    : el("button", { class: "btn primary block", type: "button", onclick: openChannelDialog }, icon("play", 16), "Connect YouTube"));
}

function setHeader(title, sub, { search = false, stale = false } = {}) {
  $("page-title").textContent = title;
  const s = $("page-sub");
  s.textContent = sub;
  s.classList.toggle("stale", stale);
  $("searchbox").classList.toggle("hidden", !search);
}

function newsSub() {
  const r = regionInfo();
  if (state.data && state.data.updated_at) {
    return { text: `${r ? r.name : ""} · updated ${timeAgo(state.data.updated_at)}`,
      stale: Date.now() - new Date(state.data.updated_at).getTime() > 3600000 };
  }
  return { text: state.loadError ? "Not loaded" : "Loading…", stale: false };
}

/* ================================================================ shared pieces */
function emptyState(title, text, ...extra) {
  return el("div", { class: "empty" }, el("strong", null, title), text, ...extra);
}
function connectCta(text) {
  return emptyState("Connect your YouTube channel", text,
    el("div", null, el("button", { class: "btn primary", type: "button", onclick: openChannelDialog }, icon("play", 16), "Connect YouTube")));
}

function storyToolbar() {
  const f = state.prefs;
  const chip = (label, on, onclick) => el("button", { class: `chip${on ? " active" : ""}`, type: "button", onclick }, label);
  return el("div", { class: "toolbar" },
    ["all", "politics", "paisa", "court", "scam", "other"].map((c) =>
      chip(c === "all" ? "All" : c[0].toUpperCase() + c.slice(1), f.cat === c, () => setPref("cat", c))),
    el("span", { class: "sep" }),
    [6, 24, 48].map((h) => chip(`${h}h`, f.hours === h, () => setPref("hours", h))),
    el("span", { class: "sep" }),
    chip("🔥 Hot only", f.hotOnly, () => setPref("hotOnly", !f.hotOnly)),
    chip("⭐ Saved", f.savedOnly, () => setPref("savedOnly", !f.savedOnly)),
    chip("Show ✅/❌", f.showDone, () => setPref("showDone", !f.showDone)));
}

function ideaRow(label, text, cls) {
  return el("div", { class: "idea-row" },
    el("div", null, el("span", { class: "idea-label" }, label), el("span", { class: cls }, text)),
    el("button", { class: "copy", type: "button", onclick: (e) => copyText(text, e.currentTarget) }, "Copy"));
}
function ideasList(ideas, lang) {
  return el("div", { class: "ideas", lang: lang || null, dir: "auto" }, ideas.map((idea) =>
    el("div", { class: "idea" },
      idea.title && ideaRow("Title", idea.title, "idea-title"),
      idea.hook && ideaRow("Hook (first 15s)", idea.hook),
      idea.short_angle && ideaRow("Short angle", idea.short_angle))));
}

function descriptionBlock(c, lang) {
  const d = c.ai && c.ai.description;
  if (!d) return null;
  const used = d[lang] ? lang : (d.en ? "en" : Object.keys(d)[0]);
  if (!used) return null;
  const langs = languages();
  return [
    el("p", { class: "desc", lang: used, dir: "auto" }, d[used]),
    el("span", { class: "ai-note" }, used === lang ? "AI summary from headlines · verify source"
      : `Not yet in ${langs[lang] || lang}; showing ${langs[used] || used} · verify source`),
  ];
}

function myIdeasBlock(c) {
  if (!CONFIG.ideasWorkerUrl || !state.profile) return null;
  const key = `${c.id}|${effectiveLang()}`;
  const ideas = state.myIdeas[key];
  const pending = state.pendingIdeas[key];
  if (ideas) {
    return el("details", { class: "more", open: true },
      el("summary", null, `✨ Ideas for ${state.profile.title}`), ideasList(ideas, effectiveLang()));
  }
  return el("div", null,
    el("button", { class: "btn block", type: "button", disabled: pending === "loading", onclick: () => requestMyIdeas(c) },
      icon("sparkles", 16), pending === "loading" ? "Thinking…" : `Ideas for ${state.profile.title}`),
    pending && pending !== "loading" && el("p", { class: "error" }, pending));
}

function setStatus(id, value) {
  if (state.statuses[id] === value) delete state.statuses[id];
  else state.statuses[id] = value;
  writeStore(KEYS.status, state.statuses);
  render();
}
function statusActions(c) {
  const st = state.statuses[c.id];
  const action = (value, label) => el("button", {
    class: `act${st === value ? " on" : ""}`, type: "button", "aria-pressed": st === value ? "true" : "false",
    onclick: () => setStatus(c.id, value),
  }, label);
  return el("div", { class: "card-actions" }, action("done", "✅ Made it"), action("saved", "⭐ Save"), action("skip", "❌ Skip"));
}

function sourcesBlock(c) {
  const items = c.items || [];
  const n = (c.sources || []).length;
  return el("details", { class: "more" },
    el("summary", null, `${n} source${n === 1 ? "" : "s"}`),
    el("ul", { class: "src-list" }, items.map((it) => el("li", null,
      el("span", { class: "src-name" }, it.source), " · ", localTime(it.published), el("br"),
      safeUrl(it.link)
        ? el("a", { href: safeUrl(it.link), target: "_blank", rel: "noopener noreferrer", dir: "auto" }, it.title)
        : it.title))));
}

function badgeFor(c) {
  const text = c.label === "hot" ? `🔥 ${c.score}` : c.label === "rising" ? `⚡ ${c.score}` : String(c.score);
  return el("span", { class: `badge ${c.label}`, title: "Trending score (0–100)" }, text);
}

const SAFETY = { ok: ["good", "✓ Safe to cover"], careful: ["warn", "⚠ Be careful"], high: ["bad", "⛔ Sensitive"] };

function safetyBadge(s) {
  if (!s) return null;
  const [cls, label] = SAFETY[s.level] || SAFETY.ok;
  return el("span", { class: `badge ${cls}`, title: "Safe to cover? Guidance, not legal advice." }, label);
}

/** Expandable "Safe to cover?" panel: flags, tips, source confirmation, facts. */
function safetyCard(s, facts = [], unconfirmed = [], open = false) {
  if (!s) return null;
  const [cls, label] = SAFETY[s.level] || SAFETY.ok;
  return el("details", { class: `safety ${cls}`, open },
    el("summary", null, icon("shield", 14), " Safe to cover? ", el("strong", null, label.replace(/^\S+\s/, "")),
      ` · ${s.sources} source${s.sources === 1 ? "" : "s"} · ${s.verified ? "confirmed" : "not yet confirmed"}`),
    s.flags.length > 0 && el("div", { class: "flag-chips" }, s.flags.map((f) => el("span", { class: "badge cat" }, f.label))),
    s.tips.length > 0 && el("ul", { class: "tips" }, s.tips.map((t) => el("li", null, t))),
    facts.length > 0 && el("div", null, el("span", { class: "idea-label" }, "Facts in the headlines"),
      el("ul", { class: "facts" }, facts.map((f) => el("li", { dir: "auto" }, f.claim, " ",
        f.sources.map((src) => el("span", { class: "src-chip" }, src)))))),
    unconfirmed.length > 0 && el("div", null, el("span", { class: "idea-label" }, "Verify before saying"),
      el("ul", { class: "facts unconfirmed" }, unconfirmed.map((u) => el("li", { dir: "auto" }, u)))),
    el("p", { class: "ai-note" }, "Guidance only, not legal advice. Facts are AI-extracted from headlines: open the sources."));
}

function briefBlock(c) {
  const b = c.ai && c.ai.brief;
  if (!b) return null;
  return el("details", { class: "more" },
    el("summary", null, "🎬 Short script ready"),
    el("div", { class: "ideas", lang: c.ai.brief_lang || null, dir: "auto" },
      el("div", { class: "idea" },
        el("span", { class: "idea-label" }, "Hook"), el("span", { class: "idea-title" }, b.script.hook),
        el("ol", { class: "beats" }, b.script.beats.map((x) => el("li", null, x.time && el("span", { class: "muted" }, `${x.time} `), x.say))))));
}

function storyCard(c, fy) {
  const st = state.statuses[c.id];
  const firstLink = (c.items || []).length ? safeUrl(c.items[0].link) : null;
  const shared = c.ai && Array.isArray(c.ai.ideas) && c.ai.ideas.length ? c.ai.ideas : null;
  const brief = c.ai && c.ai.brief;
  const onBoard = state.board.some((b) => b.storyId === c.id);
  return el("article", { class: `card ${c.label}${st ? ` status-${st}` : ""}` },
    el("div", { class: "card-top" },
      badgeFor(c),
      safetyBadge(c.safety),
      c.category && c.category !== "other" && el("span", { class: "badge cat" }, c.category),
      fy ? el("span", { class: "fit" }, `${Math.round(fy.fit * 100)}% match`) : el("span", { class: "time" }, timeAgo(c.first_seen))),
    fy && fy.reasons.length > 0 && el("ul", { class: "reasons" }, fy.reasons.map((r) => el("li", null, r))),
    fy && fy.covered && el("p", { class: "covered", dir: "auto" }, `You may have covered this: “${fy.covered}”`),
    fy && fy.comp && el("p", { class: "covered", dir: "auto" }, `${fy.comp.channel} already covered this: “${fy.comp.title}”`),
    el("h3", { class: "headline", dir: "auto" },
      firstLink ? el("a", { href: firstLink, target: "_blank", rel: "noopener noreferrer" }, c.headline) : c.headline),
    descriptionBlock(c, effectiveLang()),
    safetyCard(c.safety, (brief && brief.facts) || [], (brief && brief.unconfirmed) || []),
    sourcesBlock(c),
    briefBlock(c),
    shared && el("details", { class: "more", open: c.label === "hot" && !fy },
      el("summary", null, "💡 Video ideas"), ideasList(shared, c.ai.ideas_lang)),
    fy && myIdeasBlock(c),
    el("button", { class: `btn block${onBoard ? "" : " create"}`, type: "button", onclick: () => createFromStory(c) },
      icon("pen", 16), onBoard ? "Open in Studio" : "Create video"),
    statusActions(c));
}

/* ================================================================ views */
function viewStories() {
  const sub = newsSub();
  setHeader("Stories", sub.text, { search: true, stale: sub.stale });
  if (!state.data) {
    return [emptyState(state.loadError ? "Couldn't load the news" : "Loading…", state.loadError || "")];
  }
  const all = state.data.clusters || [];
  const shown = filteredClusters();
  const sources = new Set(shown.flatMap((c) => c.sources || []));
  const kpis = el("div", { class: "kpis" },
    el("div", { class: "kpi" }, el("span", { class: "kpi-label" }, icon("news", 16), "Stories"), el("span", { class: "kpi-value" }, String(shown.length)),
      el("span", { class: "kpi-sub" }, `of ${all.length} in the last 48h`)),
    el("div", { class: "kpi" }, el("span", { class: "kpi-label" }, "🔥 Hot"), el("span", { class: "kpi-value" }, String(shown.filter((c) => c.label === "hot").length))),
    el("div", { class: "kpi" }, el("span", { class: "kpi-label" }, "⚡ Rising"), el("span", { class: "kpi-value" }, String(shown.filter((c) => c.label === "rising").length))),
    el("div", { class: "kpi" }, el("span", { class: "kpi-label" }, icon("globe", 16), "Sources"), el("span", { class: "kpi-value" }, String(sources.size))),
    el("div", { class: "kpi" }, el("span", { class: "kpi-label" }, icon("sparkles", 16), "AI described"),
      el("span", { class: "kpi-value" }, String(shown.filter((c) => c.ai && c.ai.description).length))));
  return [
    kpis,
    storyToolbar(),
    shown.length
      ? el("div", { class: "grid-cards" }, shown.map((c) => storyCard(c, null)))
      : emptyState(all.length ? "Nothing matches these filters" : "No stories yet",
        all.length ? "Try another category, a longer time window, or clear the search." : "The fetcher hasn't produced stories for this region yet."),
  ];
}

function viewForYou() {
  const p = state.profile;
  setHeader("For You", p ? `Today's stories ranked for ${p.title}` : "Stories ranked for your channel", { search: true });
  if (!p) return [connectCta("We look at your videos and rank today's stories by what works on your channel.")];
  if (!state.data) return [emptyState("Loading…", "")];
  const sums = compSummaries();
  const ranked = rankForChannel(filteredClusters(), p).slice(0, 60)
    .map((r) => ({ ...r, comp: coveredByCompetitor(r.cluster, sums) }));
  return [
    storyToolbar(),
    ranked.length
      ? el("div", { class: "grid-cards" }, ranked.map((r) => storyCard(r.cluster, r)))
      : emptyState("No strong matches right now", "Try another region, a longer time window, or check Stories."),
  ];
}

function upcomingLabel(d) {
  return d.toLocaleString(undefined, { weekday: "short", hour: "numeric" });
}

function viewNext() {
  const p = state.profile;
  setHeader("Next videos", p ? `What ${p.title} should make next` : "Personal video suggestions");
  if (!p) return [connectCta("Connect your channel to get a posting plan and the next videos to make, based on your own videos and today's news.")];
  const data = state.channelData;
  const nodes = [];
  const pb = data ? playbook(data.videos, data.analytics) : null;

  if (pb && pb.insights.length) {
    nodes.push(el("div", { class: "section-head" },
      el("div", null, el("h2", null, "Your playbook"), el("p", null, "What works on your channel, from your own videos."))));
    nodes.push(el("div", { class: "insights" }, pb.insights.map((i) =>
      el("div", { class: `insight ${i.tone}` }, el("div", { class: "k" }, i.title), el("div", { class: "v" }, i.value), el("p", { class: "d" }, i.detail)))));
  } else if (!data) {
    nodes.push(el("div", { class: "notice warn" }, "Refresh your channel connection to load your playbook.",
      canRefresh() && el("button", { class: "btn", type: "button", style: "margin-left:8px", onclick: refreshChannel }, "Refresh")));
  }

  // What viewers ask for in the comments
  if (data && (data.asks || data.asksInfo)) {
    const asks = data.asks || [];
    const info = data.asksInfo || {};
    nodes.push(el("div", { class: "section-head" },
      el("div", null, el("h2", null, "Your viewers are asking"),
        el("p", null, `Questions and requests from top comments on your last ${info.videos || 0} videos (${info.analysed || 0} comments read).`))));
    if (asks.length) {
      nodes.push(el("div", { class: "grid-cards" }, asks.slice(0, 8).map((a) => el("article", { class: "card" },
        el("div", { class: "card-top" }, el("span", { class: "badge good" }, `Asked ${a.count}×`),
          a.likes > 0 && el("span", { class: "badge cat" }, `${fmt(a.likes)} likes`)),
        el("h3", { class: "sugg-title", dir: "auto" }, `“${a.text}”`),
        el("p", { class: "sugg-story", dir: "auto" }, `On: ${a.videos.join(" · ")}`),
        a.examples.length > 1 && el("details", { class: "more" }, el("summary", null, "Similar comments"),
          el("ul", { class: "src-list" }, a.examples.map((x) => el("li", { dir: "auto" }, x)))),
        el("button", { class: "btn block create", type: "button",
          onclick: () => createIdea(a.text, `Viewers asked this ${a.count}× on "${a.videos[0]}"`) }, icon("pen", 16), "Make this video")))));
    } else {
      nodes.push(el("div", { class: `notice${info.error ? " warn" : ""}` },
        info.error ? `Couldn't read comments: ${info.error}` : "No clear questions in recent comments yet. Ask viewers what they want next in your videos!"));
    }
  }

  // Story-based suggestions
  const lang = effectiveLang();
  const slot = pb && pb.best ? nextPostTime(pb.best) : null;
  const bestFormat = pb && pb.format ? pb.format.best : null;
  const pool = state.data ? filteredClusters({ ignoreTime: true }) : [];
  const sums = compSummaries();
  const ranked = rankForChannel(pool, p).filter((r) => !r.covered).slice(0, 8)
    .map((r) => ({ ...r, comp: coveredByCompetitor(r.cluster, sums) }));
  nodes.push(el("div", { class: "section-head" },
    el("div", null, el("h2", null, "Make these next"), el("p", null, `Trending in ${(regionInfo() || {}).name || "your region"} and matched to your channel.`))));
  if (!ranked.length) {
    nodes.push(emptyState("No matching stories right now", "Check back after the next news update, or switch region in Settings."));
  } else {
    nodes.push(el("div", { class: "grid-cards" }, ranked.map((r, i) => {
      const c = r.cluster;
      const mine = state.myIdeas[`${c.id}|${lang}`];
      const shared = c.ai && Array.isArray(c.ai.ideas) ? c.ai.ideas : [];
      const title = (mine && mine[0] && mine[0].title) || (shared[0] && shared[0].title) || c.headline;
      const hook = (mine && mine[0] && mine[0].hook) || (shared[0] && shared[0].hook) || "";
      const ageH = (Date.now() - new Date(c.first_seen).getTime()) / 3600000;
      const format = c.label === "hot" ? "Short (fast)" : bestFormat === "short" ? "Short" : bestFormat === "long" ? "Long video" : "Short or long";
      const when = c.label === "hot" || ageH > 24 ? "Post today" : slot ? `Post ${upcomingLabel(slot)}` : "Post soon";
      const firstLink = (c.items || []).length ? safeUrl(c.items[0].link) : null;
      return el("article", { class: `card ${c.label}` },
        el("div", { class: "card-top" }, el("span", { class: "sugg-rank" }, String(i + 1)), badgeFor(c),
          c.category && c.category !== "other" && el("span", { class: "badge cat" }, c.category),
          el("span", { class: "fit" }, `${Math.round(r.fit * 100)}% match`)),
        el("h3", { class: "sugg-title", dir: "auto" }, title),
        hook && el("p", { class: "desc", dir: "auto" }, `“${hook}”`),
        el("p", { class: "sugg-story", dir: "auto" }, "Story: ",
          firstLink ? el("a", { href: firstLink, target: "_blank", rel: "noopener noreferrer" }, c.headline) : c.headline),
        el("div", { class: "plan" },
          el("span", null, icon("video", 14), format),
          el("span", null, icon("clock", 14), when),
          el("span", null, icon("news", 14), ageH < 1 ? "Breaking" : `${Math.round(ageH)}h old`)),
        r.reasons.length > 0 && el("ul", { class: "reasons" }, r.reasons.map((x) => el("li", null, x))),
        r.comp && el("p", { class: "covered", dir: "auto" }, `${r.comp.channel} already covered this: find a different angle.`),
        safetyCard(c.safety, (c.ai && c.ai.brief && c.ai.brief.facts) || [], (c.ai && c.ai.brief && c.ai.brief.unconfirmed) || []),
        shared.length > 0 && el("details", { class: "more" }, el("summary", null, "💡 More ideas"), ideasList(shared, c.ai.ideas_lang)),
        myIdeasBlock(c),
        el("button", { class: "btn block create", type: "button", onclick: () => createFromStory(c) }, icon("pen", 16),
          state.board.some((b) => b.storyId === c.id) ? "Open in Studio" : "Create video"),
        statusActions(c));
    })));
  }

  // Follow-ups to the channel's own hits
  if (data) {
    const hits = followUps(enrich(data.videos).videos);
    if (hits.length) {
      nodes.push(el("div", { class: "section-head" },
        el("div", null, el("h2", null, "Follow up on your hits"), el("p", null, "Recent videos that beat your median. Viewers want more."))));
      nodes.push(el("div", { class: "grid-cards" }, hits.map((v) => el("article", { class: "card" },
        el("div", { class: "card-top" }, el("span", { class: "badge good" }, `${Math.round(v.perf * 10) / 10}× your median`),
          el("span", { class: "time" }, timeAgo(v.publishedAt))),
        el("h3", { class: "sugg-title", dir: "auto" }, `Part 2: ${v.title}`),
        el("p", { class: "sugg-story" }, `${fmt(v.views)} views · ${fmt(v.likes)} likes · ${fmt(v.comments)} comments. Answer the top comments or cover what happened next.`),
        el("div", { class: "card-actions" },
          el("a", { class: "btn block", href: `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`, target: "_blank", rel: "noopener noreferrer" },
            icon("external", 16), "Open original"),
          el("button", { class: "btn block create", type: "button", onclick: () => createIdea(`Part 2: ${v.title}`, `Follow-up to your hit (${Math.round(v.perf * 10) / 10}× median)`) },
            icon("pen", 16), "Plan it"))))));
    }
  }

  // What's breaking out for competitors
  nodes.push(el("div", { class: "section-head" },
    el("div", null, el("h2", null, "Working for competitors"),
      el("p", null, "Videos from channels you watch that got 3× or more their usual views in the last 30 days."))));
  const hot = breakouts(sums);
  if (!state.prefs.competitors.length) {
    nodes.push(el("div", { class: "notice" }, "Add competitor channels in ",
      el("a", { href: "#/analytics" }, "Analytics → Competitor watch"), " to see what's working for them."));
  } else if (!hot.length) {
    nodes.push(el("div", { class: "notice" }, "No breakout videos from your competitors in the last 30 days."));
  } else {
    nodes.push(el("div", { class: "grid-cards" }, hot.map((v) => el("article", { class: "card" },
      el("div", { class: "card-top" }, el("span", { class: "badge good" }, `${v.multiple}× their median`),
        el("span", { class: "time" }, timeAgo(v.publishedAt))),
      el("h3", { class: "sugg-title", dir: "auto" }, v.title),
      el("p", { class: "sugg-story" }, `${v.channel.title} · ${fmt(v.views)} views`),
      el("div", { class: "card-actions" },
        el("a", { class: "btn block", href: `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`, target: "_blank", rel: "noopener noreferrer" },
          icon("external", 16), "Watch"),
        el("button", { class: "btn block create", type: "button", onclick: () => createIdea(`My take: ${v.title}`, `Breakout on ${v.channel.title} (${v.multiple}× their median). Make your own angle, don't copy.`) },
          icon("pen", 16), "My take"))))));
  }
  return nodes;
}

function competitorSection() {
  const sums = Object.fromEntries(compSummaries().map((s) => [s.channel.id, s]));
  const input = el("input", { class: "input", type: "text", placeholder: "@competitor or youtube.com/@handle", autocomplete: "off" });
  const canFetch = Boolean(compAuth());
  return [
    el("div", { class: "section-head" },
      el("div", null, el("h2", null, "Competitor watch"),
        el("p", null, `Track up to ${MAX_COMPETITORS} channels in your niche (public data). Their breakout videos show up in Next videos.`)),
      state.prefs.competitors.length > 0 && el("button", { class: "btn", type: "button", disabled: state.compBusy || !canFetch,
        onclick: () => refreshCompetitors() }, icon("refresh", 16), state.compBusy ? "Updating…" : "Update")),
    el("form", { class: "toolbar", onsubmit: (e) => { e.preventDefault(); addCompetitor(input.value); } },
      input, el("button", { class: "btn primary", type: "submit", disabled: state.compBusy }, "+ Add")),
    !canFetch && el("p", { class: "muted small" }, "Loading competitor data needs a fresh sign-in (about 1 hour) or a YouTube API key. Use Refresh above."),
    state.compError && el("p", { class: "error" }, state.compError),
    state.prefs.competitors.length > 0 && el("div", { class: "panel" }, el("div", { class: "table-wrap" }, el("table", { class: "data" },
      el("tr", null, el("th", null, "Channel"), el("th", { class: "num" }, "Subscribers"), el("th", { class: "num" }, "Median views"),
        el("th", { class: "num" }, "Uploads/week"), el("th", null, "Latest video"), el("th", { class: "num" }, "Breakouts"), el("th", null, "")),
      state.prefs.competitors.map((inp) => {
        const d = state.competitors.find((c) => c.input === inp);
        const s = d && d.channel ? sums[d.channel.id] : null;
        return el("tr", null,
          el("td", { class: "t", dir: "auto" }, d && d.channel ? d.channel.title : inp,
            d && d.error && el("span", { class: "error small" }, ` ${d.error}`), !d && el("span", { class: "muted small" }, " (not loaded)")),
          el("td", { class: "num" }, s && s.channel.subscribers != null ? fmt(s.channel.subscribers) : "–"),
          el("td", { class: "num" }, s ? fmt(s.median) : "–"),
          el("td", { class: "num" }, s ? String(s.perWeek) : "–"),
          el("td", { class: "t", dir: "auto" }, s && s.latest ? `${s.latest.title} · ${timeAgo(s.latest.publishedAt)}` : "–"),
          el("td", { class: "num" }, s ? String(s.outliers.length) : "–"),
          el("td", null, el("button", { class: "copy", type: "button", "aria-label": `Remove ${inp}`, onclick: () => removeCompetitor(inp) }, "Remove")));
      })))),
  ];
}

function viewStudio() {
  setHeader("Studio", `${state.board.length} video${state.board.length === 1 ? "" : "s"} on your board`);
  if (state.studioId && !state.board.some((b) => b.id === state.studioId)) state.studioId = "";
  if (!state.studioId && state.board.length) state.studioId = state.board[0].id;
  return renderStudio({
    el, icon, safeUrl, copyText, safetyCard,
    board: state.board, selectedId: state.studioId,
    select: (id) => go(`studio/${id}`),
    move: moveBoardItem, update: updateBoardItem, remove: removeBoardItem,
    addBlank: () => createIdea("New video idea", ""),
    generate: generateScript, pending: state.pendingScript,
    workerReady: Boolean(CONFIG.ideasWorkerUrl),
    langs: languages(),
    opts: { format: state.prefs.scriptFormat, tone: state.prefs.scriptTone, lang: effectiveLang() },
    teleprompter: (text) => openTeleprompter(el, text),
    go,
  });
}

function channelCtx() {
  return {
    el, icon, fmt, safeUrl, timeAgo, countryLabel,
    data: state.channelData, profile: state.profile, config: CONFIG,
    busy: state.channelBusy, prefs: state.prefs, setPref, q: state.q,
    actions: { refresh: refreshChannel, disconnect: disconnectChannel, connect: openChannelDialog, canRefresh: canRefresh() },
  };
}

function viewAnalytics() {
  const d = state.channelData;
  setHeader("Channel analytics", d ? `${d.channel.title} · data from ${timeAgo(d.fetchedAt)}` : "Your channel's numbers",
    { stale: profileAgeDays() > PROFILE_REFRESH_DAYS });
  if (!state.profile) return [connectCta("Sign in with Google to see your views, watch time, subscribers, audience and traffic sources here.")];
  const nodes = [...renderAnalytics(channelCtx()), ...competitorSection()];
  if (state.channelError) nodes.unshift(el("p", { class: "error" }, state.channelError));
  if (profileAgeDays() > PROFILE_REFRESH_DAYS) {
    nodes.unshift(el("div", { class: "notice warn" },
      `Your channel data is ${Math.floor(profileAgeDays())} days old. Refresh to keep it accurate (it's deleted after ${PROFILE_MAX_DAYS} days).`));
  }
  return nodes;
}

function viewVideos() {
  const d = state.channelData;
  setHeader("My videos", d ? `${d.videos.length} recent uploads` : "Your uploads", { search: true });
  if (!state.profile) return [connectCta("Sign in with Google to browse all your videos with views, likes, comments and performance.")];
  return renderVideos(channelCtx());
}

function render() {
  state.view = viewFromHash();
  renderNav();
  const views = { stories: viewStories, foryou: viewForYou, next: viewNext, studio: viewStudio, analytics: viewAnalytics, videos: viewVideos };
  const nodes = (views[state.view] || viewStories)().flat().filter((n) => n != null && n !== false && n !== "");
  $("content").replaceChildren(...nodes);
}

/* ================================================================ channel dialog */
function fill(node, ...kids) {
  node.replaceChildren(...kids.flat().filter((k) => k != null && k !== false && k !== ""));
}

function renderChannelDialog() {
  const body = $("channel-body");
  const hasGoogle = Boolean(CONFIG.googleClientId);
  const hasKey = Boolean(CONFIG.youtubeApiKey);
  const link = (href, text) => el("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
  const privacy = el("p", { class: "muted small" },
    "Read-only: we can't upload, edit or delete anything. Your channel data stays in this browser and is never sent to our servers. ",
    link("privacy.html", "Privacy policy"), " · ", link("https://www.youtube.com/t/terms", "YouTube Terms"), " · ",
    link("https://policies.google.com/privacy", "Google Privacy Policy"));

  if (!hasGoogle && !hasKey) {
    fill(body, el("p", null, "Channel connect isn't set up on this site yet. Site owner: add a Google OAuth Client ID in docs/config.js."), privacy);
    return;
  }
  const parts = [];
  if (hasGoogle) {
    parts.push(
      el("p", null, "Sign in with the Google account that owns your channel. We'll ask Google for:"),
      el("ul", { class: "perm-list" },
        el("li", null, "View your YouTube account: channel info, videos, playlists"),
        el("li", null, "View YouTube Analytics reports: views, watch time, audience, traffic (optional)")),
      el("button", { class: "google-btn", type: "button", disabled: state.channelBusy, onclick: signInWithGoogle },
        el("span", { class: "g-logo", "aria-hidden": "true" }, "G"),
        state.channelBusy ? "Loading your channel…" : "Sign in with Google"));
  }
  if (hasKey) {
    const input = el("input", { class: "input", type: "text", placeholder: "youtube.com/@yourchannel or @handle", autocomplete: "off" });
    const submit = (e) => { e.preventDefault(); if (!state.channelBusy) connectChannel(input.value); };
    const form = el("form", { class: "connect-form", onsubmit: submit }, input,
      el("button", { class: `btn block${hasGoogle ? "" : " primary"}`, type: "submit", disabled: state.channelBusy }, "Use this channel"));
    parts.push(hasGoogle
      ? el("details", { class: "alt-connect" }, el("summary", null, "Or paste a channel link (public data only)"), form)
      : el("div", null, el("p", null, "Paste your channel link."), form));
  }
  fill(body, ...parts, state.channelError && el("p", { class: "error" }, state.channelError), privacy);
}

function openChannelDialog() {
  closeDrawer();
  if (CONFIG.googleClientId) {
    preloadGoogle().catch((e) => { state.channelError = e.message; renderChannelDialog(); });
  }
  renderChannelDialog();
  const dlg = $("channel-dialog");
  if (typeof dlg.showModal === "function") { if (!dlg.open) dlg.showModal(); } else dlg.setAttribute("open", "");
}
function closeChannelDialog() {
  const dlg = $("channel-dialog");
  if (typeof dlg.close === "function" && dlg.open) dlg.close(); else dlg.removeAttribute("open");
}

/* ================================================================ drawer (mobile) */
function openDrawer() { $("sidebar").classList.add("open"); $("scrim").hidden = false; }
function closeDrawer() { $("sidebar").classList.remove("open"); $("scrim").hidden = true; }

/* ================================================================ events */
function bind() {
  $("menu-btn").append(icon("menu"));
  $("refresh").append(icon("refresh"));
  $("menu-btn").addEventListener("click", openDrawer);
  $("scrim").addEventListener("click", closeDrawer);
  $("refresh").addEventListener("click", load);
  $("region").addEventListener("change", (e) => {
    state.prefs.region = e.target.value;
    savePrefs();
    state.data = null;
    render();
    load();
  });
  $("lang").addEventListener("change", (e) => {
    state.prefs.lang = e.target.value;
    savePrefs();
    renderSettings();
    render();
  });
  let t = null;
  $("search").addEventListener("input", (e) => {
    clearTimeout(t);
    t = setTimeout(() => { state.q = e.target.value; render(); }, 150);
  });
  window.addEventListener("hashchange", () => { closeDrawer(); render(); window.scrollTo(0, 0); });
  let rt = null;
  window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => redrawCharts($("content")), 150); });
  setInterval(() => { if (state.view === "stories") $("page-sub").textContent = newsSub().text; }, 60 * 1000);
  setInterval(load, RELOAD_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.data &&
        Date.now() - new Date(state.data.updated_at).getTime() > RELOAD_MS) load();
  });
}

bind();
renderSettings();
render();
load();
// Load Google's sign-in script up front, so "Sign in" / "Refresh" work on the first tap from any screen.
if (CONFIG.googleClientId) {
  preloadGoogle().catch((e) => { state.channelError = e.message; render(); });
}
