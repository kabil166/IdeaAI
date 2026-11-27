"""AI enrichment: multi-language descriptions, topic tags, category and video ideas.

Only headlines + source names are sent to the model (never article text).
Results are cached in state.json by cluster id, so each story is processed
once. The provider lives entirely in `gemini_generate`; swap that function
to use another model.
"""

from __future__ import annotations

import json
import logging
import os
import time
from datetime import datetime, timedelta
from typing import Any, Callable

from . import config
from .store import from_iso, to_iso

log = logging.getLogger(__name__)

Generate = Callable[[str], Any]   # prompt -> parsed JSON


class AIStop(Exception):
    """Raised when the provider says stop (rate limit / quota): end AI for this run."""


# --------------------------------------------------------------------------
# Provider
# --------------------------------------------------------------------------
def gemini_generator() -> Generate | None:
    """Return a prompt->JSON function backed by Gemini, or None if not configured."""
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not key:
        return None
    from google import genai
    from google.genai import errors, types

    client = genai.Client(api_key=key)
    model = os.environ.get("GEMINI_MODEL", "").strip() or config.DEFAULT_GEMINI_MODEL
    gen_config = types.GenerateContentConfig(response_mime_type="application/json", temperature=0.5)

    def gemini_generate(prompt: str) -> Any:
        try:
            resp = client.models.generate_content(model=model, contents=prompt, config=gen_config)
        except errors.APIError as exc:
            if exc.code == 429:
                raise AIStop(f"Gemini rate limit/quota: {exc.message}") from exc
            raise
        return json.loads(resp.text or "")

    log.info("AI enabled (model %s)", model)
    return gemini_generate


# --------------------------------------------------------------------------
# Prompts
# --------------------------------------------------------------------------
def _story_payload(cl: dict[str, Any]) -> dict[str, Any]:
    """Minimal story context for the model: headlines with their sources."""
    items = cl["items"][: config.AI_HEADLINES_PER_CLUSTER]
    return {
        "id": cl["id"],
        "region": config.REGIONS[cl["region"]]["name"],
        "headlines": [f"{it['title']} ({it['source']})" for it in items],
    }


def describe_prompt(batch: list[dict[str, Any]]) -> str:
    """Prompt for neutral multi-language descriptions + tags + category."""
    langs = "\n".join(f'    "{code}": {how}' for code, how in config.LANGUAGE_INSTRUCTIONS.items())
    stories = json.dumps([_story_payload(c) for c in batch], ensure_ascii=False, indent=1)
    desc_shape = "{" + ", ".join(f'"{c}": "..."' for c in config.LANGUAGES) + "}"
    return f"""You write neutral, factual news descriptions for a news-discovery dashboard used by YouTube creators.

For EACH story below, using ONLY the information in its headlines:
- "description": 1-2 short sentences (max 220 characters) explaining what happened, written in EACH of these languages:
{langs}
- "tags": 4-8 short lowercase English topic tags (key people, places, organisations, themes). For India stories also include common Hinglish search words where they fit (e.g. "mehngai", "ghotala", "chunav").
- "category": one of "politics", "paisa", "court", "scam", "other" ("paisa" = money, prices, tax, budget, economy).

Rules: do not add facts, names, numbers or claims that are not in the headlines. Neutral tone, no jokes or opinions. If a headline reports an allegation, say it is alleged.

Stories:
{stories}

Return ONLY valid JSON:
{{"stories": [{{"id": "...", "description": {desc_shape}, "tags": ["..."], "category": "..."}}]}}"""


