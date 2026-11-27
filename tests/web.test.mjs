// Run: node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { parseChannelInput, fetchChannel, fetchMyChannel, parseDuration } from "../docs/js/youtube.js";
import { playbook, formatSplit, cadence, followUps, enrich, nextPostTime, uploadsByMonth } from "../docs/js/insights.js";
import { fetchAnalytics, rowsToObjects, periodTotals } from "../docs/js/analytics.js";
import { niceMax } from "../docs/js/charts.js";
import { extractAsks } from "../docs/js/comments.js";
import { summarize, breakouts, coveredByCompetitor } from "../docs/js/competitors.js";
import { scriptToText, spokenText, newBoardItem } from "../docs/js/studio.js";
import { fetchComments } from "../docs/js/youtube.js";
import { validateScriptInput, buildScriptPrompt, parseScript } from "../worker/src/index.js";
import { buildProfile, compileCategories, rankForChannel, guessLanguage, coveredBy, tokens } from "../docs/js/match.js";
import worker, { validateInput, parseIdeas, LANGS } from "../worker/src/index.js";

const categories = JSON.parse(readFileSync(new URL("../docs/data/regions.json", import.meta.url), "utf8")).categories;
const compiled = compileCategories(categories);
const NOW = Date.parse("2026-11-25T12:00:00Z");
const daysAgo = (d) => new Date(NOW - d * 86400000).toISOString();

test("parseChannelInput handles links, handles and ids", () => {
  assert.deepEqual(parseChannelInput("https://www.youtube.com/@PaisaTalks/videos"), { handle: "@PaisaTalks" });
  assert.deepEqual(parseChannelInput("youtube.com/channel/UC1234567890123456789012"), { id: "UC1234567890123456789012" });
  assert.deepEqual(parseChannelInput("UC1234567890123456789012"), { id: "UC1234567890123456789012" });
  assert.deepEqual(parseChannelInput("@neta_news"), { handle: "@neta_news" });
  assert.deepEqual(parseChannelInput("m.youtube.com/user/oldname"), { username: "oldname" });
  assert.throws(() => parseChannelInput("https://www.youtube.com/c/Custom"), /@handle/);
  assert.throws(() => parseChannelInput(""), /Paste/);
});

test("fetchChannel makes 4 API calls (channel, uploads, videos, playlists) and maps videos", async () => {
  const calls = [];
  const fake = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const body = u.pathname.endsWith("/channels")
      ? { items: [{ id: "UCx", snippet: { title: "Paisa Talks", customUrl: "@paisatalks", defaultLanguage: "hi" },
          contentDetails: { relatedPlaylists: { uploads: "UUx" } } }] }
      : u.pathname.endsWith("/playlistItems")
        ? { items: [{ contentDetails: { videoId: "v1" } }, { contentDetails: { videoId: "v2" } }] }
        : { items: [{ snippet: { title: "GST ka sach", tags: ["gst"], publishedAt: daysAgo(2) }, statistics: { viewCount: "1200" } }] };
    return { ok: true, status: 200, json: async () => body };
  };
  const { channel, videos } = await fetchChannel("@paisatalks", "KEY", fake);
  assert.equal(calls.length, 4);
  assert.equal(new URL(calls[0]).searchParams.get("forHandle"), "@paisatalks");
  assert.equal(channel.title, "Paisa Talks");
  assert.equal(videos[0].views, 1200);
});

