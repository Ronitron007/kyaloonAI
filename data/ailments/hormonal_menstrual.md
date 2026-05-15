---
ailment_id: hormonal_menstrual
display_name: Hormonal & Menstrual
aliases:
  - PCOS
  - periods
  - hormonal balance
  - menstrual cramps
  - irregular cycles
version: 1.0.0
last_updated: 2026-05-15
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408c8d409aebf4cf8a1d
  - trun_dda882ffe91a408cb51c69d90f7db635
  - trun_dda882ffe91a408cbc361e0cc7b9871b
web_searches_run: 0
generated_by: phase_2_ailment_synthesizer_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Ashwagandha** (KSM-66 or Shoden) — cortisol reduction frees pregnenolone for androgen synthesis; raises testosterone, DHEA-S, and LH in males. Modest effect sizes in aging or stressed males. Evidence: moderate. Source: Lopresti 2019; Smith 2021.

- **Shilajit** (PrimaVie standardized extract) — upstream androgenic support; 500 mg/day raised total testosterone ~20% and DHEAS ~31% in healthy men aged 45–55 over 90 days, with LH/FSH preserved. Evidence: moderate. Source: Pandit 2016; Biswas 2010.
<!-- END merged -->

## Discovery questions

1. **Cycle pattern + energy balance** → slot: `cycle_and_energy_state`
   "Have periods changed in frequency, stopped, or become very irregular lately — and around the same time, any large unintentional weight loss, very low body weight, heavy training load, or major stress?"
   _Why we ask: separates PCOS-pattern oligo/amenorrhoea from Functional Hypothalamic Amenorrhoea (FHA), which needs refeeding not supplements (ESHRE 2023 PCOS guideline)._

2. **Androgen-excess signals** → slot: `androgen_excess_flag`
   "Any increased facial / body hair, persistent jawline acne, scalp hair thinning, or sudden central weight gain?"
   _Why we ask: Rotterdam criterion for PCOS; pushes toward inositol / NAC / omega-3 / vitamin D path versus a pure dysmenorrhoea or perimenopause path._

3. **Thyroid / systemic overlay** → slot: `thyroid_screen_flag`
   "Persistent fatigue, cold intolerance, constipation, dry skin, hair loss — or the opposite, palpitations, heat intolerance, unexplained weight loss?"
   _Why we ask: thyroid disorders drive menstrual irregularity directly and need TSH / fT4 before any hormonal supplement; subclinical hypothyroidism prevalence in Indian women ~11% (Sharma 2018)._

4. **Pain character + bleeding burden** → slot: `pain_and_bleeding_profile`
   "If pain is the main issue — cramping on days 1–2 of a normal-flow period (primary), or progressively worsening pain, pain during sex, or very heavy bleeding with large clots (secondary)?"
   _Why we ask: primary dysmenorrhoea is the only pain sub-type with reasonable supplement evidence (magnesium acute; omega-3 maintenance); secondary dysmenorrhoea or HMB indicates structural pathology._

## Misfit signals

- "No period for 6+ months and I've lost weight / train a lot / very stressed" → likely Functional Hypothalamic Amenorrhoea — refeeding and energy availability, not supplements; endocrinology if amenorrhoea >3 months.
- "Always cold, tired, constipated, weight gain, hair loss" → likely hypothyroidism — TSH/fT4 before any supplement.
- "Milky nipple discharge and I'm not pregnant or breastfeeding" → likely hyperprolactinaemia / prolactinoma — endocrine referral.
- "Very heavy periods with large clots / soaking pads hourly" → structural pathology (fibroids, adenomyosis, polyps) — gynaecology imaging.
- "Period pain worsening year over year, pain during sex, NSAIDs not helping" → secondary dysmenorrhoea (likely endometriosis) — gynaecology referral.
- "Irregular cycles in my 40s with hot flushes / night sweats" → perimenopause path — distinct supplement profile; consider `stress_anxiety` and `sleep` overlays.
- "Missed period, nausea, breast tenderness" → rule out pregnancy first (hCG); halt supplement recommendations until confirmed.
- "Low mood / can't sleep + irregular cycles" → may be `mood` or `sleep` driving the complaint; address upstream.

## Red flags

