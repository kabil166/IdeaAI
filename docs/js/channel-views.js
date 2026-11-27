// Channel views: Analytics and My videos. Pure render functions: they get a
// ctx (data + helpers + actions) and return DOM nodes.
import { lineChart, columnChart, barList } from "./charts.js";
import { enrich, uploadsByMonth, formatSplit, bestSlot, median } from "./insights.js";
import { PERIOD_DAYS } from "./analytics.js";

const pct = (n) => `${Math.round(n)}%`;

export function fmtDuration(sec) {
  sec = Math.round(sec || 0);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

function delta(el, cur, prev, label = `vs previous ${PERIOD_DAYS} days`) {
  if (prev == null || !Number.isFinite(prev) || prev === 0) return el("span", { class: "kpi-sub" }, label.replace("vs", "no data for"));
  const ch = (cur - prev) / Math.abs(prev);
  const cls = Math.abs(ch) < 0.005 ? "flat" : ch > 0 ? "up" : "down";
  const arrow = cls === "up" ? "▲" : cls === "down" ? "▼" : "■";
  const word = cls === "up" ? "up" : cls === "down" ? "down" : "flat";
  return el("span", { class: `delta ${cls}` }, `${arrow} ${Math.abs(Math.round(ch * 100))}% ${word} `,
    el("span", { class: "kpi-sub" }, label));
}

function kpi(el, icon, iconName, label, value, extra) {
  return el("div", { class: "kpi" },
    el("span", { class: "kpi-label" }, icon(iconName, 16), label),
    el("span", { class: "kpi-value" }, value),
    extra);
}

function panel(el, title, sub, body, cls = "") {
  return el("section", { class: `panel ${cls}`.trim() },
    el("h3", null, title), sub && el("p", { class: "panel-sub" }, sub), body);
}

function emptyPanelBody(el, text) {
  return el("p", { class: "muted small" }, text);
}

/* ------------------------------------------------------------------ hero */
function hero(ctx) {
  const { el, icon, data, fmt, safeUrl, actions } = ctx;
  const c = data.channel;
  const banner = safeUrl(c.banner);
  const thumb = safeUrl(c.thumb);
  const joined = c.createdAt ? new Date(c.createdAt).toLocaleDateString(undefined, { month: "short", year: "numeric" }) : "";
  const meta = [c.handle, c.country && ctx.countryLabel(c.country), joined && `Joined ${joined}`].filter(Boolean).join(" · ");
  const ytUrl = `https://www.youtube.com/channel/${encodeURIComponent(c.id)}`;
  return el("section", { class: "hero" },
    el("div", { class: "hero-banner" }, banner && el("img", { src: banner, alt: "", style: "width:100%;height:100%;object-fit:cover;display:block" })),
    el("div", { class: "hero-body" },
      el("img", { class: "hero-avatar", src: thumb || "", alt: "" }),
      el("div", { class: "hero-info" },
        el("h2", null, c.title),
        el("p", null, meta),
        el("p", null, data.source === "google" ? "✓ Connected with Google" : "Connected by link (public data)",
          ` · data from ${ctx.timeAgo(data.fetchedAt)}`)),
      el("div", { class: "hero-actions" },
        el("a", { class: "btn", href: ytUrl, target: "_blank", rel: "noopener noreferrer" }, icon("external", 16), "YouTube"),
        data.source === "google" && el("a", { class: "btn", href: "https://studio.youtube.com/", target: "_blank", rel: "noopener noreferrer" }, icon("external", 16), "Studio"),
        actions.canRefresh && el("button", { class: "btn", type: "button", disabled: ctx.busy, onclick: actions.refresh },
          icon("refresh", 16), ctx.busy ? "Refreshing…" : "Refresh"),
        el("button", { class: "btn ghost", type: "button", onclick: actions.disconnect }, icon("logout", 16), "Disconnect"))),
    c.description && el("p", { class: "hero-desc", dir: "auto" }, c.description));
}

function channelKpis(ctx) {
  const { el, icon, data, fmt } = ctx;
  const c = data.channel;
  return el("div", { class: "kpis" },
    kpi(el, icon, "users", "Subscribers", c.subscribers == null ? "Hidden" : fmt(c.subscribers)),
    kpi(el, icon, "eye", "Total views", fmt(c.totalViews)),
    kpi(el, icon, "video", "Videos", fmt(c.videoCount), el("span", { class: "kpi-sub" }, `${data.videos.length} analysed`)),
    kpi(el, icon, "list", "Playlists", fmt((data.playlists || []).length)),
    kpi(el, icon, "eye", "Avg views / video", fmt(c.videoCount ? c.totalViews / c.videoCount : 0)));
}

/* ------------------------------------------------------------------ analytics api */
function analyticsSection(ctx) {
  const { el, icon, data, fmt } = ctx;
  const a = data.analytics;
  const nodes = [];
  if (data.source !== "google") {
    nodes.push(el("div", { class: "notice" }, "Connected by link, so only public data is shown. ",
      ctx.config.googleClientId ? el("a", { href: "#", onclick: (e) => { e.preventDefault(); ctx.actions.connect(); } }, "Sign in with Google") : "Sign in with Google",
      " to see watch time, subscribers, traffic sources and audience."));
    return nodes;
  }
  if (!data.analyticsGranted) {
    nodes.push(el("div", { class: "notice warn" },
      "Analytics access wasn't allowed. Press Refresh and tick \"View YouTube Analytics reports\" to see watch time, audience and traffic."));
    return nodes;
  }
  if (!a || !a.current) {
    const err = a && a.errors && (a.errors.daily || a.errors.all);
    nodes.push(el("div", { class: "notice warn" }, err ? `Analytics unavailable: ${err}` : "No analytics data for the last 28 days yet."));
    return nodes;
  }

  const cur = a.current;
  const prev = a.previous || {};
  const range = `${new Date(a.range.startDate).toLocaleDateString(undefined, { day: "numeric", month: "short" })} – ${new Date(a.range.endDate).toLocaleDateString(undefined, { day: "numeric", month: "short" })}`;
  nodes.push(el("div", { class: "section-head" },
    el("div", null, el("h2", null, `Last ${PERIOD_DAYS} days`), el("p", null, `${range} · YouTube Analytics (2–3 day delay is normal)`))));
  nodes.push(el("div", { class: "kpis" },
    kpi(el, icon, "eye", "Views", fmt(cur.views), delta(el, cur.views, prev.views)),
    kpi(el, icon, "clock", "Watch time (hours)", fmt(cur.watchHours), delta(el, cur.watchHours, prev.watchHours)),
    kpi(el, icon, "clock", "Avg view duration", fmtDuration(cur.avgViewDuration), delta(el, cur.avgViewDuration, prev.avgViewDuration)),
    kpi(el, icon, "users", "Subscribers", `${cur.subscribersNet >= 0 ? "+" : "−"}${fmt(Math.abs(cur.subscribersNet))}`,
      el("span", { class: "kpi-sub" }, `+${fmt(cur.subscribersGained)} gained · −${fmt(cur.subscribersLost)} lost`)),
    kpi(el, icon, "heart", "Likes", fmt(cur.likes), delta(el, cur.likes, prev.likes)),
    kpi(el, icon, "comment", "Comments", fmt(cur.comments), delta(el, cur.comments, prev.comments)),
    kpi(el, icon, "external", "Shares", fmt(cur.shares), delta(el, cur.shares, prev.shares))));

  const dayLabel = (d) => new Date(`${d}T00:00:00`).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const total = (list) => list.reduce((s, x) => s + x.value, 0) || 1;
  const share = (list) => list.map((x) => ({ label: x.label, value: (x.value / total(list)) * 100 }));
  const byId = Object.fromEntries(data.videos.map((v) => [v.id, v]));

  const topTable = a.topVideos.length
    ? el("div", { class: "table-wrap" }, el("table", { class: "data" },
      el("tr", null, el("th", null, "Video"), el("th", { class: "num" }, "Views"), el("th", { class: "num" }, "Watch h"),
        el("th", { class: "num" }, "Avg % viewed"), el("th", { class: "num" }, "Likes"), el("th", { class: "num" }, "Subs")),
      a.topVideos.map((t) => el("tr", null,
        el("td", { class: "t", dir: "auto", title: (byId[t.id] && byId[t.id].title) || t.id },
          el("a", { href: `https://www.youtube.com/watch?v=${encodeURIComponent(t.id)}`, target: "_blank", rel: "noopener noreferrer" },
            (byId[t.id] && byId[t.id].title) || t.id)),
        el("td", { class: "num" }, fmt(t.views)), el("td", { class: "num" }, fmt(t.watchHours)),
        el("td", { class: "num" }, pct(t.avgViewPct)), el("td", { class: "num" }, fmt(t.likes)),
        el("td", { class: "num" }, `+${fmt(t.subscribers)}`)))))
    : emptyPanelBody(el, "No video data for this period.");

  nodes.push(el("div", { class: "panels" },
    panel(el, "Daily views", "Hover or use ← → on the chart for exact values.",
      lineChart(a.daily.map((d) => ({ label: dayLabel(d.day), value: d.views })), { fmt, name: "Views" }), "wide"),
    panel(el, "Traffic sources", "Share of views by where viewers found you.",
      a.traffic.length ? barList(share(a.traffic).slice(0, 8), { fmt: pct }) : emptyPanelBody(el, "Not enough data yet.")),
    panel(el, "Top countries", "Views by country.",
      a.countries.length ? barList(a.countries.slice(0, 8), { fmt }) : emptyPanelBody(el, "Not enough data yet.")),
    panel(el, "Devices", "Share of views by device.",
      a.devices.length ? barList(share(a.devices), { fmt: pct }) : emptyPanelBody(el, "Not enough data yet.")),
    panel(el, "Audience age", "Share of signed-in viewers. YouTube hides this for small audiences.",
      a.age.length ? barList(a.age, { fmt: pct, max: 100 }) : emptyPanelBody(el, "YouTube shows demographics only when the audience is large enough.")),
    panel(el, "Audience gender", "Share of signed-in viewers.",
      a.gender.length ? barList(a.gender, { fmt: pct, max: 100 }) : emptyPanelBody(el, "YouTube shows demographics only when the audience is large enough.")),
    panel(el, "Top videos this period", "Ranked by views in the last 28 days.", topTable, "wide")));
  return nodes;
}

/* ------------------------------------------------------------------ from videos */
function videoSection(ctx) {
  const { el, icon, data, fmt } = ctx;
  const { videos, median: med } = enrich(data.videos);
  if (!videos.length) return [];
  const monthLabel = (m) => m.date.toLocaleDateString(undefined, { month: "short", year: "2-digit" });
  const months = uploadsByMonth(videos, 12);
  const fs = formatSplit(videos);
  const best = bestSlot(videos);
  const recent10 = videos.slice(0, 10);
  const last30 = videos.filter((v) => v.ageDays <= 30).length;
  const engagement = median(videos.map((v) => v.engagement)) * 100;

  return [
    el("div", { class: "section-head" },
      el("div", null, el("h2", null, "From your videos"), el("p", null, `Based on your ${videos.length} most recent public videos.`))),
    el("div", { class: "kpis" },
      kpi(el, icon, "eye", "Median views", fmt(med)),
      kpi(el, icon, "eye", "Avg views, last 10", fmt(recent10.reduce((s, v) => s + v.views, 0) / Math.max(1, recent10.length))),
      kpi(el, icon, "heart", "Engagement", `${Math.round(engagement * 10) / 10}%`, el("span", { class: "kpi-sub" }, "(likes + comments) / views")),
      kpi(el, icon, "video", "Uploads, last 30 days", String(last30)),
      kpi(el, icon, "play", "Shorts / long", `${fs.shorts} / ${fs.longs}`)),
    el("div", { class: "panels" },
      panel(el, "Uploads per month", "Last 12 months.",
        columnChart(months.map((m) => ({ label: monthLabel(m), short: monthLabel(m).split(" ")[0], value: m.count })), { fmt: (v) => String(Math.round(v)), name: "Uploads" })),
      panel(el, "Best day to post", "Median views vs your channel median (×), by weekday you posted.",
        best.days.length ? barList(best.days.map((d) => ({ label: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.key], value: d.perf })), { fmt: (v) => `${Math.round(v * 10) / 10}×` })
          : emptyPanelBody(el, "Post on a few different days to compare.")),
      panel(el, "Shorts vs long videos", "Median views per video.",
        (fs.shorts || fs.longs) ? barList([
          { label: `Shorts (${fs.shorts})`, value: fs.shortsMedian },
          { label: `Long videos (${fs.longs})`, value: fs.longsMedian },
        ], { fmt }) : emptyPanelBody(el, "No data.")),
      panel(el, "Most viewed videos", "All time, among recent uploads.",
        barList([...videos].sort((a, b) => b.views - a.views).slice(0, 8).map((v) => ({ label: v.title, value: v.views })), { fmt }))),
  ];
}

