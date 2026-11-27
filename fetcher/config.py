"""Central configuration: regions, feeds, keywords, languages, thresholds, paths."""

from __future__ import annotations

from pathlib import Path
from typing import Any
from urllib.parse import quote_plus

# --------------------------------------------------------------------------
# Paths
# --------------------------------------------------------------------------
ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "docs" / "data"                  # public, served by Pages
REGIONS_JSON = DATA_DIR / "regions.json"           # index the dashboard loads first
STATE_JSON = ROOT / "data" / "state.json"          # internal, not served
ENV_FILE = ROOT / ".env"


def region_file(code: str) -> Path:
    """Public per-region news file, e.g. docs/data/news-IN.json."""
    return DATA_DIR / f"news-{code}.json"


# --------------------------------------------------------------------------
# Languages for AI descriptions (BCP-47 codes). One AI call returns all of
# them, so adding a language costs output tokens, not extra calls.
# --------------------------------------------------------------------------
LANGUAGES: dict[str, str] = {
    "en": "English",
    "hi": "हिन्दी (Hindi)",
    "hi-Latn": "Hinglish",
    "ur": "اردو (Urdu)",
}
# How the AI should write each language.
LANGUAGE_INSTRUCTIONS: dict[str, str] = {
    "en": "simple English",
    "hi": "simple Hindi in Devanagari script",
    "hi-Latn": "Hinglish: conversational Hindi written in Roman (Latin) script",
    "ur": "simple Urdu in Urdu (Nastaliq/Arabic) script",
}

# --------------------------------------------------------------------------
# Keywords. Latin keywords match whole words (plural "s"/"es" allowed);
# Devanagari keywords match as substrings. Group order = category priority.
# --------------------------------------------------------------------------
KEYWORD_GROUPS_IN: dict[str, list[str]] = {
    "scam": ["घोटाला", "घोटाले", "scam", "ghotala", "fraud", "धोखाधड़ी"],
    "court": [
        "सुप्रीम कोर्ट", "हाईकोर्ट", "हाई कोर्ट", "FIR", "मानहानि", "गिरफ्तार", "जमानत",
        "Supreme Court", "High Court", "defamation", "arrest", "bail", "adalat", "giraftar",
    ],
    "paisa": [
        "बजट", "टैक्स", "महंगाई", "योजना", "करोड़",
        "budget", "tax", "inflation", "scheme", "crore", "GST", "mehngai", "yojana", "paisa",
    ],
    "politics": [
        "मंत्री", "मंत्रियों", "सांसद", "विधायक", "नेता", "चुनाव", "संसद", "सरकार",
        "BJP", "Congress", "AAP", "RJD", "SP", "TMC",
        "minister", "MP", "MLA", "election", "parliament", "government",
        "neta", "sarkar", "chunav", "mantri", "modi", "rahul gandhi",
    ],
}

KEYWORD_GROUPS_EN: dict[str, list[str]] = {
    "scam": ["scam", "fraud", "embezzlement", "corruption", "ponzi", "bribery", "money laundering"],
    "court": [
        "supreme court", "high court", "court", "judge", "lawsuit", "sued", "arrest", "arrested",
        "bail", "indicted", "verdict", "ruling", "defamation", "trial",
    ],
    "paisa": [
        "budget", "tax", "inflation", "price", "tariff", "economy", "interest rate", "salary",
        "pension", "fuel", "petrol", "debt", "imf", "stock", "share", "market", "bills", "wages",
        "nasdaq", "dow", "recession", "jobs", "unemployment", "mortgage", "bank", "crypto",
        "bitcoin", "oil", "gdp", "subsidy", "layoff",
    ],
    "politics": [
        "government", "minister", "president", "prime minister", "election", "parliament",
        "congress", "senate", "vote", "MP", "governor", "mayor", "party", "policy",
        "white house", "cabinet", "opposition", "protest", "campaign",
    ],
}


