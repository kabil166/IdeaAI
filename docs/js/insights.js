// Channel insights computed from the creator's own videos (+ analytics if any).
// Pure functions: no DOM, testable in Node.

export const SHORT_MAX_SEC = 180;     // YouTube Shorts can be up to 3 minutes
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const SLOTS = [
  { key: "morning", label: "morning (6am–12pm)", from: 6, to: 12, start: 9 },
  { key: "afternoon", label: "afternoon (12–5pm)", from: 12, to: 17, start: 13 },
  { key: "evening", label: "evening (5–10pm)", from: 17, to: 22, start: 18 },
  { key: "night", label: "night (10pm–6am)", from: 22, to: 30, start: 22 },
];

export function median(nums) {
  const s = nums.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (!s.length) return 0;
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const round1 = (n) => Math.round(n * 10) / 10;
const isPublic = (v) => !v.privacy || v.privacy === "public";

/** Public, finished videos with derived fields: perf (× channel median), engagement, isShort. */
export function enrich(videos, now = Date.now()) {
  const pub = videos.filter((v) => isPublic(v) && !v.live && new Date(v.publishedAt).getTime() <= now);
  const med = Math.max(1, median(pub.map((v) => v.views)));
  return {
    median: med,
    videos: pub.map((v) => ({
      ...v,
      perf: v.views / med,
      engagement: v.views ? (v.likes + v.comments) / v.views : 0,
      isShort: v.durationSec > 0 && v.durationSec <= SHORT_MAX_SEC,
      ageDays: (now - new Date(v.publishedAt).getTime()) / 86400000,
    })),
  };
}

function groupPerf(videos, keyFn, minCount) {
  const groups = {};
  for (const v of videos) {
    const k = keyFn(v);
    if (k == null) continue;
    (groups[k] = groups[k] || []).push(v.perf);
  }
  return Object.entries(groups)
    .filter(([, perfs]) => perfs.length >= minCount)
    .map(([key, perfs]) => ({ key, count: perfs.length, perf: median(perfs) }))
    .sort((a, b) => b.perf - a.perf);
}

function slotOf(date) {
  const h = date.getHours();
  return SLOTS.find((s) => (h >= s.from && h < s.to) || (h + 24 >= s.from && h + 24 < s.to)) || SLOTS[3];
}

/** Best weekday + time slot (viewer's local time) by median performance. */
export function bestSlot(videos) {
  const days = groupPerf(videos, (v) => new Date(v.publishedAt).getDay(), 2);
  const slots = groupPerf(videos, (v) => slotOf(new Date(v.publishedAt)).key, 2);
  return {
    day: days.length >= 2 ? { index: Number(days[0].key), name: DAY_NAMES[days[0].key], perf: round1(days[0].perf), count: days[0].count } : null,
    slot: slots.length >= 2 ? { ...SLOTS.find((s) => s.key === slots[0].key), perf: round1(slots[0].perf), count: slots[0].count } : null,
    days, slots,
  };
}

/** Next occurrence of the best day/slot, from now (local time). */
export function nextPostTime(best, now = new Date()) {
  const d = new Date(now);
  const hour = best.slot ? best.slot.start : 18;
  d.setMinutes(0, 0, 0);
  d.setHours(hour);
  if (best.day) {
    let add = (best.day.index - d.getDay() + 7) % 7;
    if (add === 0 && d <= now) add = 7;
    d.setDate(d.getDate() + add);
  } else if (d <= now) {
    d.setDate(d.getDate() + 1);
  }
  return d;
}

/** Shorts vs long-form comparison. */
export function formatSplit(videos) {
  const shorts = videos.filter((v) => v.isShort);
  const longs = videos.filter((v) => !v.isShort);
  const sMed = median(shorts.map((v) => v.views));
  const lMed = median(longs.map((v) => v.views));
  const enough = shorts.length >= 3 && longs.length >= 3;
  let best = null;
  if (enough) best = sMed >= lMed ? "short" : "long";
  else if (shorts.length >= 3 && !longs.length) best = "short";
  else if (longs.length >= 3 && !shorts.length) best = "long";
  return {
    shorts: shorts.length, longs: longs.length, shortsMedian: sMed, longsMedian: lMed,
    best, ratio: enough && Math.min(sMed, lMed) > 0 ? round1(Math.max(sMed, lMed) / Math.min(sMed, lMed)) : null,
  };
}

/** Posting rhythm: typical gap between uploads and days since the last one. */
export function cadence(videos, now = Date.now()) {
  const dates = videos.map((v) => new Date(v.publishedAt).getTime()).sort((a, b) => b - a).slice(0, 11);
  if (!dates.length) return null;
  const gaps = dates.slice(1).map((t, i) => (dates[i] - t) / 86400000);
  return {
    sinceLast: Math.floor((now - dates[0]) / 86400000),
    typicalGap: gaps.length ? Math.max(1, Math.round(median(gaps))) : null,
  };
}

/** Uploads per month for the last N months: [{month: "2026-11", count, views}] */
export function uploadsByMonth(videos, months = 12, now = new Date()) {
  const out = [];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    out.push({ month: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`, date: d, count: 0, views: 0 });
  }
  const byKey = Object.fromEntries(out.map((m) => [m.month, m]));
  for (const v of videos) {
    const d = new Date(v.publishedAt);
    const m = byKey[`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`];
    if (m) { m.count += 1; m.views += v.views; }
  }
  return out;
}

/** Recent hits worth a follow-up: ≥2× median, last 120 days, best first. */
export function followUps(videos, max = 3) {
  return videos.filter((v) => v.perf >= 2 && v.ageDays <= 120).sort((a, b) => b.perf - a.perf).slice(0, max);
}

/**
 * The channel "playbook": a list of insight tiles.
 * Each: {key, title, value, detail, tone: "good"|"warn"|"info"}
 */
export function playbook(rawVideos, analytics, now = Date.now()) {
  const { videos, median: med } = enrich(rawVideos, now);
  const out = [];
  if (!videos.length) return { insights: out, format: null, best: null, cadence: null, median: med };

  const fmt = formatSplit(videos);
  if (fmt.best && fmt.ratio && fmt.ratio >= 1.2) {
    out.push({ key: "format", tone: "good", title: "Best format",
      value: fmt.best === "short" ? "Shorts" : "Long videos",
      detail: `${fmt.best === "short" ? "Shorts" : "Long videos"} get ${fmt.ratio}× the views of ${fmt.best === "short" ? "long videos" : "Shorts"} (median).` });
  } else if (fmt.best) {
    out.push({ key: "format", tone: "info", title: "Format", value: fmt.best === "short" ? "Mostly Shorts" : "Mostly long videos",
      detail: fmt.ratio ? "Shorts and long videos perform about the same." : `Try a few ${fmt.best === "short" ? "long videos" : "Shorts"} to compare.` });
  }

  const best = bestSlot(videos);
  if (best.day) {
    out.push({ key: "day", tone: best.day.perf >= 1.2 ? "good" : "info", title: "Best day to post", value: best.day.name,
      detail: `Videos posted on ${best.day.name} get ${best.day.perf}× your median views (${best.day.count} videos).` });
  }
  if (best.slot) {
    out.push({ key: "slot", tone: best.slot.perf >= 1.2 ? "good" : "info", title: "Best time", value: best.slot.label.split(" (")[0].replace(/^\w/, (c) => c.toUpperCase()),
      detail: `Uploads in the ${best.slot.label} do best (${best.slot.perf}× median, your local time).` });
  }

  const cad = cadence(videos, now);
  if (cad && cad.typicalGap) {
    const late = cad.sinceLast > cad.typicalGap * 1.5;
    out.push({ key: "cadence", tone: late ? "warn" : "good", title: "Posting rhythm",
      value: cad.sinceLast === 0 ? "Posted today" : `${cad.sinceLast} day${cad.sinceLast === 1 ? "" : "s"} since last`,
      detail: late ? `You usually post every ${cad.typicalGap} day${cad.typicalGap === 1 ? "" : "s"}: time for the next one.`
        : `You post about every ${cad.typicalGap} day${cad.typicalGap === 1 ? "" : "s"}. Keep it steady.` });
  }

  const shortT = videos.filter((v) => v.title.length <= 50);
  const longT = videos.filter((v) => v.title.length > 50);
  if (shortT.length >= 3 && longT.length >= 3) {
    const a = median(shortT.map((v) => v.perf));
    const b = median(longT.map((v) => v.perf));
    if (Math.max(a, b) / Math.max(0.01, Math.min(a, b)) >= 1.2) {
      const shorter = a > b;
      out.push({ key: "titles", tone: "info", title: "Titles", value: shorter ? "Keep them short" : "Longer titles win",
        detail: `${shorter ? "Titles of 50 characters or less" : "Titles over 50 characters"} get ${round1(Math.max(a, b) / Math.max(0.01, Math.min(a, b)))}× the views.` });
    }
  }

  const eng = median(videos.map((v) => v.engagement));
  if (eng > 0) {
    out.push({ key: "engagement", tone: eng >= 0.04 ? "good" : "info", title: "Engagement",
      value: `${round1(eng * 100)}%`, detail: "Median (likes + comments) per view. 4%+ is strong." });
  }

  if (analytics && analytics.current && analytics.previous && analytics.previous.views) {
    const ch = (analytics.current.views - analytics.previous.views) / analytics.previous.views;
    out.push({ key: "growth", tone: ch >= 0 ? "good" : "warn", title: "Views, last 28 days",
      value: `${ch >= 0 ? "▲" : "▼"} ${Math.abs(Math.round(ch * 100))}%`, detail: "Compared with the 28 days before." });
  }
  if (analytics && analytics.traffic && analytics.traffic.length) {
    const total = analytics.traffic.reduce((s, t) => s + t.value, 0) || 1;
    const top = analytics.traffic[0];
    out.push({ key: "traffic", tone: "info", title: "Top traffic source", value: top.label,
      detail: `${Math.round((top.value / total) * 100)}% of views. ${top.label === "YouTube search" ? "Searchable titles pay off." : top.label === "Shorts feed" ? "Shorts are your discovery engine." : top.label === "Suggested videos" ? "Strong thumbnails + topics that match big videos help." : ""}`.trim() });
  }
  if (analytics && analytics.countries && analytics.countries.length) {
    out.push({ key: "audience", tone: "info", title: "Top audience", value: analytics.countries[0].label,
      detail: analytics.age && analytics.age.length
        ? `Largest age group: ${[...analytics.age].sort((a, b) => b.value - a.value)[0].label}.` : "Biggest country by views." });
  }

  return { insights: out, format: fmt, best, cadence: cad, median: med };
}
