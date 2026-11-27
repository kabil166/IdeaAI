"""Offline tests for the fetcher pipeline. Run: python -m unittest discover tests"""

from __future__ import annotations

import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from fetcher import ai, cluster, config, safety
from fetcher.filter import clean_and_filter, guess_category, matched_groups, normalize, split_title

NOW = datetime(2026, 11, 25, 12, 0, tzinfo=timezone.utc)


def item(title: str, source: str, mins_ago: int, region: str = "IN") -> dict:
    return {"title": title, "source": source, "link": f"https://example.com/{region}/{source}/{title}",
            "published": NOW - timedelta(minutes=mins_ago), "norm": normalize(title), "region": region}


class FilterTests(unittest.TestCase):
    def test_split_title(self):
        self.assertEqual(split_title("Big news - Aaj Tak", "Aaj Tak"), ("Big news", "Aaj Tak"))
        self.assertEqual(split_title("A - B - NDTV", ""), ("A - B", "NDTV"))

    def test_normalize_keeps_devanagari_marks(self):
        self.assertEqual(normalize("सुप्रीम कोर्ट: “ज़मानत”!"), "सुप्रीम कोर्ट ज़मानत")

    def test_keyword_word_boundaries(self):
        self.assertEqual(matched_groups(normalize("SP leader joins BJP"), "IN"), ["politics"])
        self.assertEqual(matched_groups(normalize("Spain wins special match"), "IN"), [])
        self.assertIn("paisa", matched_groups(normalize("Taxes going up"), "IN"))
        self.assertEqual(guess_category(normalize("Mehngai se janta pareshan"), "IN"), "paisa")

    def test_region_keyword_rules(self):
        raw = [{"raw_title": t + " - Src", "feed_source": "Src", "link": f"https://x/{i}",
                "published": NOW, "region": r}
               for i, (t, r) in enumerate([("Cricket score update", "IN"), ("Black Friday kitchen deals", "US"),
                                           ("Senate passes budget bill", "US"), ("PTI leaders meet in Lahore", "PK"),
                                           ("PTI leaders meet in Lahore", "GB")])]
        kept = clean_and_filter(raw, NOW)
        # Every region needs a keyword; region extras (PTI) only apply to their region.
        self.assertEqual([(k["region"], k["title"]) for k in kept],
                         [("US", "Senate passes budget bill"), ("PK", "PTI leaders meet in Lahore")])
        self.assertEqual(guess_category(normalize("Senate passes budget bill"), "US"), "paisa")


class ClusterTests(unittest.TestCase):
    def test_merge_is_region_scoped_and_idempotent(self):
        items = [
            item("Supreme Court grants bail to AAP leader in excise case", "NDTV", 90),
            item("AAP leader gets bail from Supreme Court in excise policy case", "India Today", 60),
            item("Supreme Court grants bail to AAP leader in excise case", "BBC", 30, region="GB"),
        ]
        clusters: list = []
        self.assertEqual(cluster.merge_items(clusters, items), (3, 2))
        regions = sorted(c["region"] for c in clusters)
        self.assertEqual(regions, ["GB", "IN"])
        ids = sorted(c["id"] for c in clusters)
        self.assertEqual(len(set(ids)), 2)  # same title, different region -> different id
        self.assertEqual(cluster.merge_items(clusters, items), (0, 0))
        self.assertEqual(sorted(c["id"] for c in clusters), ids)

    def test_subset_headlines_do_not_merge(self):
        n = normalize
        long = n("18 years after murder convict jumps parole, vanishes, Raipur police register FIR")
        self.assertLess(cluster.similar(n("Delhi Police register FIR"), long), config.CLUSTER_SIMILARITY)
        self.assertLess(cluster.similar(n("Diljit Dosanjh's Bengaluru concert receives bomb threat; Police register FIR"), long),
                        config.CLUSTER_SIMILARITY)
        # Same story, different wording, still merges
        self.assertGreaterEqual(cluster.similar(n("Supreme Court grants bail to AAP leader in excise case"),
                                                n("AAP leader gets bail from Supreme Court in excise policy case")),
                                config.CLUSTER_SIMILARITY)
        self.assertGreaterEqual(cluster.similar(n("Murder convict jumps parole after 18 years, Raipur police register FIR"), long),
                                config.CLUSTER_SIMILARITY)

    def test_finalize_scores_and_categories(self):
        clusters: list = []
        cluster.merge_items(clusters, [item("Supreme Court grants bail to AAP leader", s, 30)
                                       for s in ("NDTV", "LiveLaw", "Aaj Tak")])
        out = cluster.finalize(clusters, NOW)
        cluster.apply_ai(out, {})
        self.assertEqual(out[0]["label"], "hot")
        self.assertEqual(out[0]["category"], "court")
        self.assertEqual(out[0]["sources"], ["NDTV", "LiveLaw", "Aaj Tak"])


