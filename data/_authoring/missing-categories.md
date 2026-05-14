# Missing supplement categories surfaced by ailment-brief authoring

When Phase 2 agents research an ailment, they identify the universe of
evidence-supported supplements for that condition. Any supplement mentioned
that is **NOT** in our 13-supplement RealDose corpus
(`~/RealDose/data/category-research/*-research.md` + `rubrics/*-v2.md`)
is a candidate for the product team to consider adding.

This file is a running log of those gaps — surfaced organically as the
authoring pipeline runs. Feeds back to RealDose for prioritization.

## Schema per entry

- **Supplement name** — common name + canonical slug suggestion
- **Surfaced in ailment(s)** — which Phase 2 briefs mentioned it
- **Evidence cited** — primary studies referenced in the brief
- **Suggested use cases** — what the agent recommended it for
- **Surfaced on** — date the brief was authored

---

## L-theanine

- **Suggested slug:** `l-theanine`
- **Surfaced in ailment(s):** `sleep` (Comparison logic — onset with stress / racing thoughts); `focus_cognition` (acute focus, caffeine-jitter alternative)
- **Evidence cited:** Hidese 2019 (200mg, anxiety + sleep quality); Nawarathna 2025 (high-dose L-theanine + caffeine RCT, sleep-deprived adults); Sohail 2021 systematic review
- **Suggested use cases:** onset insomnia with stress driver; calm-attention acute focus (caffeine + L-theanine 100–200mg)
- **Surfaced on:** 2026-05-13

## Glycine

- **Suggested slug:** `glycine`
- **Surfaced in ailment(s):** `sleep` (Comparison logic — onset, non-hormonal preferred)
- **Evidence cited:** Yamadera 2007 (3g at bedtime, sleep quality)
- **Suggested use cases:** onset insomnia, non-hormonal preference (alternative to melatonin)
- **Surfaced on:** 2026-05-13

## Boswellia

- **Suggested slug:** `boswellia` (Indian Ayurvedic context relevant)
- **Surfaced in ailment(s):** `joint_mobility` (Comparison logic — joint pain, anti-inflammatory)
- **Evidence cited:** Parallel Q1 graded slightly higher than omega-3 for joint outcomes; recent meta-analyses; Ayurvedic salience in India
- **Suggested use cases:** osteoarthritis pain, knee joint discomfort
- **Surfaced on:** 2026-05-13

## Curcumin / Turmeric

- **Suggested slug:** `curcumin` (or `turmeric`)
- **Surfaced in ailment(s):** `joint_mobility` (Comparison logic adjunct)
- **Evidence cited:** Recent meta-analyses for OA; Indian dietary + Ayurvedic context
- **Suggested use cases:** osteoarthritis, anti-inflammatory adjunct
- **Surfaced on:** 2026-05-13

## CoQ10

- **Suggested slug:** `coq10`
- **Surfaced in ailment(s):** `energy` (statin-associated myopathy; mitochondrial fatigue contexts)
- **Evidence cited:** Mixed-population meta-analyses; statin-myopathy specific RCTs (per Parallel research)
- **Suggested use cases:** statin-associated fatigue, mitochondrial conditions
- **Surfaced on:** 2026-05-13

## Rhodiola

- **Suggested slug:** `rhodiola` (or `rhodiola-rosea`)
- **Surfaced in ailment(s):** `energy` (adaptogen for stress-related fatigue); `focus_cognition` (burnout / shift-work mental fatigue)
- **Evidence cited:** Adaptogen literature (per Parallel research); Cropley 2015; PMC9228580 systematic review; SHR-5 extract
- **Suggested use cases:** stress-related fatigue, mental performance under stress; faster onset than ashwagandha (days–weeks)
- **Surfaced on:** 2026-05-13

## Iron (standalone supplementation)

- **Suggested slug:** `iron`
- **Surfaced in ailment(s):** `energy` (red flag — iron-deficiency anemia is physician-managed)
- **Evidence cited:** NFHS-5 anemia stats; NHM IFA program; ferritin thresholds
- **Suggested use cases:** Iron-deficiency anemia in menstruating women, postpartum, vegetarian populations. **Note:** physician-managed in India — may not fit OTC product model
- **Surfaced on:** 2026-05-13

## Vitamin B12 (standalone — distinct from B-complex)

- **Suggested slug:** `vitamin-b12`
- **Surfaced in ailment(s):** `energy` (51% deficiency in India per literature, especially vegetarians)
- **Evidence cited:** Indian B12 deficiency prevalence (51-70% per literature); vegetarian-specific
- **Suggested use cases:** Vegetarian-population deficiency, elderly cobalamin malabsorption
- **Surfaced on:** 2026-05-13

## Vitamin D

