---
ailment_id: gut_digestion
display_name: Gut & Digestion
aliases:
  - bloating
  - gas
  - indigestion
  - irregular
  - gut health
  - IBS
  - constipation
  - acid reflux
version: 1.0.0
last_updated: 2026-05-15
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408cb6a0d053b47e3a82
  - trun_dda882ffe91a408c8d5d14da3d49087f
  - trun_dda882ffe91a408c99a077abcc44e470
web_searches_run: 0
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Prebiotics** (PHGG, inulin, GOS, XOS, psyllium) — selectively fermented fibers that feed gut bacteria, produce SCFAs (butyrate), and support stool frequency, consistency, and microbiome balance; effective from 2.5 g/day bifidogenic to 12 g/day constipation thresholds. Evidence: strong. Source: Kapoor 2017; Watson 2024.

- **Prebiotics + Probiotics (Synbiotic)** — A true synbiotic (per ISAPP 2020) is co-formulated so the prebiotic selectively feeds the co-administered probiotic. Synbiotic supplementation enhances SCFA production and reduces harmful bacteria; effects not seen with either component alone. Evidence: strong. Source: Bai 2025; Swanson 2020.

- **Probiotics** (strain-specific) — Live microbes that enhance gut barrier, competitively exclude pathogens, and modulate immunity; benefits are strain- and dose-specific, not generic. Supports IBS symptoms, antibiotic-associated diarrhea (AAD), and pediatric acute gastroenteritis. Evidence: strong. Source: Goodoory 2023; Szajewska 2015.
<!-- END merged -->

## Discovery questions

1. **Red-flag screen** → slot: `gi_alarm_flags`
   "Any blood in stool, black/tarry stools, unintended weight loss, fevers, anaemia, nocturnal diarrhoea that wakes you, or trouble swallowing?"
   _Why: BSG IBS 2021 / Rome IV alarm features have ~87% sensitivity for lower-GI malignancy — any 'yes' routes to referral._

2. **Bowel pattern (Bristol)** → slot: `ibs_subtype`
   "Last 3 months, stool mostly hard pebbles (Bristol 1–2), normal (3–4), or loose/watery (6–7)?"
   _Why: separates IBS-C / functional constipation (psyllium-first), IBS-D (peppermint oil-first), and IBS-M (probiotic-first) per Rome IV._

3. **Upper-GI character** → slot: `dyspepsia_vs_gerd`
   "If it's upper-belly — burning behind breastbone with reflux, or fullness/pain after meals?"
   _Why: reflux → alginate (avoid peppermint oil); post-meal fullness → peppermint-caraway or STW-5._

4. **Trigger / context** → slot: `gi_trigger_context`
   "Do symptoms track with dairy, wheat/onion/garlic/beans, recent antibiotics, or opioid pain meds?"
   _Why: dairy-only → lactase enzyme (50–79% lactose malabsorption in Indian cohorts); FODMAP cluster → low-FODMAP + PHGG; post-antibiotics → S. boulardii; opioid → refer for PAMORA._

## Misfit signals

User signals that suggest they may NOT actually be in this ailment:

- "Blood in stool / black tarry stools" → IBD / colorectal pathology — refer.
- "Heartburn with chest pain going to my arm/jaw" → possible cardiac ischaemia — emergency.
- "Trouble swallowing / food gets stuck" → stricture, EoE, or malignancy — refer.
- "Wakes me up at night with diarrhoea" → inflammatory / microscopic colitis — refer.
- "Anxiety/panic first, then gut spirals" → likely `stress_anxiety` primary.
- "Family history of celiac / IBD / CRC + similar symptoms" → expedited GI work-up.
- "Self-induced vomiting / restrictive eating" → eating disorder — mental-health referral.
- "Constipation started after opioids" → OIC — often needs PAMORA, not fibre.
- "Only after milk/dairy" → lactose intolerance — lactase enzyme, not IBS treatment.
- "Cycle-linked bloating / hot flashes" → may be `hormonal_menstrual`.

## Red flags

User signals that warrant doctor referral, not supplementation (Rome IV, BSG IBS 2021, NICE NG61, ACG GERD):