class AITests(unittest.TestCase):
    def setUp(self):
        clusters: list = []
        cluster.merge_items(clusters, [
            item("GST council cuts tax on insurance premiums", "Mint", 20),
            item("GST council cuts tax on insurance premium payments", "ET", 10),
            item("Opposition walks out of Lok Sabha over price rise", "NDTV", 50),
        ])
        self.clusters = cluster.finalize(clusters, NOW)
        self.state = {"alerted": {}, "ai_cache": {}}

    def fake_model(self, prompt: str):
        ids = [c["id"] for c in self.clusters if c["id"] in prompt]
        if '"description"' in prompt:
            return {"stories": [{"id": i, "description": {l: f"desc {l}" for l in config.LANGUAGES},
                                 "tags": ["GST", "tax", "tax"], "category": "paisa"} for i in ids]}
        if '"facts"' in prompt:
            srcs = {c["id"]: c["sources"] for c in self.clusters}
            return {"stories": [{"id": i, "facts": [{"claim": "GST council cut tax", "sources": srcs[i][:1]}],
                                 "script": {"hook": "h", "beats": [{"time": "0-3s", "say": "a"}, {"say": "b"}, {"say": "c"}]},
                                 "titles": ["t"], "hashtags": ["gst"]} for i in ids]}
        return {"stories": [{"id": i, "ideas": [{"title": "t", "hook": "h", "short_angle": "s"}] * 3}
                            for i in ids]}

    def test_enrich_fills_cache_and_is_cached(self):
        with mock.patch("fetcher.ai.time.sleep"):
            stats = ai.enrich(self.clusters, self.state, NOW, generate=self.fake_model)
        self.assertEqual(stats["described"], 2)
        self.assertEqual(stats["ideas"], 2)
        entry = self.state["ai_cache"][self.clusters[0]["id"]]
        self.assertEqual(entry["tags"], ["gst", "tax"])
        self.assertEqual(entry["ideas_lang"], "hi-Latn")
        cluster.apply_ai(self.clusters, self.state["ai_cache"])
        self.assertNotIn("_at", self.clusters[0]["ai"])
        # Second run: everything cached, no calls.
        again = ai.enrich(self.clusters, self.state, NOW, generate=self.fake_model)
        self.assertEqual(again["calls"], 0)

    def test_bad_output_is_skipped(self):
        bad_cases = [
            "not json at all",
            {"stories": [{"id": "nope", "description": {"en": "x"}}]},
            {"stories": [{"id": self.clusters[0]["id"], "description": {"hi": "only hindi"}}]},
        ]
        for bad in bad_cases:
            self.assertEqual(ai.validate_descriptions(bad, {c["id"] for c in self.clusters}), {})
        two_ideas = {"stories": [{"id": self.clusters[0]["id"],
                                  "ideas": [{"title": "t", "hook": "h", "short_angle": "s"}] * 2}]}
        self.assertEqual(ai.validate_ideas(two_ideas, {self.clusters[0]["id"]}), {})

    def test_rate_limit_stops_run(self):
        calls = []

        def limited(prompt):
            calls.append(1)
            raise ai.AIStop("429")
        stats = ai.enrich(self.clusters, self.state, NOW, generate=limited)
        self.assertEqual(len(calls), 1)
        self.assertEqual(stats["described"], 0)

    def test_brief_validation_demotes_unattributed_facts(self):
        cl = self.clusters[0]
        data = {"stories": [{
            "id": cl["id"],
            "facts": [{"claim": "Council cut GST on insurance", "sources": [cl["sources"][0].upper()]},
                      {"claim": "Minister resigned", "sources": ["Made Up Times"]}],
            "unconfirmed": ["Whether prices fall"],
            "script": {"hook": "Hook!", "beats": [{"time": "0-3s", "say": "One", "onscreen": "1"}, {"say": "Two"}, {"say": "Three"}], "cta": "Comment!"},
            "titles": ["Title"], "hashtags": ["GST news", "#tax"],
        }]}
        out = ai.validate_briefs(data, [cl])[cl["id"]]
        self.assertEqual(out["facts"], [{"claim": "Council cut GST on insurance", "sources": [cl["sources"][0]]}])
        self.assertIn("Minister resigned", out["unconfirmed"])   # fake source -> not a fact
        self.assertEqual(out["hashtags"], ["#GSTnews", "#tax"])
        short = {"stories": [{**data["stories"][0], "script": {"hook": "h", "beats": [{"say": "x"}]}}]}
        self.assertEqual(ai.validate_briefs(short, [cl]), {})      # too few beats

    def test_prompt_contains_only_headlines(self):
        prompt = ai.describe_prompt(self.clusters[:1])
        self.assertIn("GST council cuts tax", prompt)
        self.assertNotIn("https://", prompt)


class SafetyTests(unittest.TestCase):
    def check(self, titles, sources=("NDTV", "The Hindu")):
        items = [item(t, s, 30) for t, s in zip(titles, sources)]
        return safety.assess({"items": items, "sources": list(dict.fromkeys(sources))})

    def test_levels(self):
        self.assertEqual(self.check(["GST council cuts tax on insurance", "GST cut on insurance"])["level"], "ok")
        allegation = self.check(["Minister accused of land scam, FIR filed", "FIR against minister"])
        self.assertEqual(allegation["level"], "careful")
        self.assertEqual([f["key"] for f in allegation["flags"]][:2], ["allegation", "police_case"])
        self.assertIn("aarop hai", allegation["tips"][0])
        high = self.check(["नाबालिग से दुष्कर्म का आरोप, आरोपी गिरफ्तार", "Minor raped, accused arrested"])
        self.assertEqual(high["level"], "high")
        self.assertIn("BNS", high["tips"][0])

    def test_sources_and_conviction(self):
        single = self.check(["Budget passed in assembly"], sources=("Some Blog",))
        self.assertEqual(single["level"], "ok")          # topic is fine...
        self.assertFalse(single["verified"])             # ...but not confirmed yet
        self.assertIn("Only one outlet", single["tips"][0])
        self.assertTrue(self.check(["GST cut", "GST cut on insurance"])["verified"])
        convicted = self.check(["Ex-MLA convicted and sentenced in fraud case", "Court finds ex-MLA guilty"])
        self.assertTrue(convicted["convicted"])
        self.assertNotIn("allegation", [f["key"] for f in convicted["flags"]])
        self.assertFalse(safety.is_established("Random Blog"))
        self.assertTrue(safety.is_established("The Hindu BusinessLine"))


if __name__ == "__main__":
    unittest.main()