export function renderAnalytics(ctx) {
  if (!ctx.data) {
    return [ctx.el("div", { class: "notice warn" },
      "Your channel was connected with an older version. Press Refresh to load full channel data.",
      ctx.actions.canRefresh && ctx.el("button", { class: "btn", type: "button", style: "margin-left:8px", onclick: ctx.actions.refresh }, "Refresh"))];
  }
  return [hero(ctx), channelKpis(ctx), ...analyticsSection(ctx), ...videoSection(ctx)];
}

/* ------------------------------------------------------------------ my videos */
const SORTS = {
  newest: { label: "Newest", fn: (a, b) => new Date(b.publishedAt) - new Date(a.publishedAt) },
  views: { label: "Most viewed", fn: (a, b) => b.views - a.views },
  perf: { label: "Best vs median", fn: (a, b) => (b.perf || 0) - (a.perf || 0) },
  likes: { label: "Most liked", fn: (a, b) => b.likes - a.likes },
  comments: { label: "Most comments", fn: (a, b) => b.comments - a.comments },
  engagement: { label: "Most engaging", fn: (a, b) => (b.engagement || 0) - (a.engagement || 0) },
};
const FILTERS = {
  all: { label: "All", fn: () => true },
  long: { label: "Long videos", fn: (v) => !v.isShort },
  shorts: { label: "Shorts", fn: (v) => v.isShort },
  private: { label: "Private / unlisted", fn: (v) => v.privacy !== "public" },
};

