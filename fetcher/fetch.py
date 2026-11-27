"""Download and parse RSS feeds into raw item dicts."""

from __future__ import annotations

import calendar
import logging
import time
from datetime import datetime, timezone
from typing import Any

import feedparser
import requests
from dateutil import parser as dateparser

from . import config

log = logging.getLogger(__name__)


def _entry_published(entry: Any) -> datetime | None:
    """Return the entry's publish time as an aware UTC datetime, or None."""
    parsed = entry.get("published_parsed") or entry.get("updated_parsed")
    if parsed:
        return datetime.fromtimestamp(calendar.timegm(parsed), tz=timezone.utc)
    raw = entry.get("published") or entry.get("updated")
    if raw:
        try:
            dt = dateparser.parse(raw)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc)
        except (ValueError, OverflowError):
            return None
    return None


def _entry_to_item(entry: Any) -> dict[str, Any] | None:
    """Convert a feedparser entry into a raw item, or None if unusable."""
    title = (entry.get("title") or "").strip()
    link = (entry.get("link") or "").strip()
    published = _entry_published(entry)
    if not title or not link or published is None:
        return None
    source_tag = entry.get("source") or {}
    return {
        "raw_title": title,
        "feed_source": (source_tag.get("title") or "").strip(),
        "link": link,
        "published": published,
    }


def _get(session: requests.Session, url: str) -> requests.Response:
    """GET with one polite retry if rate-limited (HTTP 429)."""
    resp = session.get(url, timeout=config.REQUEST_TIMEOUT_S)
    if resp.status_code == 429:
        log.info("Rate limited, retrying in %ss: %s", config.RETRY_AFTER_429_S, url)
        time.sleep(config.RETRY_AFTER_429_S)
        resp = session.get(url, timeout=config.REQUEST_TIMEOUT_S)
    resp.raise_for_status()
    return resp


def fetch_feed(session: requests.Session, url: str) -> list[dict[str, Any]] | None:
    """Fetch one feed. Never raises: returns None on failure, [] if empty."""
    try:
        resp = _get(session, url)
    except requests.RequestException as exc:
        log.warning("Feed failed: %s (%s)", url, exc)
        return None
    parsed = feedparser.parse(resp.content)
    if parsed.bozo and not parsed.entries:
        log.warning("Feed unparseable: %s (%s)", url, parsed.get("bozo_exception"))
        return None
    items = [it for it in (_entry_to_item(e) for e in parsed.entries) if it]
    log.debug("%d items from %s", len(items), url)
    return items


def fetch_all(feeds: list[tuple[str, str]]) -> tuple[list[dict[str, Any]], int, int]:
    """Fetch every (region, url) feed politely; items are tagged with region.

    Returns (items, failed_feeds, empty_feeds).
    """
    session = requests.Session()
    session.headers.update({"User-Agent": config.USER_AGENT})
    items: list[dict[str, Any]] = []
    failed = empty = 0
    for i, (region, url) in enumerate(feeds):
        if i:
            time.sleep(config.SLEEP_BETWEEN_REQUESTS_S)
        got = fetch_feed(session, url)
        if got is None:
            failed += 1
        elif not got:
            empty += 1
        else:
            for it in got:
                it["region"] = region
            items.extend(got)
    return items, failed, empty