- **Rectal bleeding / melena** → urgent GI referral (IBD or CRC).
- **Unintended weight loss >5% in 3–6 months** → urgent GI referral (malignancy / malabsorption).
- **New persistent GI symptoms onset ≥50** → prompt GI work-up (CRC / upper-GI cancer risk).
- **Progressive dysphagia / odynophagia** → urgent endoscopy (stricture / EoE / malignancy).
- **Persistent vomiting** → urgent (obstruction or gastroparesis).
- **Iron-deficiency / unexplained anaemia** → prompt work-up (possible occult bleed).
- **Nocturnal symptoms waking the patient** → not functional — investigate.
- **First-degree family history of CRC / IBD / celiac** → expedited screening.
- **Severe / localised abdominal pain with guarding or fever** → emergency.
- **Severe constipation with suspected impaction** → medical disimpaction (NICE NG61), not bulk fibre.
- **OIC refractory to OTC laxatives** → prescription PAMORA (naloxegol / methylnaltrexone).
- **IBD on biologics / active immunosuppression** → avoid live probiotics (bacteremia risk).

## Comparison logic

Baseline mapping (Phase 3 will enrich with per-supplement specifics):

- IBS-C / functional constipation → **psyllium** ≥10 g/day (titrate, fluids); add **magnesium oxide** ~400 mg elemental if insufficient (van der Schoot 2022).
- IBS-D, pain / bloating dominant → **enteric-coated peppermint oil** 180–225 mg BID (Khanna 2014); add strain-specific probiotic.
- IBS-M / generic microbiome support → strain-specific probiotic (*B. infantis* 35624 ~10⁸ CFU/day, Whorwell 2006); avoid generic blends.
- Functional dyspepsia (postprandial fullness) → **peppermint-caraway** or **STW-5 (Iberogast)**; **ginger** ~1 g/day for nausea.
- Food-triggered gas: legumes → **alpha-galactosidase** with meal; dairy → **lactase** 3000–9000 FCC units with meal.
- GERD → **alginate** 10–20 mL after meals + bedtime (Leiman 2017); safe in pregnancy. Avoid peppermint oil (relaxes LES).
- Indian vegetarian / low-fibre baseline → **psyllium (isabgol)** first; **PHGG** if not tolerated.
- IBS with low mood / anxiety overlay → **B. longum NCC3001** shows signal across both axes.

<!-- BEGIN merged -->
### Per-supplement specifics

**prebiotics:**
- PHGG (Sunfiber) is the only major prebiotic certified Low-FODMAP — preferred for IBS-sensitive users at 5–7 g/day; inulin/FOS/GOS are high-FODMAP and can provoke symptoms.
- Chicory inulin at ≥12 g/day meets the EFSA threshold for normal defecation; XOS achieves bifidogenic effect at the lowest dose (1.4–2.8 g/day).
- Powder format enables flexible multi-gram dosing; sub-gram capsule formats (<1 g/day) are fundamentally undose-able to clinical effect.

**prebiotics+probiotics:**
- Synergistic design (e.g., inulin/FOS paired with *Bifidobacterium* spp.) beats simple co-administration; most Indian-market "synbiotic" capsules are complementary, not synergistic.
- UC: *B. longum* + Synergy 1 (Steed 2010) and Fujimori 2009 — synbiotic outperformed probiotic-only or prebiotic-only for QoL/CDAI.
- Powder/sachet is the only format that can deliver both clinical-dose probiotic AND ≥2.5 g prebiotic; capsule synbiotics typically deliver 100–150 mg FOS (~50× below threshold).

**probiotics:**
- AAD prevention or co-administration with antibiotics: LGG or *S. boulardii* CNCM I-745 at >=5 billion CFU/day; *S. boulardii* is antibiotic-agnostic, take any time.
- IBS: match strain to trial dose — *B. coagulans* MTCC 5856 (LactoSpore) at 2 billion CFU; *B. infantis* 35624 at 1x10^8; *L. plantarum* 299v at 10^10. Trial 8-12 weeks.
- Pediatric AGE: ESPGHAN 2023 conditionally favors LGG and *S. boulardii*; *B. clausii* alone rated "very low" certainty.
<!-- END merged -->

## Cross-references

