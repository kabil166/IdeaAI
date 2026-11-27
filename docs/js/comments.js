// "Your viewers are asking": turn top comments into grouped questions / requests.
// Pure functions, no AI. Only short anonymous snippets are kept (no author names).
import { tokens } from "./match.js";

const QUESTION_START = /^(what|why|how|when|who|which|where|is|are|can|could|should|will|would|do|does|did|kya|kyu|kyun|kyon|kaise|kab|kaun|kitna|kitne|kidhar|kahan|क्या|क्यों|कैसे|कब|कौन|कितना|कितने|कहां|कहाँ)\b/iu;
const REQUEST = /(please (make|do|cover|explain)|make (a )?video|video (on|about|banao|bnao|banaiye|chahiye)|explain|part ?2|next video|cover this|update (on|do)|batao|bataiye|samjhao|वीडियो बनाओ|वीडियो बनाइए|बताइए|बताओ|समझाइए|अगला वीडियो)/iu;
const URL_RE = /https?:\/\/|www\./i;

/** Split a comment into candidate sentences that are questions or requests. */
export function askSentences(text) {
  return String(text || "")
    .split(/(?<=[?？!।\n])\s*|\n+/u)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 12 && s.length <= 240 && !URL_RE.test(s))
    .filter((s) => s.includes("?") || s.includes("？") || QUESTION_START.test(s) || REQUEST.test(s));
}

function similar(a, b) {
  const shared = [...a].filter((t) => b.has(t)).length;
  return shared >= 2 && shared / Math.min(a.size, b.size) >= 0.5;
}

/**
 * Group similar asks. comments: [{text, likes, videoId, videoTitle}]
 * Returns [{text, count, likes, videos: [title], examples: [text]}] best first.
 */
export function extractAsks(comments, max = 12) {
  const groups = [];
  for (const c of comments) {
    for (const sentence of askSentences(c.text)) {
      const toks = new Set(tokens(sentence));
      if (toks.size < 2) continue;
      const g = groups.find((x) => similar(x.toks, toks));
      if (g) {
        g.count += 1;
        g.likes += c.likes || 0;
        if (!g.videos.includes(c.videoTitle)) g.videos.push(c.videoTitle);
        if (g.examples.length < 3 && !g.examples.includes(sentence)) g.examples.push(sentence);
        if ((c.likes || 0) > g.bestLikes) { g.text = sentence; g.bestLikes = c.likes || 0; }
        toks.forEach((t) => g.toks.add(t));
      } else {
        groups.push({ text: sentence, count: 1, likes: c.likes || 0, bestLikes: c.likes || 0, toks, videos: [c.videoTitle], examples: [sentence] });
      }
    }
  }
  return groups
    .map((g) => ({ text: g.text, count: g.count, likes: g.likes, videos: g.videos.slice(0, 3), examples: g.examples, score: g.count * 3 + Math.log2(1 + g.likes) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, max);
}