- **Suggested slug:** `vitamin-d`
- **Surfaced in ailment(s):** `joint_mobility` (calcium cofactor), `energy` (sarcopenia/fatigue context)
- **Evidence cited:** India-specific deficiency rates; sarcopenia; bone health
- **Suggested use cases:** Sun-deprived populations, sarcopenia in elderly, post-menopausal bone health
- **Surfaced on:** 2026-05-13

## Silexan (lavender)

- **Suggested slug:** `silexan` (or `lavender-oil`)
- **Surfaced in ailment(s):** `stress_anxiety` (Parallel ranked as strong evidence; correctly omitted from brief per portfolio scope)
- **Evidence cited:** Strong per Parallel research; Kasper trials
- **Suggested use cases:** Generalized anxiety, sleep with anxiety driver
- **Surfaced on:** 2026-05-13

## Saffron

- **Suggested slug:** `saffron`
- **Surfaced in ailment(s):** `stress_anxiety` (mixed anxiety-depression evidence)
- **Evidence cited:** Anxiety-depression meta-analyses (per Parallel research)
- **Suggested use cases:** Mild-moderate depression / mood + anxiety overlap
- **Surfaced on:** 2026-05-13

## Holy Basil / Tulsi

- **Suggested slug:** `tulsi` (or `holy-basil`)
- **Surfaced in ailment(s):** `stress_anxiety` (Ayurveda / AYUSH-recognized)
- **Evidence cited:** Low-quality clinical evidence; AYUSH recognition; strong Indian cultural fit
- **Suggested use cases:** Stress reduction, adaptogen complement
- **Surfaced on:** 2026-05-13

## Bacopa monnieri (Brahmi)

- **Suggested slug:** `bacopa-monnieri`
- **Surfaced in ailment(s):** `focus_cognition` (Comparison logic — chronic memory support, healthy adult)
- **Evidence cited:** Kongkeaw 2014 meta-analysis; 2024 systematic review (22 trials, attention + memory free recall); CDRI-08 standardized extract
- **Suggested use cases:** chronic memory consolidation, healthy adults; needs ≥8–12 weeks; Ayurvedic heritage in India (BacoMind, Bacopin)
- **Surfaced on:** 2026-05-13

## Caffeine (as supplement category)

- **Suggested slug:** `caffeine`
- **Surfaced in ailment(s):** `focus_cognition` (Comparison logic — acute focus, sleep-deprivation)
- **Evidence cited:** Kamimori 2015 (RCT, sleep-deprivation cognitive function); 2025 meta-analysis (31 trials, attention SMD ~0.27–0.28)
- **Suggested use cases:** acute alertness/vigilance; sleep-deprivation cognitive offset (caution: anxiety, cardiac)
- **Surfaced on:** 2026-05-13

## Citicoline (CDP-choline)

- **Suggested slug:** `citicoline`
- **Surfaced in ailment(s):** `focus_cognition` (Comparison logic — age-related decline, post-stroke vascular cognitive impairment)
- **Evidence cited:** Synodos 2023 review; PMC9936398 (MCI); EFSA 2024 (declined claim); Secades reviews
- **Suggested use cases:** post-stroke cognitive recovery; vascular cognitive impairment; age-related memory complaints. **Note:** dual prescription/nutraceutical status in India
- **Surfaced on:** 2026-05-13

## Lion's mane (Hericium erinaceus)

- **Suggested slug:** `lions-mane`
- **Surfaced in ailment(s):** `focus_cognition` (When NOT — only small unreplicated MCI pilots; flagged as weak evidence)
- **Evidence cited:** Mori 2009 (n=30, MCI, 16 weeks); ADDF Cognitive Vitality — weak overall
- **Suggested use cases:** Currently insufficient evidence for healthy adults; would require larger replication. **Note:** flagged for "When NOT to supplement" — do not stock until evidence strengthens
- **Surfaced on:** 2026-05-13

---

## How this gets used

1. **RealDose product / eval pipeline team** reviews this list periodically.
2. Categories with consistent surfacing across multiple ailments → high priority for eval rubric authoring.
3. New category onboarding triggers the Linear ticket workflow (`scripts/rag-authoring/onboard-new-category.ts`) which:
   - Adds entry to RealDose `data/rubrics/<slug>-evaluation-rubric-v2.md`
   - Adds entry to RealDose `data/category-research/<slug>-research.md`
   - Regenerates ailment-supplement matrix (Phase 0.5)
   - Re-runs Phase 3 supplement-pass for the new supplement → produces fragments
   - Re-runs Phase 4 merge → existing ailment briefs auto-include the new supplement

## Chatbot UX implication

Until a missing category is added, the chat may recommend it (per evidence)
but have no `lookup_supplement_facts(supplement: <slug>)` data and no product
to suggest. System prompt should instruct the LLM to handle gracefully:
"Evidence supports L-theanine for stress-driven sleep onset; we don't
currently carry it but here's [an in-catalog alternative]."

This is a known gap-handling pattern, not a bug.