def ideas_prompt(batch: list[dict[str, Any]], lang: str) -> str:
    """Prompt for 3 video ideas per story in one language."""
    stories = json.dumps([_story_payload(c) for c in batch], ensure_ascii=False, indent=1)
    return f"""You are a script assistant for YouTube creators who explain trending news in an engaging, lightly funny, satirical, non-partisan way. Focus angles: politics and money (tax, prices, scams, government spending).

For EACH story below, write exactly 3 video ideas in {config.LANGUAGE_INSTRUCTIONS[lang]}.
Each idea has:
- "title": YouTube title, max 70 characters
- "hook": first-15-seconds hook line, funny
- "short_angle": one-line idea for a 30-60 second Short

Rules: do not invent facts beyond the headlines; no personal abuse; no accusations of crimes against named people unless the headline states it (and then say it is alleged).

Stories:
{stories}

Return ONLY valid JSON:
{{"stories": [{{"id": "...", "ideas": [{{"title": "...", "hook": "...", "short_angle": "..."}}]}}]}}"""


def brief_prompt(batch: list[dict[str, Any]], lang: str) -> str:
    """Prompt for a fact sheet + ready-to-shoot Short script per story."""
    stories = json.dumps([_story_payload(c) for c in batch], ensure_ascii=False, indent=1)
    how = config.LANGUAGE_INSTRUCTIONS[lang]
    return f"""You prepare research briefs for YouTube news creators who make engaging, lightly funny, non-partisan videos.

For EACH story below, using ONLY its headlines (each headline ends with its outlet name in brackets):
- "facts": 2-5 short factual statements that the headlines state, written in {how}. For each, "sources": the exact outlet names (as given in brackets) whose headline states it.
- "unconfirmed": 0-3 things viewers might assume, or that the headlines hint at, but which are NOT confirmed (things to verify before saying), in {how}.
- "script": a 30-45 second YouTube Short in {how}:
    "hook": the first-3-seconds line,
    "beats": 4-6 items, each {{"time": "0-3s", "say": what to say, "onscreen": short on-screen text}},
    "cta": a closing line inviting comments.
- "titles": 3 YouTube titles in {how}, max 70 characters.
- "hashtags": 5 relevant hashtags.

Rules: do not invent numbers, names, quotes or outcomes. If something is an allegation, say it is alleged. Humour only about the system or situation, never about victims or communities. Non-partisan.

Stories:
{stories}

Return ONLY valid JSON:
{{"stories": [{{"id": "...", "facts": [{{"claim": "...", "sources": ["..."]}}], "unconfirmed": ["..."], "script": {{"hook": "...", "beats": [{{"time": "0-3s", "say": "...", "onscreen": "..."}}], "cta": "..."}}, "titles": ["..."], "hashtags": ["#..."]}}]}}"""


# --------------------------------------------------------------------------
# Validation
# --------------------------------------------------------------------------
def _clean_text(value: Any, max_len: int) -> str | None:
    """Return a trimmed non-empty string (cut to max_len) or None."""
    if not isinstance(value, str):
        return None
    value = " ".join(value.split())
    return value[:max_len] if value else None


def _stories(data: Any) -> list[dict[str, Any]]:
    """Extract the 'stories' list from a model response, tolerating a bare list."""
    if isinstance(data, dict):
        data = data.get("stories")
    return [s for s in data if isinstance(s, dict)] if isinstance(data, list) else []


def validate_descriptions(data: Any, ids: set[str]) -> dict[str, dict[str, Any]]:
    """Validate describe output. Needs at least an English description per story."""
    out: dict[str, dict[str, Any]] = {}
    for s in _stories(data):
        sid = s.get("id")
        desc = s.get("description")
        if sid not in ids or not isinstance(desc, dict):
            continue
        clean = {lang: t for lang in config.LANGUAGES if (t := _clean_text(desc.get(lang), 400))}
        if "en" not in clean:
            continue
        tags_raw = s.get("tags") if isinstance(s.get("tags"), list) else []
        tags = []
        for t in tags_raw:
            t = _clean_text(t, 40)
            if t and t.lower() not in tags:
                tags.append(t.lower())
        cat = s.get("category")
        out[sid] = {
            "description": clean,
            "tags": tags[:10],
            "category": cat if cat in config.CATEGORIES else None,
        }
    return out


