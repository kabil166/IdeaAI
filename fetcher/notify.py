"""Telegram alerts for clusters that newly turn 🔥 hot."""

from __future__ import annotations

import html
import logging
import os
import time
from datetime import datetime, timedelta
from typing import Any

import requests

from . import config
from .store import from_iso, to_iso

log = logging.getLogger(__name__)


def format_message(cl: dict[str, Any], now: datetime) -> str:
    """Build the HTML alert text for one cluster."""
    minutes = max(0, int((now - cl["first_seen"]).total_seconds() // 60))
    ago = f"{minutes} min" if minutes < 60 else f"{minutes // 60}h {minutes % 60}m"
    lines = [
        f"🔥 <b>{html.escape(cl['headline'])}</b>",
        f"📰 {len(cl['sources'])} sources · ⏱ {ago} ago",
    ]
    ai = cl.get("ai") or {}
    desc = ai.get("description") or {}
    text = desc.get(config.ALERT_LANG) or desc.get("en")
    if text:
        lines.append(f"📝 {html.escape(text)}")
    ideas = ai.get("ideas") or []
    if ideas and ideas[0].get("title"):
        lines.append(f"💡 {html.escape(ideas[0]['title'])}")
    lines.append(f"🔗 {html.escape(cl['items'][0]['link'])}")
    return "\n".join(lines)


def send_telegram(token: str, chat_id: str, text: str) -> bool:
    """POST one message. Returns True on success; never raises."""
    try:
        resp = requests.post(
            config.TELEGRAM_API.format(token=token),
            data={
                "chat_id": chat_id, "text": text, "parse_mode": "HTML",
                "disable_web_page_preview": "true",
            },
            timeout=config.REQUEST_TIMEOUT_S,
        )
        if resp.ok:
            return True
        log.warning("Telegram error %s: %s", resp.status_code, resp.text[:200])
    except requests.RequestException as exc:
        # Don't log exc verbatim: the URL contains the bot token.
        log.warning("Telegram request failed: %s", type(exc).__name__)
    return False


def prune_alerted(state: dict[str, Any], now: datetime) -> None:
    """Forget alerted ids older than ALERT_MEMORY_DAYS."""
    cutoff = now - timedelta(days=config.ALERT_MEMORY_DAYS)
    state["alerted"] = {
        cid: ts for cid, ts in state["alerted"].items() if from_iso(ts) >= cutoff
    }


def alert_hot(clusters: list[dict[str, Any]], state: dict[str, Any], now: datetime) -> int:
    """Alert on hot clusters not alerted before. Returns number sent.

    Skips silently if TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID are not set.
    Failed sends are not recorded, so they retry next run.
    """
    prune_alerted(state, now)
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    if not token or not chat_id:
        log.info("Telegram not configured; skipping alerts")
        return 0
    pending = [
        cl for cl in clusters
        if cl["score"] >= config.HOT_SCORE and cl["id"] not in state["alerted"]
        and cl["region"] in config.ALERT_REGIONS
    ]
    sent = 0
    for cl in pending[: config.MAX_ALERTS_PER_RUN]:  # clusters are sorted by score
        if send_telegram(token, chat_id, format_message(cl, now)):
            state["alerted"][cl["id"]] = to_iso(now)
            sent += 1
        time.sleep(0.5)
    if len(pending) > config.MAX_ALERTS_PER_RUN:
        log.info("%d more hot clusters will alert next run", len(pending) - sent)
    return sent