test("fetchMyChannel uses the OAuth token with mine=true and keeps privacy status", async () => {
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url: new URL(url), auth: init && init.headers && init.headers.Authorization });
    const u = new URL(url);
    const body = u.pathname.endsWith("/channels")
      ? { items: [{ id: "UCme", snippet: { title: "My Channel" }, contentDetails: { relatedPlaylists: { uploads: "UUme" } } }] }
      : u.pathname.endsWith("/playlistItems")
        ? { items: [{ contentDetails: { videoId: "v1" } }, { contentDetails: { videoId: "v2" } }] }
        : { items: [
            { snippet: { title: "Public one", publishedAt: daysAgo(2) }, statistics: { viewCount: "500" }, status: { privacyStatus: "public" } },
            { snippet: { title: "Scheduled GST video", publishedAt: daysAgo(1) }, statistics: { viewCount: "0" }, status: { privacyStatus: "private" } },
          ] };
    return { ok: true, status: 200, json: async () => body };
  };
  const { channel, videos } = await fetchMyChannel("TOKEN", fake);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].url.searchParams.get("mine"), "true");
  assert.ok(calls.every((c) => c.auth === "Bearer TOKEN" && !c.url.searchParams.has("key")));
  assert.equal(channel.title, "My Channel");
  assert.deepEqual(videos.map((v) => v.privacy), ["private", "public"]); // newest first

  const noChannel = async () => ({ ok: true, status: 200, json: async () => ({ items: [] }) });
  await assert.rejects(fetchMyChannel("TOKEN", noChannel), /no YouTube channel/);
  const expired = async () => ({ ok: false, status: 401, json: async () => ({}) });
  await assert.rejects(fetchMyChannel("TOKEN", expired), /expired/);
});

test("private videos don't skew stats but count as covered", () => {
  const p = buildProfile({ id: "UCme", title: "Me" }, [
    { title: "Inflation explained simply", tags: ["inflation"], views: 1000, publishedAt: daysAgo(30), privacy: "public" },
    { title: "Budget tax slabs new regime explained", tags: [], views: 0, publishedAt: daysAgo(60), privacy: "private" },
  ], compiled, NOW);
  assert.equal(p.videoCount, 1);
  assert.equal(p.privateCount, 1);
  assert.equal(p.medianViews, 1000);
  assert.deepEqual(p.recent, ["Budget tax slabs new regime explained"]); // private draft counts; old public doesn't
});

test("fetchChannel turns API errors into friendly messages", async () => {
  const quota = async () => ({ ok: false, status: 403, json: async () => ({ error: { errors: [{ reason: "quotaExceeded" }] } }) });
  await assert.rejects(fetchChannel("@x", "KEY", quota), /quota/);
  await assert.rejects(fetchChannel("@x", "", quota), /API key/);
});

test("guessLanguage detects script and Hinglish", () => {
  assert.equal(guessLanguage("", ["महंगाई पर सरकार का जवाब", "बजट 2026 की बातें"]), "hi");
  assert.equal(guessLanguage("", ["Sarkar ka naya tax kya hai", "GST mein kya badla"]), "hi-Latn");
  assert.equal(guessLanguage("", ["Why inflation is back", "The budget explained"]), "en");
  assert.equal(guessLanguage("", ["مہنگائی کی نئی لہر", "بجٹ کا خلاصہ"]), "ur");
});

const videos = [
  { title: "GST ka sach: tax pe tax", tags: ["gst", "tax"], views: 90000, publishedAt: daysAgo(3) },
  { title: "Petrol price aur mehngai", tags: ["petrol", "mehngai"], views: 60000, publishedAt: daysAgo(10) },
  { title: "Budget 2026 me middle class ko kya mila", tags: ["budget", "tax"], views: 50000, publishedAt: daysAgo(20) },
  { title: "Cricket fan vlog", tags: [], views: 5000, publishedAt: daysAgo(30) },
  { title: "Neta ji ka bayan viral", tags: ["neta"], views: 8000, publishedAt: daysAgo(40) },
];

test("buildProfile finds what works on the channel", () => {
  const p = buildProfile({ id: "UCx", title: "Paisa Talks" }, videos, compiled, NOW);
  assert.equal(p.lang, "hi-Latn");
  assert.equal(p.categories.paisa.affinity, 1);
  assert.ok(p.categories.paisa.avgPerf > p.categories.politics.avgPerf);
  assert.ok(p.terms.some(([t]) => t === "tax"));
  assert.equal(p.top[0], "GST ka sach: tax pe tax");
  assert.equal(p.recent.length, 2); // last 14 days only
});

