// Channel profiling and "For You" ranking. Pure functions (no DOM), so they
// run in the browser and in Node tests alike.

const STOPWORDS = new Set((
  // English
  "the and for with from this that what why how who will are was were has have had not you your our " +
  "after over into new video videos shorts short live news today latest full part episode about just " +
  "can could should would its it's his her their they them there here when where than then more most " +
  "very big also only all any one two three out off now vs per via " +
  // Hinglish (Roman)
  "hai hain kya kyu kyun kaise aur nahi nahin bhi par pe mein me ko ka ki ke se ne tha thi ho hoga hogi " +
  "wala wali wale sab ab ye yeh wo woh karo kar gaya gayi gaye raha rahi rahe liye diya diye kiya hua hui " +
  // Hindi (Devanagari)
  "है हैं का की के में से को ने और पर यह वह भी नहीं क्या कैसे लिए ही तो था थी थे हो एक इस उस कर गया गई"
).split(" "));

const HINGLISH_MARKERS = new Set("hai hain kya kyun kaise nahi mein ka ki ke ko aur bhi sab".split(" "));

/** Lowercase, keep letters/marks/digits from every script, collapse spaces. */
export function normalize(text) {
  return String(text || "").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

/** Meaningful tokens: no stopwords; Latin tokens need 3+ chars. */
export function tokens(text) {
  return normalize(text).split(" ").filter((t) => {
    if (!t || STOPWORDS.has(t)) return false;
    return /^[a-z0-9]+$/.test(t) ? t.length >= 3 : t.length >= 2;
  });
}

/** Compile regions.json "categories" keywords. Latin = whole word (+s/es), others = substring. */
export function compileCategories(categories) {
  const out = {};
  for (const [cat, kws] of Object.entries(categories || {})) {
    out[cat] = kws.map((kw) => {
      const n = normalize(kw);
      if (/^[a-z0-9 ]+$/.test(n)) {
        const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?<![a-z0-9])${esc}(?:s|es)?(?![a-z0-9])`);
      }
      return n;
    });
  }
  return out;
}

/** First matching category in priority order, else "other". */
export function classify(text, compiled) {
  const norm = normalize(text);
  for (const [cat, pats] of Object.entries(compiled)) {
    if (pats.some((p) => (typeof p === "string" ? norm.includes(p) : p.test(norm)))) return cat;
  }
  return "other";
}

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  if (!s.length) return 0;
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Guess which description language suits the channel (codes from regions.json). */
export function guessLanguage(channelLang, titles) {
  const text = titles.join(" ");
  const deva = (text.match(/\p{Script=Devanagari}/gu) || []).length;
  const arab = (text.match(/\p{Script=Arabic}/gu) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  const total = deva + arab + latin || 1;
  const words = normalize(text).split(" ");
  const hinglish = words.filter((w) => HINGLISH_MARKERS.has(w)).length / (words.length || 1);
  const lang = String(channelLang || "").toLowerCase();

  if (arab / total > 0.4 || lang.startsWith("ur")) return "ur";
  if (deva / total > 0.4) return "hi";
  if (lang.startsWith("hi") || hinglish > 0.04) return "hi-Latn";
  return "en";
}

/**
 * Build a compact, storable channel profile from public video data.
 * videos: [{title, tags, views, publishedAt, lang, privacy?}]
 * Performance stats use public videos only; recent private/unlisted/scheduled
 * uploads (owner sign-in) still count for "already covered".
 */
export function buildProfile(channel, allVideos, compiled, now = Date.now()) {
  const isPublic = (v) => !v.privacy || v.privacy === "public";
  const videos = allVideos.filter(isPublic);
  const med = Math.max(1, median(videos.map((v) => v.views)));
  const termWeights = new Map();
  const cats = {};

  for (const v of videos) {
    const ageDays = (now - new Date(v.publishedAt).getTime()) / 86400000;
    const perf = Math.min(4, Math.max(0.25, v.views / med));
    const w = perf * (ageDays <= 90 ? 1 : 0.5);
    const terms = new Set([...tokens(v.title), ...(v.tags || []).flatMap(tokens)]);
    for (const t of terms) termWeights.set(t, (termWeights.get(t) || 0) + w);

    const cat = classify(`${v.title} ${(v.tags || []).join(" ")}`, compiled);
    cats[cat] = cats[cat] || { count: 0, perfSum: 0, weight: 0 };
    cats[cat].count += 1;
    cats[cat].perfSum += perf;
    cats[cat].weight += w;
  }

  // Topic terms: drop one-off words, normalise so the strongest term = 1.
  const ranked = [...termWeights.entries()]
    .filter(([, w]) => videos.length < 8 || w >= 1.5)
    .sort((a, b) => b[1] - a[1]).slice(0, 80);
  const maxW = ranked.length ? ranked[0][1] : 1;
  const terms = ranked.map(([t, w]) => [t, Math.round((w / maxW) * 100) / 100]);

  const maxCat = Math.max(0, ...Object.entries(cats).filter(([c]) => c !== "other").map(([, v]) => v.weight));
  const categories = {};
  for (const [cat, v] of Object.entries(cats)) {
    categories[cat] = {
      count: v.count,
      avgPerf: Math.round((v.perfSum / v.count) * 10) / 10,
      affinity: cat === "other" || !maxCat ? 0 : Math.round((v.weight / maxCat) * 100) / 100,
    };
  }

  const top = [...videos].sort((a, b) => b.views - a.views).slice(0, 10).map((v) => v.title);

  const recent = allVideos
    .filter((v) => !isPublic(v) || now - new Date(v.publishedAt).getTime() <= 14 * 86400000)
    .map((v) => v.title).slice(0, 30);

  const langVotes = {};
  for (const v of videos) if (v.lang) langVotes[v.lang] = (langVotes[v.lang] || 0) + 1;
  const topLang = Object.entries(langVotes).sort((a, b) => b[1] - a[1])[0];

  return {
    id: channel.id,
    title: channel.title,
    handle: channel.handle || "",
    thumb: channel.thumb || "",
    fetchedAt: new Date(now).toISOString(),
    videoCount: videos.length,
    privateCount: allVideos.length - videos.length,
    medianViews: med,
    lang: guessLanguage(channel.lang || (topLang && topLang[0]), videos.map((v) => v.title)),
    terms,
    categories,
    recent,
    top,
  };
}

function clusterTokens(c) {
  const ai = c.ai || {};
  const texts = [c.headline, ...(c.items || []).slice(0, 5).map((i) => i.title), ...(ai.tags || [])];
  return new Set(texts.flatMap(tokens));
}

/** Did the channel already cover this story recently? Returns the video title or null. */
export function coveredBy(c, recentTitles) {
  const story = new Set([...tokens(c.headline), ...((c.ai && c.ai.tags) || []).flatMap(tokens)]);
  for (const title of recentTitles || []) {
    const t = new Set(tokens(title));
    const shared = [...t].filter((x) => story.has(x)).length;
    if (shared >= 3 && shared / Math.min(t.size, story.size) >= 0.5) return title;
  }
  return null;
}

/**
 * Rank clusters for a channel. Returns [{cluster, fit, rank, reasons, covered}] best first.
 * fit (0-1): how well the story matches the channel; rank also weighs trending score.
 */
export function rankForChannel(clusters, profile, minFit = 0.1) {
  const weights = new Map(profile.terms);
  const out = [];
  for (const c of clusters) {
    const matched = [...clusterTokens(c)].filter((t) => weights.has(t))
      .sort((a, b) => weights.get(b) - weights.get(a));
    const termScore = Math.min(1, matched.reduce((s, t) => s + weights.get(t), 0) / 1.5);
    const cat = profile.categories[c.category];
    const catAff = cat ? cat.affinity : 0;
    const fit = 0.55 * catAff + 0.45 * termScore;
    if (fit < minFit) continue;

    const reasons = [];
    if (c.label === "hot") reasons.push("🔥 Trending now");
    if (catAff > 0 && cat) {
      reasons.push(cat.avgPerf >= 1.2
        ? `Your ${c.category} videos get ${cat.avgPerf}× your median views`
        : `You often cover ${c.category}`);
    }
    if (matched.length) reasons.push(`Matches your topics: ${matched.slice(0, 4).join(", ")}`);

    out.push({
      cluster: c,
      fit: Math.round(fit * 100) / 100,
      rank: (c.score / 100) * (0.25 + 0.75 * fit),
      reasons,
      covered: coveredBy(c, profile.recent),
    });
  }
  return out.sort((a, b) => b.rank - a.rank);
}
