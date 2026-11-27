"""Entry point: fetch -> filter -> cluster -> notify -> store.

Run with:  python -m fetcher.main            (normal run)
           python -m fetcher.main --fresh    (rebuild stories from scratch)
"""

from __future__ import annotations

import logging
import os
import sys
import time
from collections import Counter
from datetime import datetime, timezone

from . import ai, cluster, config, fetch, filter as filt, notify, store

log = logging.getLogger("fetcher")


def load_dotenv() -> None:
    """Minimal .env loader (KEY=VALUE lines). Real env vars take precedence."""
    if not config.ENV_FILE.exists():
        return
    for line in config.ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        value = value.strip().strip('"').strip("'")
        if value:
            os.environ.setdefault(key.strip(), value)


def run(fresh: bool = False) -> None:
    """Execute one full fetch cycle and print a short summary.

    fresh=True rebuilds stories from today's feeds only (ignores previous
    clusters); use after changing clustering rules. AI cache is kept.
    """
    started = time.monotonic()
    now = datetime.now(timezone.utc)

    feeds = config.feed_urls()
    raw_items, failed, empty = fetch.fetch_all(feeds)
    items = filt.clean_and_filter(raw_items, now)

    clusters = [] if fresh else store.load_clusters()
    if fresh:
        log.info("Fresh run: previous stories ignored")
    prev_count = len(clusters)
    added, created = cluster.merge_items(clusters, items)
    clusters = cluster.finalize(clusters, now)

    state = store.load_state()
    ai_stats = ai.enrich(clusters, state, now)
    cluster.apply_ai(clusters, state["ai_cache"])
    sent = notify.alert_hot(clusters, state, now)

    store.save_all(clusters, now)
    store.save_state(state)

    log.info(
        "Feeds: %d ok / %d empty / %d failed | raw items: %d | relevant: %d | new: %d",
        len(feeds) - failed - empty, empty, failed, len(raw_items), len(items), added,
    )
    log.info("Clusters: %d previous, %d new, %d kept", prev_count, created, len(clusters))
    for code in config.REGIONS:
        mine = [c for c in clusters if c["region"] == code]
        labels = Counter(c["label"] for c in mine)
        top = mine[0]["headline"][:70] if mine else "-"
        log.info("  %s: %3d stories (🔥 %d · ⚡ %d) top: %s",
                 code, len(mine), labels["hot"], labels["rising"], top)
    log.info("AI: %d calls, %d described, %d with ideas, %d briefs, %d failed | alerts sent: %d",
             ai_stats["calls"], ai_stats["described"], ai_stats["ideas"], ai_stats["briefs"], ai_stats["failed"], sent)
    log.info("Done in %.1fs", time.monotonic() - started)


def main() -> None:
    """Configure logging and run once."""
    # Windows consoles may not be UTF-8; avoid crashing on Hindi/emoji output.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    logging.basicConfig(
        level=os.environ.get("LOG_LEVEL", "INFO"),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        stream=sys.stdout,
    )
    load_dotenv()
    run(fresh="--fresh" in sys.argv[1:])


if __name__ == "__main__":
    main()