test("rankForChannel prefers matching, trending stories and flags covered ones", () => {
  const p = buildProfile({ id: "UCx", title: "Paisa Talks" }, videos, compiled, NOW);
  const mk = (id, headline, category, score, tags = []) =>
    ({ id, headline, category, score, label: score >= 60 ? "hot" : "rising", items: [], ai: { tags } });
  const clusters = [
    mk("a", "GST council cuts tax on insurance", "paisa", 50, ["gst", "tax", "insurance"]),
    mk("b", "Celebrity wedding photos go viral", "other", 90, ["celebrity", "wedding"]),
    mk("c", "Opposition walks out of Lok Sabha", "politics", 70, ["parliament"]),
  ];
  const ranked = rankForChannel(clusters, p);
  assert.equal(ranked[0].cluster.id, "a");
  assert.ok(!ranked.some((r) => r.cluster.id === "b"), "irrelevant story filtered out");
  assert.ok(ranked[0].reasons.some((r) => r.includes("paisa")));
  assert.equal(coveredBy(mk("d", "GST ka sach tax pe tax badha", "paisa", 40, ["gst", "tax"]), p.recent), "GST ka sach: tax pe tax");
});

test("tokens drops stopwords and short Latin words", () => {
  assert.deepEqual(tokens("Modi ne kaha: GST is a tax!"), ["modi", "kaha", "gst", "tax"]);
});

/* ---------------- worker ---------------- */
const goodBody = {
  lang: "hi-Latn",
  story: { id: "abc123", headlines: ["GST council cuts tax (Mint)"] },
  channel: { id: "UCx", title: "Paisa Talks", topics: ["gst"], titles: ["GST ka sach"] },
};
const env = { GEMINI_API_KEY: "k", ALLOWED_ORIGINS: "https://me.github.io", DAILY_LIMIT_PER_IP: "2" };
function kv() {
  const m = new Map();
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } };
}
const ctx = { waitUntil: (p) => p };
const req = (body, origin = "https://me.github.io") => new Request("https://w.dev/ideas", {
  method: "POST", headers: { Origin: origin, "content-type": "application/json", "CF-Connecting-IP": "1.2.3.4" },
  body: JSON.stringify(body),
});

test("worker languages match the pipeline's languages", () => {
  const langs = JSON.parse(readFileSync(new URL("../docs/data/regions.json", import.meta.url), "utf8")).languages;
  assert.deepEqual(Object.keys(LANGS).sort(), Object.keys(langs).sort());
});

test("worker validates input and output", () => {
  assert.equal(validateInput({ ...goodBody, lang: "xx" }).error, "Unsupported language");
  assert.equal(validateInput({ ...goodBody, story: { id: "a", headlines: [] } }).error, "Story headlines missing");
  assert.equal(validateInput(goodBody).story.headlines.length, 1);
  assert.equal(parseIdeas('{"ideas":[{"title":"a","hook":"b","short_angle":"c"}]}'), null);
  assert.equal(parseIdeas("nope"), null);
});