export function renderVideos(ctx) {
  const { el, icon, data, fmt, safeUrl, prefs, setPref, q } = ctx;
  if (!data) return renderAnalytics(ctx);
  const { median: med } = enrich(data.videos);
  const all = data.videos.map((v) => ({
    ...v,
    isShort: v.durationSec > 0 && v.durationSec <= 180,
    perf: v.privacy === "public" ? v.views / med : null,
    engagement: v.views ? (v.likes + v.comments) / v.views : 0,
  }));
  const filter = FILTERS[prefs.videoFilter] ? prefs.videoFilter : "all";
  const sort = SORTS[prefs.videoSort] ? prefs.videoSort : "newest";
  const query = (q || "").trim().toLowerCase();
  const shown = all.filter(FILTERS[filter].fn)
    .filter((v) => !query || v.title.toLowerCase().includes(query) || v.tags.some((t) => t.toLowerCase().includes(query)))
    .sort(SORTS[sort].fn);

  const toolbar = el("div", { class: "toolbar" },
    Object.entries(FILTERS).map(([k, f]) => el("button", {
      class: `chip${filter === k ? " active" : ""}`, type: "button", onclick: () => setPref("videoFilter", k),
    }, `${f.label} (${all.filter(f.fn).length})`)),
    el("span", { class: "sep" }),
    el("select", { "aria-label": "Sort videos", onchange: (e) => setPref("videoSort", e.target.value) },
      Object.entries(SORTS).map(([k, s]) => el("option", { value: k, selected: sort === k }, s.label))));

  const card = (v) => {
    const href = v.privacy === "public" || v.privacy === "unlisted"
      ? `https://www.youtube.com/watch?v=${encodeURIComponent(v.id)}`
      : `https://studio.youtube.com/video/${encodeURIComponent(v.id)}/edit`;
    const when = v.scheduledAt && new Date(v.scheduledAt) > new Date()
      ? `Scheduled ${new Date(v.scheduledAt).toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}`
      : ctx.timeAgo(v.publishedAt);
    return el("article", { class: "vcard" },
      el("a", { class: "vthumb", href, target: "_blank", rel: "noopener noreferrer", "aria-label": v.title },
        safeUrl(v.thumb) && el("img", { src: safeUrl(v.thumb), alt: "", loading: "lazy" }),
        v.privacy !== "public" && el("span", { class: "priv" }, v.privacy),
        v.durationSec > 0 && el("span", { class: "dur" }, v.isShort ? `Short · ${fmtDuration(v.durationSec)}` : fmtDuration(v.durationSec))),
      el("div", { class: "vbody" },
        el("h3", { class: "vtitle", dir: "auto" }, el("a", { href, target: "_blank", rel: "noopener noreferrer" }, v.title)),
        el("div", { class: "vstats" },
          el("span", { title: "Views" }, icon("eye", 14), fmt(v.views)),
          el("span", { title: "Likes" }, icon("heart", 14), fmt(v.likes)),
          el("span", { title: "Comments" }, icon("comment", 14), fmt(v.comments)),
          v.perf != null && el("span", { class: `perf ${v.perf >= 1 ? "up" : "down"}`, title: "Views vs your channel median" },
            `${Math.round(v.perf * 10) / 10}×`)),
        el("span", { class: "muted small" }, when)));
  };

  const nodes = [
    el("div", { class: "section-head" },
      el("div", null, el("h2", null, `${shown.length} video${shown.length === 1 ? "" : "s"}`),
        el("p", null, `Most recent ${data.videos.length} uploads${data.source === "google" ? ", including private and unlisted" : ""}. × = views vs your channel median.`))),
    toolbar,
    shown.length ? el("div", { class: "grid-cards" }, shown.map(card)) : el("div", { class: "empty" }, el("strong", null, "No videos match"), "Try another filter or search."),
  ];
  const pls = data.playlists || [];
  if (pls.length) {
    nodes.push(el("div", { class: "section-head" }, el("div", null, el("h2", null, `Playlists (${pls.length})`))),
      el("div", { class: "playlists" }, pls.map((p) => el("a", {
        class: "pl", href: `https://www.youtube.com/playlist?list=${encodeURIComponent(p.id)}`, target: "_blank", rel: "noopener noreferrer",
      },
      safeUrl(p.thumb) ? el("img", { src: safeUrl(p.thumb), alt: "", loading: "lazy" }) : el("span", { class: "pl-ph" }),
      el("div", null, el("strong", { dir: "auto" }, p.title), el("span", { class: "muted small" }, `${p.count} videos${p.privacy !== "public" ? ` · ${p.privacy}` : ""}`))))));
  }
  return nodes;
}