def with_extras(base: dict[str, list[str]], extras: dict[str, list[str]]) -> dict[str, list[str]]:
    """Base keyword groups plus region-specific additions (same category order)."""
    return {cat: kws + extras.get(cat, []) for cat, kws in base.items()}


KEYWORD_GROUPS_US = with_extras(KEYWORD_GROUPS_EN, {
    "politics": ["trump", "democrat", "republican", "gop", "senator", "governor", "doge"],
    "paisa": ["fed", "irs", "medicaid", "social security"],
    "scam": ["doj", "fbi"],
})
KEYWORD_GROUPS_GB = with_extras(KEYWORD_GROUPS_EN, {
    "politics": ["labour", "tory", "tories", "conservative", "reform uk", "starmer", "downing street", "westminster", "lib dem"],
    "paisa": ["hmrc", "bank of england", "energy bills", "council tax", "nhs"],
})
KEYWORD_GROUPS_PK = with_extras(KEYWORD_GROUPS_EN, {
    "politics": ["pti", "pml", "pmln", "ppp", "imran khan", "shehbaz", "nawaz", "bilawal", "national assembly", "senate"],
    "paisa": ["rupee", "sbp", "fbr", "ogra", "electricity"],
    "scam": ["nab", "fia"],
    "court": ["ihc", "lhc", "shc", "phc", "judicial", "accountability court"],
})

QUERIES_US = [
    "Congress when:1d", "White House when:1d", "Supreme Court when:1d", "inflation prices when:1d",
    "tariffs when:1d", "fraud charges when:1d", "IRS tax when:1d",
]
QUERIES_GB = [
    "UK Parliament when:1d", "Prime Minister Starmer when:1d", "HMRC tax when:1d",
    "Bank of England when:1d", "UK High Court when:1d", "UK fraud when:1d",
]
QUERIES_PK = [
    "Pakistan government when:1d", "Pakistan budget tax when:1d", "Pakistan Supreme Court when:1d",
    "PTI when:1d", "Pakistan inflation petrol when:1d", "NAB corruption when:1d",
]

CATEGORIES = ["politics", "paisa", "court", "scam", "other"]

# --------------------------------------------------------------------------
# Regions. Each region is fetched, clustered, scored and stored separately.
#   editions: Google News edition params (hl / gl / ceid)
#   queries:  Google News search queries (URL-encoded automatically)
#   topics:   Google News topic sections (NATION, BUSINESS, WORLD, ...)
#   require_keyword: drop items that match no keyword. Keep True: topic
#                    sections are broad (shopping deals, science, sport...)
# --------------------------------------------------------------------------
QUERIES_IN: list[str] = [
    # politics
    "Lok Sabha when:1d", "Rajya Sabha when:1d", "chief minister controversy when:1d",
    "neta bayan when:1d", "election commission when:1d",
    # paisa
    "budget tax when:1d", "mehngai when:1d", "scam ghotala when:1d",
    "sarkari yojana when:1d", "GST when:1d", "petrol price when:1d",
    # courts / law
    "Supreme Court when:1d", "High Court when:1d", "defamation case when:1d", "FIR when:1d",
    # specific sites via Google News
    "site:livelaw.in when:1d", "site:barandbench.com when:1d",
]

REGIONS: dict[str, dict[str, Any]] = {
    "IN": {
        "name": "India",
        "editions": ["hl=hi&gl=IN&ceid=IN:hi", "hl=en-IN&gl=IN&ceid=IN:en"],
        "queries": QUERIES_IN,
        "topics": [],
        "keywords": KEYWORD_GROUPS_IN,
        "require_keyword": True,
        "default_lang": "hi-Latn",
    },
    "US": {
        "name": "United States",
        "editions": ["hl=en-US&gl=US&ceid=US:en"],
        "queries": QUERIES_US,
        "topics": ["NATION", "BUSINESS"],
        "keywords": KEYWORD_GROUPS_US,
        "require_keyword": True,
        "default_lang": "en",
    },
    "GB": {
        "name": "United Kingdom",
        "editions": ["hl=en-GB&gl=GB&ceid=GB:en"],
        "queries": QUERIES_GB,
        "topics": ["NATION", "BUSINESS"],
        "keywords": KEYWORD_GROUPS_GB,
        "require_keyword": True,
        "default_lang": "en",
    },
    "PK": {
        "name": "Pakistan",
        "editions": ["hl=en-PK&gl=PK&ceid=PK:en"],
        "queries": QUERIES_PK,
        "topics": ["NATION", "BUSINESS"],
        "keywords": KEYWORD_GROUPS_PK,
        "require_keyword": True,
        "default_lang": "ur",
    },
}
DEFAULT_REGION = "IN"