test("worker end-to-end with fake Gemini, origin check and rate limit", async () => {
  const realFetch = globalThis.fetch;
  let geminiCalls = 0;
  globalThis.fetch = async (url, init) => {
    geminiCalls++;
    assert.match(String(url), /generativelanguage\.googleapis\.com/);
    assert.equal(init.headers["x-goog-api-key"], "k");
    const ideas = [1, 2, 3].map((i) => ({ title: `T${i}`, hook: `H${i}`, short_angle: `S${i}` }));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ ideas }) }] } }] }));
  };
  try {
    const e = { ...env, RATE_KV: kv() };
    const ok = await worker.fetch(req(goodBody), e, ctx);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("access-control-allow-origin"), "https://me.github.io");
    assert.equal((await ok.json()).ideas.length, 3);

    const bad = await worker.fetch(req(goodBody, "https://evil.example"), e, ctx);
    assert.equal(bad.status, 403);

    await worker.fetch(req(goodBody), e, ctx);
    const limited = await worker.fetch(req(goodBody), e, ctx);
    assert.equal(limited.status, 429);
    assert.equal(geminiCalls, 2);

    const pre = await worker.fetch(new Request("https://w.dev/ideas", { method: "OPTIONS", headers: { Origin: "https://me.github.io" } }), e, ctx);
    assert.equal(pre.status, 204);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/* ---------------- channel data, insights, analytics ---------------- */
test("parseDuration handles ISO 8601 durations", () => {
  assert.equal(parseDuration("PT45S"), 45);
  assert.equal(parseDuration("PT1H2M3S"), 3723);
  assert.equal(parseDuration("P1DT1M"), 86460);
  assert.equal(parseDuration("bad"), 0);
});

test("fetchMyChannel pages through uploads (up to 200) and loads playlists", async () => {
  let pages = 0, videoCalls = 0, plCalls = 0;
  const fake = async (url) => {
    const u = new URL(url);
    let body;
    if (u.pathname.endsWith("/channels")) {
      body = { items: [{ id: "UCme", snippet: { title: "Me" }, statistics: { subscriberCount: "1200", viewCount: "50000", videoCount: "130" }, contentDetails: { relatedPlaylists: { uploads: "UUme" } } }] };
    } else if (u.pathname.endsWith("/playlistItems")) {
      pages++;
      const n = pages < 3 ? 50 : 30;
      body = { items: Array.from({ length: n }, (_, i) => ({ contentDetails: { videoId: `v${pages}_${i}` } })), nextPageToken: pages < 3 ? `p${pages}` : undefined };
    } else if (u.pathname.endsWith("/videos")) {
      videoCalls++;
      const ids = u.searchParams.get("id").split(",");
      assert.ok(ids.length <= 50);
      body = { items: ids.map((id, i) => ({ id, snippet: { title: id, publishedAt: daysAgo(i) }, statistics: { viewCount: "10", likeCount: "1", commentCount: "0" }, contentDetails: { duration: "PT59S" }, status: { privacyStatus: "public" } })) };
    } else {
      plCalls++;
      body = { items: [{ id: "PL1", snippet: { title: "Budget series" }, contentDetails: { itemCount: 7 }, status: { privacyStatus: "public" } }] };
    }
    return { ok: true, status: 200, json: async () => body };
  };
  const { channel, videos, playlists } = await fetchMyChannel("T", fake);
  assert.equal(pages, 3);
  assert.equal(videos.length, 130);
  assert.equal(videoCalls, 3);
  assert.equal(plCalls, 1);
  assert.equal(channel.subscribers, 1200);
  assert.equal(videos[0].durationSec, 59);
  assert.deepEqual(playlists[0], { id: "PL1", title: "Budget series", count: 7, privacy: "public", thumb: "" });
});

const mkVid = (title, views, daysBack, durationSec = 600, extra = {}) =>
  ({ id: title, title, tags: [], views, likes: Math.round(views * 0.05), comments: Math.round(views * 0.01), publishedAt: daysAgo(daysBack), durationSec, privacy: "public", ...extra });

