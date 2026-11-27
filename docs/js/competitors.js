// Competitor watch: what's working for other channels in your niche. Pure functions.
import { median } from "./insights.js";
import { coveredBy } from "./match.js";

/** Per-channel summary: median views, uploads/week, breakout videos (≥ 3× their median, last 30 days). */
export function summarize(comp, now = Date.now()) {
  const vids = (comp.videos || []).filter((v) => !v.live && (!v.privacy || v.privacy === "public"));
  const med = Math.max(1, median(vids.map((v) => v.views)));
  const last30 = vids.filter((v) => now - new Date(v.publishedAt).getTime() <= 30 * 86400000);
  const outliers = last30
    .map((v) => ({ ...v, multiple: Math.round((v.views / med) * 10) / 10 }))
    .filter((v) => v.multiple >= 3 && v.views >= 1000)
    .sort((a, b) => b.multiple - a.multiple);
  return {
    channel: comp.channel,
    median: med,
    perWeek: Math.round((last30.length / (30 / 7)) * 10) / 10,
    latest: vids[0] || null,
    outliers,
    recent: vids.filter((v) => now - new Date(v.publishedAt).getTime() <= 3 * 86400000),
  };
}

/** All breakout videos across competitors, best first. */
export function breakouts(summaries, max = 8) {
  return summaries.flatMap((s) => s.outliers.map((v) => ({ ...v, channel: s.channel })))
    .sort((a, b) => b.multiple - a.multiple)
    .slice(0, max);
}

/** Which competitor (if any) covered this story in the last 3 days: {channel, title} or null. */
export function coveredByCompetitor(cluster, summaries) {
  for (const s of summaries) {
    const hit = coveredBy(cluster, s.recent.map((v) => v.title));
    if (hit) return { channel: s.channel.title, title: hit };
  }
  return null;
}