def validate_ideas(data: Any, ids: set[str]) -> dict[str, list[dict[str, str]]]:
    """Validate ideas output. Each story needs exactly 3 complete ideas."""
    out: dict[str, list[dict[str, str]]] = {}
    for s in _stories(data):
        sid, ideas = s.get("id"), s.get("ideas")
        if sid not in ids or not isinstance(ideas, list):
            continue
        clean = []
        for idea in ideas[:3]:
            if not isinstance(idea, dict):
                break
            title = _clean_text(idea.get("title"), 100)
            hook = _clean_text(idea.get("hook"), 300)
            angle = _clean_text(idea.get("short_angle"), 300)
            if not (title and hook and angle):
                break
            clean.append({"title": title, "hook": hook, "short_angle": angle})
        if len(clean) == 3:
            out[sid] = clean
    return out


def validate_briefs(data: Any, batch: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """Validate brief output. Facts must cite outlets that really carried the story;
    unattributed claims are demoted to 'unconfirmed'. Needs a hook and 3+ beats."""
    by_id = {c["id"]: c for c in batch}
    out: dict[str, dict[str, Any]] = {}
    for s in _stories(data):
        cl = by_id.get(s.get("id"))
        if not cl:
            continue
        known = {src.lower(): src for src in cl["sources"]}
        facts: list[dict[str, Any]] = []
        unconfirmed: list[str] = []
        for f in s.get("facts") or []:
            if not isinstance(f, dict):
                continue
            claim = _clean_text(f.get("claim"), 220)
            if not claim:
                continue
            srcs = []
            for name in f.get("sources") or []:
                real = known.get(str(name).strip().lower())
                if real and real not in srcs:
                    srcs.append(real)
            if srcs:
                facts.append({"claim": claim, "sources": srcs})
            else:
                unconfirmed.append(claim)
        for u in s.get("unconfirmed") or []:
            u = _clean_text(u, 220)
            if u and u not in unconfirmed:
                unconfirmed.append(u)

        script = s.get("script") if isinstance(s.get("script"), dict) else {}
        hook = _clean_text(script.get("hook"), 200)
        beats = []
        for b in script.get("beats") or []:
            if not isinstance(b, dict):
                continue
            say = _clean_text(b.get("say"), 300)
            if say:
                beats.append({"time": _clean_text(b.get("time"), 12) or "", "say": say,
                              "onscreen": _clean_text(b.get("onscreen"), 80) or ""})
        if not facts or not hook or len(beats) < 3:
            continue
        titles = [t for t in (_clean_text(x, 100) for x in (s.get("titles") or [])) if t][:3]
        tags = []
        for h in s.get("hashtags") or []:
            h = _clean_text(h, 40)
            if h:
                h = "#" + h.lstrip("#").replace(" ", "")
                if h not in tags:
                    tags.append(h)
        out[cl["id"]] = {
            "facts": facts[:5],
            "unconfirmed": unconfirmed[:4],
            "script": {"hook": hook, "beats": beats[:8], "cta": _clean_text(script.get("cta"), 200) or ""},
            "titles": titles,
            "hashtags": tags[:6],
        }
    return out


# --------------------------------------------------------------------------
# Orchestration
# --------------------------------------------------------------------------
def prune_cache(cache: dict[str, Any], now: datetime) -> None:
    """Drop cache entries older than AI_CACHE_DAYS."""
    cutoff = now - timedelta(days=config.AI_CACHE_DAYS)
    for cid in [cid for cid, v in cache.items() if from_iso(v.get("_at", "1970-01-01T00:00:00Z")) < cutoff]:
        del cache[cid]


def _chunks(items: list[Any], size: int) -> list[list[Any]]:
    return [items[i:i + size] for i in range(0, len(items), size)]


def plan_jobs(clusters: list[dict[str, Any]], cache: dict[str, Any]) -> list[tuple[str, str | None, list[dict[str, Any]]]]:
    """Build an interleaved list of (kind, lang, batch) jobs, most important first.

    clusters must be sorted by score (desc).
    """
    per_region: dict[str, int] = {}
    describe: list[dict[str, Any]] = []
    for cl in clusters:
        n = per_region.get(cl["region"], 0)
        if n >= config.DESCRIBE_TOP_N_PER_REGION:
            continue
        per_region[cl["region"]] = n + 1
        if "description" not in cache.get(cl["id"], {}):
            describe.append(cl)

    ideas_by_lang: dict[str, list[dict[str, Any]]] = {}
    for cl in clusters:
        if cl["score"] >= config.IDEAS_MIN_SCORE and "ideas" not in cache.get(cl["id"], {}):
            lang = config.REGIONS[cl["region"]]["default_lang"]
            ideas_by_lang.setdefault(lang, []).append(cl)

    brief_count: dict[str, int] = {}
    brief_by_lang: dict[str, list[dict[str, Any]]] = {}
    for cl in clusters:
        n = brief_count.get(cl["region"], 0)
        if n >= config.BRIEF_TOP_N_PER_REGION:
            continue
        brief_count[cl["region"]] = n + 1
        if "brief" not in cache.get(cl["id"], {}):
            lang = config.REGIONS[cl["region"]]["default_lang"]
            brief_by_lang.setdefault(lang, []).append(cl)

    by_score = lambda j: -max(c["score"] for c in j[2])  # noqa: E731
    d_jobs = [("describe", None, b) for b in _chunks(describe, config.DESCRIBE_BATCH_SIZE)]
    i_jobs = sorted([("ideas", lang, b) for lang, cls in ideas_by_lang.items()
                     for b in _chunks(cls, config.IDEAS_BATCH_SIZE)], key=by_score)
    b_jobs = sorted([("brief", lang, b) for lang, cls in brief_by_lang.items()
                     for b in _chunks(cls, config.BRIEF_BATCH_SIZE)], key=by_score)
    jobs: list[tuple[str, str | None, list[dict[str, Any]]]] = []
    while d_jobs or i_jobs or b_jobs:
        for queue in (d_jobs, b_jobs, i_jobs):
            if queue:
                jobs.append(queue.pop(0))
    return jobs


def enrich(clusters: list[dict[str, Any]], state: dict[str, Any], now: datetime,
           generate: Generate | None = None) -> dict[str, int]:
    """Fill state['ai_cache'] for the most important clusters. Never raises."""
    cache = state["ai_cache"]
    prune_cache(cache, now)
    stats = {"calls": 0, "described": 0, "ideas": 0, "briefs": 0, "failed": 0}
    if generate is None:
        generate = gemini_generator()
    if generate is None:
        log.info("GEMINI_API_KEY not set; skipping AI")
        return stats

    for kind, lang, batch in plan_jobs(clusters, cache)[: config.AI_MAX_CALLS_PER_RUN]:
        if stats["calls"]:
            time.sleep(config.AI_SLEEP_BETWEEN_CALLS_S)
        stats["calls"] += 1
        ids = {c["id"] for c in batch}
        try:
            if kind == "describe":
                results = validate_descriptions(generate(describe_prompt(batch)), ids)
                for cid, res in results.items():
                    cache.setdefault(cid, {"_at": to_iso(now)}).update(res)
                stats["described"] += len(results)
            elif kind == "brief":
                results = validate_briefs(generate(brief_prompt(batch, lang)), batch)
                for cid, brief in results.items():
                    cache.setdefault(cid, {"_at": to_iso(now)}).update(brief=brief, brief_lang=lang)
                stats["briefs"] += len(results)
            else:
                results = validate_ideas(generate(ideas_prompt(batch, lang)), ids)
                for cid, ideas in results.items():
                    cache.setdefault(cid, {"_at": to_iso(now)}).update(ideas=ideas, ideas_lang=lang)
                stats["ideas"] += len(results)
            stats["failed"] += len(ids) - len(results)
        except AIStop as exc:
            log.warning("%s; stopping AI for this run", exc)
            break
        except Exception as exc:  # bad JSON, network, server error: retry next run
            log.warning("AI %s batch failed (%s: %s)", kind, type(exc).__name__, str(exc)[:200])
            stats["failed"] += len(ids)
    return stats
