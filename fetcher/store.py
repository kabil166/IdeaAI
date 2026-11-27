"""Read/write per-region news files, the regions index and internal state."""

from __future__ import annotations

import json
import logging
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from dateutil import parser as dateparser

from . import config
from .filter import normalize

log = logging.getLogger(__name__)

ITEM_FIELDS = ("title", "source", "link", "published")


def to_iso(dt: datetime) -> str:
    """UTC ISO 8601 with a trailing Z, second precision."""
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def from_iso(s: str) -> datetime:
    """Parse an ISO timestamp into an aware UTC datetime."""
    dt = dateparser.isoparse(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _read_json(path: Path, default: Any) -> Any:
    """Read JSON, returning `default` if the file is missing or corrupt."""
    try:
        with path.open(encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default
    except (OSError, json.JSONDecodeError) as exc:
        log.warning("Could not read %s (%s); starting fresh", path, exc)
        return default


def write_json_atomic(path: Path, data: Any) -> None:
    """Write JSON to a temp file in the same folder, then rename over target."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=path.name, suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=1)
            f.write("\n")
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def load_clusters() -> list[dict[str, Any]]:
    """Load clusters from every configured region's previous news file."""
    clusters = []
    for code in config.REGIONS:
        path = config.region_file(code)
        for raw in _read_json(path, {}).get("clusters", []):
            try:
                items = [
                    {
                        "title": it["title"], "source": it["source"], "link": it["link"],
                        "published": from_iso(it["published"]), "norm": normalize(it["title"]),
                        "region": code,
                    }
                    for it in raw["items"]
                ]
                if items:
                    clusters.append({"id": raw["id"], "region": code, "items": items, "ai": raw.get("ai")})
            except (KeyError, TypeError, ValueError) as exc:
                log.warning("Skipping malformed cluster in %s: %s", path, exc)
    return clusters


def _cluster_json(cl: dict[str, Any]) -> dict[str, Any]:
    """Public JSON shape of one cluster."""
    return {
        "id": cl["id"],
        "region": cl["region"],
        "headline": cl["headline"],
        "category": cl["category"],
        "score": cl["score"],
        "label": cl["label"],
        "first_seen": to_iso(cl["first_seen"]),
        "last_seen": to_iso(cl["last_seen"]),
        "sources": cl["sources"],
        "safety": cl.get("safety"),
        "items": [
            {**{k: it[k] for k in ITEM_FIELDS}, "published": to_iso(it["published"])}
            for it in cl["items"]
        ],
        "ai": cl.get("ai"),
    }


def _category_keywords() -> dict[str, list[str]]:
    """Union of every region's keywords per category (used by the browser)."""
    out: dict[str, list[str]] = {}
    for reg in config.REGIONS.values():
        for cat, kws in reg["keywords"].items():
            bucket = out.setdefault(cat, [])
            bucket += [k for k in kws if k not in bucket]
    return out


def save_all(clusters: list[dict[str, Any]], now: datetime) -> None:
    """Write news-<REGION>.json for each region plus regions.json."""
    updated = to_iso(now)
    regions_index = []
    for code, reg in config.REGIONS.items():
        mine = [c for c in clusters if c["region"] == code]
        path = config.region_file(code)
        write_json_atomic(path, {"updated_at": updated, "region": code,
                                 "clusters": [_cluster_json(c) for c in mine]})
        regions_index.append({
            "code": code, "name": reg["name"], "default_lang": reg["default_lang"],
            "file": path.name, "count": len(mine),
        })
    write_json_atomic(config.REGIONS_JSON, {
        "updated_at": updated,
        "default_region": config.DEFAULT_REGION,
        "regions": regions_index,
        "languages": config.LANGUAGES,
        "categories": _category_keywords(),
    })


def load_state() -> dict[str, Any]:
    """Load internal state: alerted cluster ids and AI cache."""
    state = _read_json(config.STATE_JSON, {})
    state.setdefault("alerted", {})   # cluster_id -> ISO time alerted
    state.setdefault("ai_cache", {})  # cluster_id -> AI output (+ "_at" timestamp)
    return state


def save_state(state: dict[str, Any]) -> None:
    """Write internal state.json."""
    write_json_atomic(config.STATE_JSON, state)