test("insights: format split, cadence, follow-ups and playbook", () => {
  const vids = [
    mkVid("Short A", 9000, 1, 40), mkVid("Short B", 8000, 4, 50), mkVid("Short C", 7000, 7, 30),
    mkVid("Long A", 2000, 10), mkVid("Long B", 1500, 13), mkVid("Long C", 1000, 16),
    mkVid("Draft", 0, 0, 0, { privacy: "private" }),
  ];
  const { videos, median: med } = enrich(vids, NOW);
  assert.equal(videos.length, 6, "private excluded");
  const fs = formatSplit(videos);
  assert.equal(fs.best, "short");
  assert.equal(fs.ratio, 5.3);
  const cad = cadence(videos, NOW);
  assert.equal(cad.sinceLast, 1);
  assert.equal(cad.typicalGap, 3);
  // median = 4500, so only Short A (9000 = 2×) is a hit worth a follow-up
  assert.deepEqual(followUps(videos).map((v) => v.title), ["Short A"]);
  const pb = playbook(vids, null, NOW);
  const keys = pb.insights.map((i) => i.key);
  assert.ok(keys.includes("format") && keys.includes("cadence") && keys.includes("engagement"));
  assert.equal(pb.insights.find((i) => i.key === "format").value, "Shorts");
  assert.ok(med > 0);
});

test("insights: next post time lands on the best weekday/slot in the future", () => {
  const best = { day: { index: 2 }, slot: { start: 18 } };   // Tuesday 6pm
  const now = new Date(2026, 10, 25, 12, 0);                   // Wed 25 Nov 2026
  const t = nextPostTime(best, now);
  assert.equal(t.getDay(), 2);
  assert.equal(t.getHours(), 18);
  assert.ok(t > now);
  const months = uploadsByMonth([mkVid("x", 1, 0)], 3, new Date(NOW));
  assert.equal(months.length, 3);
  assert.equal(months[2].count, 1);
});