- **Heavy menstrual bleeding** (soaking a pad/tampon hourly, large clots, PBAC >100, or bleeding >7 days) → gynaecology + pelvic ultrasound; rule out fibroids / adenomyosis / endometrial pathology.
- **Intermenstrual or postcoital bleeding** → urgent gynaecology (NICE 2-week-wait pathway); rule out cervical / endometrial cancer.
- **Postmenopausal bleeding** (any bleeding after 12 months amenorrhoea) → urgent gynaecology; endometrial cancer until proven otherwise.
- **Severe dysmenorrhoea unresponsive to NSAIDs or hormonal therapy** → gynaecology; likely endometriosis / adenomyosis.
- **Secondary amenorrhoea >3 months** (previously regular) or **>6 months** (previously irregular), excluding pregnancy → gynaecology / endocrinology; rule out PCOS, POI, hyperprolactinaemia, FHA, thyroid disease.
- **Sudden virilisation** (deepening voice, clitoromegaly, rapidly progressive hirsutism) → urgent endocrinology; possible androgen-secreting tumour.
- **Vasomotor symptoms before age 40** → endocrinology + FSH testing; possible Premature Ovarian Insufficiency (POI).
- **Galactorrhoea without pregnancy / lactation**, especially with visual changes → endocrinology + MRI pituitary; possible prolactinoma.
- **Positive or possible pregnancy** → halt all supplement recommendations; clinician-only path.

## Comparison logic

- **PCOS / insulin resistance / irregular cycles** → inositols (myo-inositol + D-chiro-inositol 40:1, 2–4 g/day MI) — strongest evidence; restores ovulation, lowers HOMA-IR.
- **PCOS / ovulatory dysfunction (clomiphene-resistant)** → NAC 1.2–1.8 g/day — moderate evidence for ovulation rates.
- **PCOS + dyslipidaemia / metabolic overlay** → omega-3 EPA+DHA 1–3 g/day; overlaps `cardiometabolic` path.
- **Primary dysmenorrhoea — acute pain** → magnesium 200–300 mg elemental/day (citrate or glycinate), started a few days before menses — moderate evidence.
- **Primary dysmenorrhoea — long-term modulation** → omega-3 EPA+DHA ~1 g/day continuously for 2–3 months — high-quality evidence for pain-intensity reduction.
- **PMS — mood / mastalgia** → vitex agnus-castus 20–40 mg/day standardised extract — moderate evidence.
- **Perimenopausal stress / sleep / mood overlay** → ashwagandha (KSM-66 300 mg BID) short-term 8–12 weeks — low-to-moderate evidence; shatavari 500–1000 mg/day similarly modest.
- **HMB-driven iron-deficiency anaemia** → oral iron 60–120 mg elemental/day after ferritin / Hb confirmation — first-line, strong evidence.
- **Documented vitamin D deficiency** (very common in India) → 1000–2000 IU/day baseline; 50,000 IU/week × 8 weeks if deficient. Modest PCOS metabolic benefit; useful adolescent dysmenorrhoea adjunct.

<!-- BEGIN merged -->
### Per-supplement specifics

**ashwagandha:**
- KSM-66 600mg/day matches Wankhede 2015 and Chauhan 2022 testosterone protocols (+17% T); Shoden 21mg withanolide glycosides delivers comparable +14.7% T at lower dose (Lopresti 2019).
- For oligospermic men: KSM-66 675mg/day raised sperm count 167% and motility 57% over 90 days (Ambiye 2013).
<!-- END merged -->

## Cross-references

Often co-occurs with: `weight_metabolism`, `cardiometabolic`, `stress_anxiety`, `mood`, `sleep`, `energy`, `gut_digestion`.

- PCOS phenotype with central adiposity → `weight_metabolism` and `cardiometabolic` (insulin resistance is the shared driver).
- PMS / perimenopausal mood and irritability → `mood` and `stress_anxiety` (ashwagandha overlaps).
- Perimenopausal sleep disruption (hot flushes, night waking) → `sleep` path.
- Iron-deficiency anaemia from heavy menses → fatigue picture mimics `energy`; treat the iron and bleeding cause, not "energy supplements".
- Dysmenorrhoea + IBS-pattern bloating → `gut_digestion` overlay.

## Demographic considerations