Often co-occurs with: `stress_anxiety`, `mood`, `sleep`, `immunity`, `hormonal_menstrual`.

- Anxiety/stress amplifies IBS via gut-brain axis → explore `stress_anxiety`; B. longum NCC3001 overlaps.
- Persistent low mood with IBS → explore `mood`.
- Reflux worsening lying down → can drive `sleep` complaints; treat reflux first.
- Recurrent antibiotic courses → consider `immunity` and post-antibiotic *S. boulardii*.
- Perimenstrual / luteal bloating in women → `hormonal_menstrual` overlay; time interventions across the cycle.

## Demographic considerations

- **Pregnancy / lactation:** psyllium and alginates first-line for constipation / reflux (minimal absorption); *Lactobacillus*/*Bifidobacterium* strains and lactase likely safe. Peppermint oil generally avoided in pregnancy; most herbal carminatives lack data.
- **Elderly (65+):** start-low-go-slow on fibre; screen dysphagia before psyllium (aspiration). Magnesium needs renal check (hypermagnesemia in CKD). Fibre can blunt drug absorption — separate by 2 h.
- **Women:** higher IBS-C prevalence; luteal/perimenstrual flares — time fibre / osmotics around the cycle.
- **India:** IBS ~4% (Rome III) to ~20% (Rome IV pooled). Functional constipation 10–16.8%. Lactose malabsorption 38–79% (highest in South India). Dietary fibre ~15–20 g/day vs ICMR 25–38 g (10–20 g gap). Wheat, onion, garlic, lentils are high-FODMAP staples. FSSAI 2022 requires strain-level ID + ≥10⁸ CFU/serving on probiotic labels; sub-gram "fairy-dusted" capsules are common and clinically inert.

Phase 3 will enrich with per-supplement specifics.

<!-- BEGIN merged -->
### Per-supplement specifics

**prebiotics:**
- India context: constipation prevalence ~16.8% (Rome II); Indian IBS skews IBS-M/IBS-D over IBS-C, shifting value toward microbiome modulation, not just constipation relief.
- Elderly: start at 1–3 g/day, titrate slowly; hydration critical with psyllium.
- Pregnancy/lactation: PHGG and psyllium have the best safety data for pregnancy-related constipation.
- SIBO / active IBD: all fermentable prebiotics may worsen symptoms — use only under clinician supervision.

**probiotics:**
- Pediatric AGE: LGG >=10^10 CFU or *S. boulardii* 5-15x10^9 shortens diarrhea ~20-24 h (ESPGHAN 2023).
- Adults on antibiotics: separate bacterial strains 2-3 h from antibiotic dose; *S. boulardii* exempt.
- Immunocompromised, ICU, or central-venous-catheter patients: avoid — rare bacteremia/fungemia risk (PROPATRIA 2008).
<!-- END merged -->

## When NOT to supplement

- **Any red-flag present** — refer; do not delay diagnosis.
- **Acute infectious diarrhoea** — oral rehydration first (WHO); probiotic effect modest, pathogen-dependent.
- **Severe constipation with impaction** — medical disimpaction (NICE NG61), not fibre.
- **Recurrent / post-antibiotic *C. difficile*** — FMT or FDA-approved microbiota therapy (AGA).
- **IBD on biologics / immunosuppression / central venous catheter** — avoid live probiotics (bacteremia / fungemia risk).
- **Already eating ≥25 g fibre/day with persistent bloating** — adding more often worsens; consider low-FODMAP review.
- **IBS with FODMAP sensitivity** — avoid inulin / FOS / GOS; they worsen bloating.
- **Pregnancy without obstetrician sign-off** — most herbal carminatives lack safety data.
- **GERD on long-term PPI** — apple cider vinegar / digestive enzymes have no robust evidence; erodes enamel.
- **OIC unresponsive to OTC laxatives** — prescription PAMORA, not more fibre.
- **"Detox / colon cleanse / leaky-gut protocol"** — not supported (AGA 2020, ISAPP).
- **Generic "probiotic for everyone"** — benefits are strain- and indication-specific (AGA 2020); pick a studied strain or skip.
- **Activated charcoal for bloating** — no efficacy; binds prescription drugs.