test("analytics: rows parsing, totals and the full fetch with partial failures", async () => {
  assert.deepEqual(rowsToObjects({ columnHeaders: [{ name: "day" }, { name: "views" }], rows: [["2026-11-01", 5]] }), [{ day: "2026-11-01", views: 5 }]);
  const t = periodTotals([{ views: 100, estimatedMinutesWatched: 300, subscribersGained: 5, subscribersLost: 2, likes: 9, comments: 1, shares: 3 }]);
  assert.equal(t.watchHours, 5);
  assert.equal(t.avgViewDuration, 180);
  assert.equal(t.subscribersNet, 3);

  const now = new Date("2026-11-26T10:00:00Z");
  const calls = [];
  const ok = (names, rows) => ({ ok: true, status: 200, json: async () => ({ columnHeaders: names.map((name) => ({ name })), rows }) });
  const fake = async (url, init) => {
    const u = new URL(url);
    const dims = u.searchParams.get("dimensions");
    calls.push(dims);
    assert.equal(u.searchParams.get("ids"), "channel==MINE");
    assert.equal(init.headers.Authorization, "Bearer TOK");
    if (dims === "day") {
      const rows = [];
      for (let i = 55; i >= 0; i--) {
        const d = new Date(now.getTime() - (i + 1) * 86400000).toISOString().slice(0, 10);
        rows.push([d, i < 28 ? 20 : 10, 60, 1, 0, 2, 0, 1]);
      }
      return ok(["day", "views", "estimatedMinutesWatched", "subscribersGained", "subscribersLost", "likes", "comments", "shares"], rows);
    }
    if (dims === "insightTrafficSourceType") return ok(["insightTrafficSourceType", "views"], [["YT_SEARCH", 300], ["SHORTS", 100]]);
    if (dims === "country") return ok(["country", "views"], [["IN", 350]]);
    if (dims === "ageGroup,gender") return { ok: false, status: 400, json: async () => ({ error: { message: "insufficient data" } }) };
    if (dims === "deviceType") return ok(["deviceType", "views"], [["MOBILE", 380]]);
    return ok(["video", "views", "estimatedMinutesWatched", "averageViewPercentage", "likes", "subscribersGained"], [["vid1", 200, 600, 45.5, 10, 3]]);
  };
  const a = await fetchAnalytics("TOK", fake, now);
  assert.equal(calls.length, 6);
  assert.equal(a.daily.length, 28);
  assert.equal(a.current.views, 28 * 20);
  assert.equal(a.previous.views, 28 * 10);
  assert.equal(a.traffic[0].label, "YouTube search");
  assert.equal(a.devices[0].label, "Mobile");
  assert.deepEqual(a.age, []);
  assert.match(a.errors.demographics, /insufficient data/);
  assert.equal(a.topVideos[0].avgViewPct, 45.5);

  const disabled = async () => ({ ok: false, status: 403, json: async () => ({ error: { message: "YouTube Analytics API has not been used in project 123" } }) });
  const b = await fetchAnalytics("TOK", disabled, now);
  assert.match(b.errors.daily, /isn't enabled/);
  assert.equal(b.current, null);
});

/* ---------------- creator assistant: comments, competitors, studio, /script ---------------- */
test("extractAsks groups questions and requests (English, Hinglish, Hindi), ignores spam and links", () => {
  const c = (text, likes = 0, videoTitle = "GST video") => ({ text, likes, videoTitle, videoId: "v" });
  const asks = extractAsks([
    c("Great video! Please make a video on the new income tax regime", 40),
    c("Bhai new income tax regime pe video banao please", 12, "Budget video"),
    c("Can you explain the new income tax regime for salaried people?", 5),
    c("GST kab kam hoga petrol pe?", 3),
    c("नया टैक्स नियम क्या है? समझाइए", 2),
    c("Nice 👍"),
    c("Check my channel https://spam.example now?"),
  ]);
  assert.equal(asks[0].count, 3);
  assert.match(asks[0].text, /income tax regime/);
  assert.equal(asks[0].text, "Great video! Please make a video on the new income tax regime".split("! ")[1]);
  assert.ok(asks.some((a) => a.text.startsWith("GST kab")));
  assert.ok(asks.some((a) => a.text.includes("क्या")));
  assert.ok(!asks.some((a) => /spam|Nice/.test(a.text)));
  assert.deepEqual(asks[0].videos, ["GST video", "Budget video"]);
});

test("competitors: summary, breakouts and 'already covered'", () => {
  const vid = (title, views, d) => ({ id: title, title, views, publishedAt: daysAgo(d), privacy: "public" });
  const comp = { channel: { id: "UCr", title: "Rival News" }, videos: [
    vid("GST cut on insurance premiums explained", 50000, 1), vid("Budget talk", 4000, 3), vid("Old one", 3000, 40),
    vid("Rail fare hike", 5000, 6), vid("Election update", 4500, 9), vid("Petrol news", 3500, 12),
  ] };
  const s = summarize(comp, NOW);
  assert.equal(s.median, 4250);
  assert.equal(s.outliers.length, 1);
  assert.equal(s.outliers[0].multiple, 11.8);
  assert.equal(s.perWeek, 1.2);
  assert.equal(breakouts([s])[0].channel.title, "Rival News");
  const story = { headline: "GST council cuts tax on insurance premiums", ai: { tags: ["gst", "insurance"] } };
  assert.deepEqual(coveredByCompetitor(story, [s]), { channel: "Rival News", title: "GST cut on insurance premiums explained" });
  assert.equal(coveredByCompetitor({ headline: "Cricket final tonight" }, [s]), null);
});

test("studio: script text round trip and teleprompter text", () => {
  const text = scriptToText({ hook: "Hook line", beats: [{ time: "0-3s", say: "First", onscreen: "WOW" }, { time: "3-8s", say: "Second", broll: "crowd" }], cta: "Comment!" });
  assert.equal(text, "[HOOK] Hook line\n[0-3s] First\n   ↳ On screen: WOW\n[3-8s] Second\n   ↳ B-roll: crowd\n[CTA] Comment!");
  assert.equal(spokenText(text), "Hook line\n\nFirst\n\nSecond\n\nComment!");
  const item = newBoardItem({ title: "X" });
  assert.equal(item.stage, "idea");
  assert.match(item.id, /^b/);
});

test("fetchComments: skips videos with comments off, stops on auth failure", async () => {
  const resp = (status, body) => ({ ok: status < 400, status, json: async () => body });
  const comment = (text, likes) => ({ snippet: { topLevelComment: { snippet: { textDisplay: text, likeCount: likes } } } });
  const fake = async (url) => {
    const v = new URL(url).searchParams.get("videoId");
    assert.equal(new URL(url).searchParams.get("order"), "relevance");
    if (v === "off") return resp(403, { error: { errors: [{ reason: "commentsDisabled" }] } });
    return resp(200, { items: [comment(`Q on ${v}?`, 2)] });
  };
  const r = await fetchComments([{ id: "a", title: "A" }, { id: "off", title: "Off" }, { id: "b", title: "B" }], { token: "T" }, fake);
  assert.equal(r.comments.length, 2);
  assert.equal(r.error, null);
  let calls = 0;
  const denied = async () => { calls++; return resp(403, { error: { errors: [{ reason: "insufficientPermissions" }] } }); };
  const d = await fetchComments([{ id: "a" }, { id: "b" }], { token: "T" }, denied);
  assert.equal(calls, 1, "stops after auth failure");
  assert.match(d.error, /insufficientPermissions/);
});

test("worker /script: validation, prompt grounding and full kit", async () => {
  assert.equal(validateScriptInput({ lang: "xx" }).error, "Unsupported language");
  assert.equal(validateScriptInput({ lang: "en", story: {} }).error, "Story missing");
  const ok = validateScriptInput({ lang: "hi-Latn", format: "nope", tone: "serious", story: { title: "Viewers asked: new tax regime?" } });
  assert.equal(ok.format, "short30");
  assert.equal(ok.channel, null);
  const prompt = buildScriptPrompt(validateScriptInput({ lang: "en", format: "long", story: { headlines: ["GST cut (Mint)"], facts: ["Council cut GST to 5%"] } }));
  assert.match(prompt, /8-10 minute/);
  assert.match(prompt, /Verified facts \(only use these as facts\):\n- Council cut GST to 5%/);
  assert.equal(parseScript('{"titles":["t"],"script":{"beats":[{"say":"a"}]}}'), null);

  const kitJson = {
    titles: ["T1", "T2"], hooks: ["H1"],
    script: { beats: [{ time: "0-3s", say: "a", onscreen: "x", broll: "b" }, { say: "b" }, { say: "c" }], cta: "Sub!" },
    description: "Desc", hashtags: ["gst news", "#tax"], tags: ["gst"], pinned_comment: "Q?", thumbnail_text: ["TAX CUT"],
    repurpose: { instagram_caption: "IG", x_thread: ["1", "2"], community_post: "CP", whatsapp: "WA" },
  };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(kitJson) }] } }] }));
  try {
    const res = await worker.fetch(new Request("https://w.dev/script", {
      method: "POST", headers: { Origin: "https://me.github.io", "content-type": "application/json" },
      body: JSON.stringify({ lang: "en", format: "short60", tone: "satire", story: { id: "s1", headlines: ["GST cut (Mint)"] } }),
    }), { ...env, RATE_KV: kv() }, ctx);
    assert.equal(res.status, 200);
    const { kit } = await res.json();
    assert.deepEqual(kit.hashtags, ["#gstnews", "#tax"]);
    assert.equal(kit.script.beats.length, 3);
    assert.equal(kit.repurpose.x_thread.length, 2);
    const notFound = await worker.fetch(new Request("https://w.dev/other", { method: "POST" }), env, ctx);
    assert.equal(notFound.status, 404);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("charts: niceMax rounds axis maxima", () => {
  assert.equal(niceMax(87), 100);
  assert.equal(niceMax(1234), 2000);
  assert.equal(niceMax(240), 250);
  assert.equal(niceMax(0), 1);
});
