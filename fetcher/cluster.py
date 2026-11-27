"""Group similar headlines into stories and compute the trending score."""

from __future__ import annotations

import hashlib
from collections import defaultdict
from datetime import datetime, timedelta
from typing import Any

from rapidfuzz import fuzz

from . import config
from .filter import guess_category
from .safety import assess

Item = dict[str, Any]
Cluster = dict[str, Any]


def make_id(region: str, norm_title: str, taken: set[str]) -> str:
    """Stable short id from region + normalised title of the cluster's first item."""
    seed = f"{region}:{norm_title}"
    cid = hashlib.sha1(seed.encode("utf-8")).hexdigest()[:10]
    salt = 0
    while cid in taken:  # same title seen as a separate story (>12h apart)
        salt += 1
        cid = hashlib.sha1(f"{seed}#{salt}".encode("utf-8")).hexdigest()[:10]
    return cid


def similar(a: str, b: str) -> int:
    """Similarity 0-100 between two normalised titles.

    token_set_ratio scores 100 whenever one title's words are a subset of the
    other's, so very short titles fall back to plain ratio.
    """
    ta, tb = set(a.split()), set(b.split())
    if min(len(ta), len(tb)) < config.MIN_TOKENS_FOR_SET_MATCH:
        return int(fuzz.ratio(a, b))
    score = int(fuzz.token_set_ratio(a, b))
    # Subset trap: "delhi police register fir" is fully contained in many
    # unrelated headlines. If the shared words cover less than half of the
    # longer title, also require the whole titles to be similar.
    if len(ta & tb) / max(len(ta), len(tb)) < 0.5:
        score = min(score, int(fuzz.token_sort_ratio(a, b)))
    return score


def _best_cluster(item: Item, clusters: list[Cluster]) -> Cluster | None:
    """Find the same-region cluster with the most similar item in the time window."""
    window = timedelta(hours=config.CLUSTER_WINDOW_HOURS)
    best, best_score = None, config.CLUSTER_SIMILARITY - 1
    for cl in clusters:
        for other in cl["items"]:
            if abs(item["published"] - other["published"]) > window:
                continue
            s = similar(item["norm"], other["norm"])
            if s > best_score:
                best, best_score = cl, s
    return best


def merge_items(clusters: list[Cluster], items: list[Item]) -> tuple[int, int]:
    """Add new items into existing clusters (in place) or start new ones.

    Stories only merge within one region. Existing cluster ids never change.
    Items already present (same link, or same title+source) are ignored.
    Returns (items_added, clusters_created).
    """
    by_region: dict[str, list[Cluster]] = defaultdict(list)
    for cl in clusters:
        by_region[cl["region"]].append(cl)
    seen_links = {(cl["region"], it["link"]) for cl in clusters for it in cl["items"]}
    seen_keys = {(cl["region"], it["norm"], it["source"].lower()) for cl in clusters for it in cl["items"]}
    taken_ids = {cl["id"] for cl in clusters}
    added = created = 0
    for item in sorted(items, key=lambda it: it["published"]):
        region = item["region"]
        link_key = (region, item["link"])
        key = (region, item["norm"], item["source"].lower())
        if link_key in seen_links or key in seen_keys:
            continue
        seen_links.add(link_key)
        seen_keys.add(key)
        added += 1
        target = _best_cluster(item, by_region[region])
        if target is None:
            cid = make_id(region, item["norm"], taken_ids)
            taken_ids.add(cid)
            new = {"id": cid, "region": region, "items": [item], "ai": None}
            clusters.append(new)
            by_region[region].append(new)
            created += 1
        else:
            target["items"].append(item)
    return added, created


def score(items: list[Item], now: datetime) -> int:
    """Trending score 0-100 from source spread, recency and age decay."""
    recent_cutoff = now - timedelta(hours=config.RECENT_WINDOW_HOURS)
    sources_total = {it["source"] for it in items}
    sources_recent = {it["source"] for it in items if it["published"] >= recent_cutoff}
    first_seen = min(it["published"] for it in items)
    age_hours = max(0.0, (now - first_seen).total_seconds() / 3600)
    raw = 3 * len(sources_recent) + len(sources_total)
    decay = 1 / (1 + age_hours / config.DECAY_HOURS)
    return min(100, round(raw * decay * 10))


def label_for(s: int) -> str:
    """Map score to hot / rising / normal."""
    if s >= config.HOT_SCORE:
        return "hot"
    if s >= config.RISING_SCORE:
        return "rising"
    return "normal"


def _trim_items(items: list[Item]) -> list[Item]:
    """Keep the earliest item (anchors the headline) plus the most recent ones."""
    items = sorted(items, key=lambda it: it["published"])
    if len(items) <= config.MAX_ITEMS_PER_CLUSTER:
        return items
    return items[:1] + items[-(config.MAX_ITEMS_PER_CLUSTER - 1):]


def finalize(clusters: list[Cluster], now: datetime) -> list[Cluster]:
    """Compute derived fields, drop stale clusters, sort and cap per region."""
    keep_cutoff = now - timedelta(hours=config.KEEP_CLUSTER_HOURS)
    by_region: dict[str, list[Cluster]] = defaultdict(list)
    for cl in clusters:
        if cl["region"] not in config.REGIONS:
            continue  # region removed from config
        items = _trim_items(cl["items"])
        last_seen = items[-1]["published"]
        if last_seen < keep_cutoff:
            continue
        sources: list[str] = []
        for it in items:
            if it["source"] not in sources:
                sources.append(it["source"])
        s = score(items, now)
        by_region[cl["region"]].append({
            **cl,
            "items": items,
            "headline": items[0]["title"],
            "keyword_category": guess_category(items[0]["norm"], cl["region"]),
            "score": s,
            "label": label_for(s),
            "first_seen": items[0]["published"],
            "last_seen": last_seen,
            "sources": sources,
            "safety": assess({"items": items, "sources": sources}),
        })
    out: list[Cluster] = []
    for region_clusters in by_region.values():
        region_clusters.sort(key=lambda c: (c["score"], c["last_seen"]), reverse=True)
        out += region_clusters[: config.MAX_CLUSTERS_PER_REGION]
    out.sort(key=lambda c: (c["score"], c["last_seen"]), reverse=True)
    return out


def apply_ai(clusters: list[Cluster], ai_cache: dict[str, Any]) -> None:
    """Attach cached AI output and set the final category (AI wins over keywords)."""
    for cl in clusters:
        ai = ai_cache.get(cl["id"])
        cl["ai"] = {k: v for k, v in ai.items() if not k.startswith("_")} if ai else None
        ai_cat = (ai or {}).get("category")
        cl["category"] = ai_cat if ai_cat in config.CATEGORIES else cl["keyword_category"]
