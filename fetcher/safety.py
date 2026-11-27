"""'Safe to cover?' check: rule-based, explainable risk flags for a story.

Deliberately not AI: every flag comes from a visible keyword rule, so the
creator can see why a story was flagged. This is guidance, not legal advice.
"""

from __future__ import annotations

import re
from typing import Any

from .filter import normalize

# Established outlets (lowercase substrings of the source name).
ESTABLISHED = [
    "pti", "ani", "reuters", "associated press", "ap news", "the hindu", "indian express", "hindustan times",
    "ndtv", "livelaw", "bar & bench", "bar and bench", "times of india", "theprint", "the print", "scroll",
    "bbc", "aaj tak", "dainik bhaskar", "amar ujala", "jagran", "india today", "mint", "economic times",
    "business standard", "moneycontrol", "news18", "abp", "zee news", "the wire", "deccan herald",
    "dawn", "geo news", "express tribune", "the guardian", "cnn", "new york times", "washington post",
    "cnbc", "bloomberg", "financial times", "sky news", "politico", "npr", "cbs news", "nbc news", "abc news",
]

# key -> (label, severity, keywords, tip). severity: 3 = high, 2 = careful, 1 = note
RULES: dict[str, tuple[str, int, list[str], str]] = {
    "sexual_offence": ("Sexual offence", 3,
        ["rape", "raped", "sexual assault", "sexually assaulted", "molestation", "molested", "pocso",
         "बलात्कार", "दुष्कर्म", "यौन", "छेड़छाड़", "balatkar"],
        "Never name, show or hint at the victim's identity (photo, village, family). It's a crime in India (BNS s.72)."),
    "minor": ("Involves a minor", 3,
        ["minor", "minors", "child", "children", "schoolgirl", "schoolboy", "teen", "teenager", "नाबालिग", "बच्चा", "बच्ची", "बच्चे", "nabalig"],
        "Don't show or identify children involved in crime or abuse stories (Juvenile Justice Act)."),
    "communal": ("Religious / communal", 3,
        ["communal", "riot", "riots", "mosque", "temple", "church", "hindu muslim", "religious", "sectarian",
         "blasphemy", "mob lynching", "lynching", "सांप्रदायिक", "दंगा", "दंगे", "मस्जिद", "मंदिर", "मॉब लिंचिंग"],
        "Avoid satire about faith or communities. Stick to verified facts and official statements; no inflammatory visuals."),
    "allegation": ("Allegation, not proven", 2,
        ["alleged", "allegedly", "allegation", "allegations", "accused", "accuses", "accusing", "claims",
         "आरोप", "आरोपी", "aarop", "aaropi"],
        "Say \"aarop hai\" / \"allegedly\". Never present an accusation as fact, and show the source on screen."),
    "police_case": ("Police case / probe", 2,
        ["fir", "arrest", "arrested", "detained", "chargesheet", "raid", "raids", "probe", "investigation",
         "booked", "custody", "गिरफ्तार", "गिरफ्तारी", "एफआईआर", "छापा", "छापेमारी", "जांच", "हिरासत", "case darj"],
        "Say \"case darj hua hai\" / \"police is probing\". A case or arrest is not guilt."),
    "court": ("Matter in court", 2,
        ["court", "hearing", "bail", "petition", "plea", "judge", "bench", "supreme court", "high court",
         "सुप्रीम कोर्ट", "हाईकोर्ट", "हाई कोर्ट", "अदालत", "सुनवाई", "जमानत", "याचिका"],
        "While a case is pending, don't predict the verdict or call anyone guilty. Quote the court/order exactly."),
    "suicide": ("Suicide / self-harm", 2,
        ["suicide", "self harm", "self-harm", "आत्महत्या", "खुदकुशी"],
        "Don't describe the method or show the scene. Add a helpline (Tele-MANAS 14416) in the description."),
    "violence": ("Death / violence", 2,
        ["killed", "murder", "murdered", "dead", "death", "deaths", "shot dead", "stabbed", "हत्या", "मौत", "शव", "मारे गए"],
        "No graphic visuals or jokes about victims. Satire only about the system, never the victims."),
    "health": ("Health claim", 2,
        ["cure", "cures", "miracle", "vaccine", "cancer", "remedy", "इलाज", "रामबाण"],
        "Don't repeat health claims without an official/medical source. Add 'not medical advice'."),
    "election": ("Election", 1,
        ["election", "elections", "poll", "polls", "polling", "voting", "voter", "evm", "चुनाव", "मतदान", "वोट", "chunav"],
        "Don't spread unverified claims about voting or results. Check Election Commission updates."),
    "market": ("Money / markets", 1,
        ["shares", "stock", "stocks", "sensex", "nifty", "crypto", "bitcoin", "ipo", "mutual fund"],
        "Add 'not financial advice'. Don't tell viewers to buy or sell."),
}
CONVICTED = ["convicted", "sentenced", "found guilty", "दोषी करार", "दोषी", "सजा सुनाई", "उम्रकैद"]


def _pattern(words: list[str]) -> re.Pattern[str]:
    """One regex per rule: Latin words need word boundaries, others match as substrings."""
    parts = []
    for w in words:
        n = normalize(w)
        parts.append(rf"(?<![a-z0-9]){re.escape(n)}(?![a-z0-9])" if n.isascii() else re.escape(n))
    return re.compile("|".join(parts))


_RULE_PATTERNS = {k: _pattern(v[2]) for k, v in RULES.items()}
_CONVICTED = _pattern(CONVICTED)


def is_established(source: str) -> bool:
    s = source.lower()
    return any(name in s for name in ESTABLISHED)


def assess(cluster: dict[str, Any]) -> dict[str, Any]:
    """Return {level, flags:[{key,label}], tips:[...], sources, established}."""
    text = " ".join(normalize(it["title"]) for it in cluster["items"][:10])
    hits = [k for k, pat in _RULE_PATTERNS.items() if pat.search(text)]
    convicted = bool(_CONVICTED.search(text))
    if convicted:
        hits = [h for h in hits if h != "allegation"]

    sources = cluster.get("sources") or sorted({it["source"] for it in cluster["items"]})
    established = sum(1 for s in sources if is_established(s))
    severity = max((RULES[h][1] for h in hits), default=0)

    tips = [RULES[h][3] for h in sorted(hits, key=lambda h: -RULES[h][1])]
    if convicted:
        tips.insert(0, "A court has convicted someone here: you can say so, but name the court and date.")
    if len(sources) == 1:
        tips.insert(0, "Only one outlet reports this so far. Wait for a second source or clearly say \"according to <outlet>\".")
    elif established == 0:
        tips.insert(0, "No established outlet has confirmed this yet. Verify before covering.")

    # Level = what the story is about. How well it is confirmed is reported
    # separately ("verified"), otherwise most fresh single-source stories would
    # be flagged and the badge would stop meaning anything.
    level = "high" if severity >= 3 else "careful" if severity == 2 else "ok"
    return {
        "level": level,
        "verified": len(sources) >= 2 and established >= 1,
        "flags": [{"key": h, "label": RULES[h][0]} for h in sorted(hits, key=lambda h: -RULES[h][1])],
        "tips": tips[:5],
        "sources": len(sources),
        "established": established,
        "convicted": convicted,
    }