SEARCH_URL = "https://news.google.com/rss/search?q={query}&{edition}"
TOPIC_URL = "https://news.google.com/rss/headlines/section/topic/{topic}?{edition}"


def feed_urls() -> list[tuple[str, str]]:
    """Every (region_code, feed_url) pair to fetch."""
    out: list[tuple[str, str]] = []
    for code, reg in REGIONS.items():
        for ed in reg["editions"]:
            out += [(code, SEARCH_URL.format(query=quote_plus(q), edition=ed)) for q in reg["queries"]]
            out += [(code, TOPIC_URL.format(topic=t, edition=ed)) for t in reg["topics"]]
    return out


USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/130.0 Safari/537.36"
)
REQUEST_TIMEOUT_S = 15
SLEEP_BETWEEN_REQUESTS_S = 1.0
RETRY_AFTER_429_S = 10

# --------------------------------------------------------------------------
# Filtering / clustering / scoring thresholds
# --------------------------------------------------------------------------
MAX_ITEM_AGE_HOURS = 48
CLUSTER_SIMILARITY = 80          # rapidfuzz token_set_ratio threshold
CLUSTER_WINDOW_HOURS = 12        # items must be this close in time to merge
MIN_TOKENS_FOR_SET_MATCH = 4     # shorter titles use plain ratio (avoids subset false-matches)
MAX_ITEMS_PER_CLUSTER = 30       # earliest item + most recent ones

RECENT_WINDOW_HOURS = 2          # "sources_2h"
DECAY_HOURS = 12
HOT_SCORE = 60
RISING_SCORE = 30

KEEP_CLUSTER_HOURS = 48
MAX_CLUSTERS_PER_REGION = 200

# --------------------------------------------------------------------------
# AI (Gemini). Everything skips cleanly if GEMINI_API_KEY is not set.
# --------------------------------------------------------------------------
DEFAULT_GEMINI_MODEL = "gemini-flash-lite-latest"   # override with env GEMINI_MODEL
AI_MAX_CALLS_PER_RUN = 14
AI_SLEEP_BETWEEN_CALLS_S = 2.0
DESCRIBE_TOP_N_PER_REGION = 60   # clusters (by score) that get a description
DESCRIBE_BATCH_SIZE = 12         # clusters per description call
IDEAS_MIN_SCORE = RISING_SCORE   # clusters that also get 3 video ideas
IDEAS_BATCH_SIZE = 4             # clusters per ideas call
BRIEF_TOP_N_PER_REGION = 8       # top stories that get a fact sheet + Short script
BRIEF_BATCH_SIZE = 3             # clusters per brief call
AI_HEADLINES_PER_CLUSTER = 6     # headlines sent to the model per cluster
AI_CACHE_DAYS = 4

# --------------------------------------------------------------------------
# Telegram
# --------------------------------------------------------------------------
TELEGRAM_API = "https://api.telegram.org/bot{token}/sendMessage"
ALERT_REGIONS = ["IN"]           # only alert on hot stories in these regions
ALERT_LANG = "hi-Latn"           # description language used in alerts
MAX_ALERTS_PER_RUN = 5           # avoid a flood on the very first run
ALERT_MEMORY_DAYS = 4            # forget alerted ids after this long
