"""Title cleanup, keyword/age filtering and exact de-duplication."""

from __future__ import annotations

import re
import unicodedata
from datetime import datetime, timedelta
from functools import lru_cache
from typing import Any

from . import config


def normalize(text: str) -> str:
    """Lowercase, replace punctuation/symbols with spaces, collapse whitespace.

    Unicode-aware so Devanagari/Urdu letters and vowel signs (marks) are kept.
    """
    out = []
    for ch in text.lower():
        cat = unicodedata.category(ch)
        if cat == "Cf":            # zero-width joiners etc. inside words
            continue
        out.append(" " if cat[0] in "PSZC" else ch)
    return " ".join("".join(out).split())


def split_title(raw_title: str, feed_source: str) -> tuple[str, str]:
    """Split a Google News title 'Headline - Source' into (title, source)."""
    if feed_source and raw_title.endswith(" - " + feed_source):
        return raw_title[: -len(" - " + feed_source)].strip(), feed_source
    if " - " in raw_title:
        title, source = raw_title.rsplit(" - ", 1)
        return title.strip(), (feed_source or source.strip())
    return raw_title.strip(), feed_source or "Unknown"


def _compile_keyword(kw: str) -> re.Pattern[str]:
    """Latin keywords: whole word (+ plural). Others: plain substring."""
    norm = normalize(kw)
    if norm.isascii():
        return re.compile(r"(?<![a-z0-9])" + re.escape(norm) + r"(?:s|es)?(?![a-z0-9])")
    return re.compile(re.escape(norm))


@lru_cache(maxsize=None)
def _region_patterns(region: str) -> tuple[tuple[str, tuple[re.Pattern[str], ...]], ...]:
    """Compiled keyword patterns per category for one region (cached)."""
    groups = config.REGIONS[region]["keywords"]
    return tuple((g, tuple(_compile_keyword(k) for k in kws)) for g, kws in groups.items())


def matched_groups(norm_title: str, region: str) -> list[str]:
    """Return keyword groups (categories) that the normalised title hits."""
    return [g for g, pats in _region_patterns(region) if any(p.search(norm_title) for p in pats)]


def guess_category(norm_title: str, region: str) -> str:
    """Rough category from keywords (first group in priority order)."""
    groups = matched_groups(norm_title, region)
    return groups[0] if groups else "other"


def clean_and_filter(raw_items: list[dict[str, Any]], now: datetime) -> list[dict[str, Any]]:
    """Split titles, drop old / off-topic items, and remove exact duplicates.

    Returns items shaped {title, source, link, published, norm, region}.
    """
    cutoff = now - timedelta(hours=config.MAX_ITEM_AGE_HOURS)
    seen_links: set[tuple[str, str]] = set()
    seen_keys: set[tuple[str, str, str]] = set()
    out: list[dict[str, Any]] = []
    for raw in raw_items:
        region = raw["region"]
        published = min(raw["published"], now)  # clamp future timestamps
        if published < cutoff:
            continue
        title, source = split_title(raw["raw_title"], raw["feed_source"])
        norm = normalize(title)
        if not norm:
            continue
        if config.REGIONS[region]["require_keyword"] and not matched_groups(norm, region):
            continue
        link_key = (region, raw["link"])
        key = (region, norm, source.lower())
        if link_key in seen_links or key in seen_keys:
            continue
        seen_links.add(link_key)
        seen_keys.add(key)
        out.append({
            "title": title, "source": source, "link": raw["link"],
            "published": published, "norm": norm, "region": region,
        })
    return out