- **Pregnancy planning / pregnancy / lactation:** stop herbal hormonal supplements (ashwagandha, shatavari, vitex, berberine, shilajit, therapeutic-dose NAC). Prioritise folic acid 400–800 µg/day pre-conception, iron 30–60 mg/day, iodine 150–250 µg/day, vitamin D 1000–2000 IU/day (up to 6,400 IU/day if breastfeeding and deficient). Pregnancy test before any hormonal-axis supplement.
- **Adolescents:** focus on bone accrual and primary dysmenorrhoea — vitamin D 1000 IU/day (also modestly reduces period-pain severity), calcium 1000–1300 mg/day, iron 30 mg/day if heavy menses. Avoid androgenic herbs (shilajit, high-dose ashwagandha) without specialist input.
- **Perimenopause / postmenopause:** bone density (vitamin D 1000 IU + calcium ~1.5 g/day), modest vasomotor relief (omega-3 1–2 g/day), mood / sleep (ashwagandha or shatavari short-term). Soy isoflavones are NOT equivalent to HRT — modest hot-flush reduction only. Iron unneeded unless documented deficiency.
- **South Asian / India phenotype:** higher PCOS prevalence and insulin resistance at lower BMI; routine vitamin D 1000–2000 IU/day reasonable given endemic deficiency; B12 deficiency common in vegetarian patterns. Many local Ayurvedic preparations (Ashokarishta, multi-herb tonics) have only weak preparation-specific evidence — heavy-metal contamination of unbranded herbal products is a real concern (Saper 2008 JAMA: 21% of US-marketed Ayurvedic medicines contained Pb / Hg / As).
- **Gender / rubric gap:** the two supplements RealDose currently flags for `hormonal_menstrual` (shilajit, ashwagandha) carry their strongest evidence in **male** populations (testosterone, fertility). The dominant female options (inositols, magnesium, omega-3, vitamin D, vitex, NAC) sit outside the current RealDose rubric catalogue — flag for catalogue expansion.

<!-- BEGIN merged -->
### Per-supplement specifics

**ashwagandha:**
- Aging or overweight males (40-70): most consistent testosterone response per Lopresti 2019; effect smaller in healthy young males.
- Subclinical hypothyroidism (~11% of Indian women): T3 +41.5%, T4 +19.6% at 8 weeks (Sharma 2018) — beneficial; contraindicated in hyperthyroidism.

**shilajit:**
- Men 45–55: 500 mg/day standardized extract for at least 90 days matches the Pandit 2016 testosterone RCT regimen.
- Oligospermic men: 200 mg/day for 90 days improved sperm count, motility, and testosterone (Biswas 2010, single-arm).
<!-- END merged -->

## When NOT to supplement

- **Pregnancy, breastfeeding, or active IVF / ART** — safety data inadequate for most hormonal-axis supplements; defer to obstetrician / reproductive endocrinologist.
- **Acute severe pelvic pain, suspected ectopic, or new postcoital bleeding** — emergency / urgent gynaecology, not a supplement scenario.
- **Undiagnosed amenorrhoea >3 months, undiagnosed virilisation, undiagnosed galactorrhoea** — labs and imaging first; supplements cannot replace endocrine work-up.
- **On hormonal contraception or HRT** — adding ashwagandha, vitex, or soy isoflavones offers no proven added benefit and risks interaction; defer to prescriber.
- **Known fibroids, endometrial hyperplasia, or hormone-sensitive cancer history** — avoid estrogenic / unclear-mechanism herbals (shatavari, soy isoflavones, vitex) without specialist clearance.
- **HMB with anaemia, before work-up** — diagnose the bleeding cause first; iron supplementation is appropriate but the underlying pathology still needs imaging.
- **Already-replete adults** (normal ferritin, 25(OH)D, B12) — corresponding micronutrient supplementation is low-yield; vitamin B6 >200 mg/day chronically can cause sensory peripheral neuropathy.
- **Refuted consumer claims — proactive pushback:**
  - "Shilajit balances female hormones" → no RCT evidence in women; existing evidence is male-fertility / testosterone only; heavy-metal contamination risk in unbranded products.
  - "Ashwagandha reverses PCOS" → small heterogeneous trials, no high-certainty data for cycle regularity or ovulation.
  - "Saffron cures PCOS" → modest PMS / dysmenorrhoea signal at best; not a cure.
  - "Calcium-D-glucarate detoxes estrogen" → theoretical mechanism only, no human RCT outcome data.
  - "Evening primrose oil treats PMS" → Cochrane and recent meta-analyses null / inconsistent.
  - "Soy isoflavones equal HRT" → modest hot-flush reduction only; not equivalent.
  - "Fenugreek normalises cycles" → low-quality evidence; not a primary intervention.
