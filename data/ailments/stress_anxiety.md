---
ailment_id: stress_anxiety
display_name: Stress & Anxiety
aliases:
  - stressed out
  - anxious
  - racing thoughts
  - overwhelmed
  - panic
  - calm down
  - relax
version: 1.0.0
last_updated: 2026-05-13
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408cb0c9b394141e829d
  - trun_dda882ffe91a408cb7e7f9ae1d4366a2
  - trun_dda882ffe91a408ca1a9c422c1b93905
web_searches_run: 21
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Ashwagandha** (KSM-66, Sensoril, or Shoden preferred) — withanolides modulate the HPA axis, reducing morning cortisol 15-30% and easing perceived stress and anxiety. Effects measurable by day 30, peak by day 60. Evidence: strong. Source: Akhgarjand 2022; Chandrasekhar 2012.

- **Vitamin B-Complex** (high-dose, ~3x RDA each) — B6/B9/B12 drive serotonin, dopamine, and GABA synthesis via PLP and methylation; supra-RDA dosing reduces perceived stress in healthy adults. Evidence: strong. Source: Young 2019; Kennedy 2010.
<!-- END merged -->

## Discovery questions

1. **Duration & control** → slot: `duration_weeks`
   "How long has this been going on — days, weeks, or most days for over six months?"
   _Why: ≥6 months excessive worry, hard to control = DSM-5 GAD threshold; <2 weeks usually self-limiting (NICE CG113)._

2. **Driver / sub-presentation** → slot: `anxiety_driver`
   "Specific event (deadline, exam), persistent free-floating worry, or sudden physical waves of panic?"
   _Why: acute → L-theanine 200mg (Hidese 2019); chronic worry → ashwagandha KSM-66 300–600mg or Shoden 120–240mg (Akhgarjand 2022); panic → refer._

3. **Functional impact** → slot: `functional_impairment`
   "Is it affecting work, sleep, eating, or relationships?"
   _Why: clinically significant impairment is a DSM-5 criterion; high → escalate; mild/moderate → supplements appropriate._

4. **Rule out mimics** → slot: `medical_mimic_flag`
   "Palpitations + weight loss + heat intolerance, chest pain on exertion, or high caffeine?"
   _Why: hyperthyroidism (India 10.95%, Unnikrishnan 2013), cardiac causes, caffeine ≥400mg mimic anxiety._

## Misfit signals

- "Persistently low / lost interest / mornings worst" → `mood` (PHQ-9).
- "Racing heart + heat intolerance + weight loss" → hyperthyroid — TSH.
- "Chest pain, exertional or radiating to arm/jaw" → suspected ACS — ER.
- "Wired after coffee / energy drinks" → caffeine-induced — reduce first.
- "Can't fall asleep / wakes at 3am" without daytime worry → `sleep` (CBT-I).
- "Bloating / gut cramps with anxiety" → `gut_digestion`.
- "Worse luteal phase / perimenopausal" → `hormonal_menstrual`.
- "Wake gasping / partner says I stop breathing" → OSA — STOP-Bang; avoid sedating supplements.
- "Drink alcohol every evening to calm down" → AUDIT-C; addiction medicine.

## Red flags

- **Suicidal ideation, plan, intent, or recent self-harm** → emergency (iCall 9152987821 / Vandrevala 1860-2662-345).
- **Panic with chest pain, syncope, severe dyspnoea** → ER rule-out (AHA/ACC 2021).
- **DSM-5 GAD / panic / social anxiety / PTSD / OCD** → SSRI/SNRI + CBT first-line (NICE CG113). Supplements adjunctive.
- **GAD-7 ≥10** (Spitzer 2006) → primary care / psychiatry referral.
- **Acute psychosis, severe agitation, dissociation** → emergency psychiatric assessment.
- **Suspected hyperthyroidism** → TSH/T3/T4; ashwagandha contraindicated.
- **On SSRIs/SNRIs/MAOIs** → ashwagandha serotonin-syndrome case-reports (escitalopram, sertraline); defer to prescriber.
- **On benzodiazepines** → additive sedation with ashwagandha, valerian, kava, melatonin.
- **Pregnancy / lactation** → avoid ashwagandha (France ANSES 2024; NCCIH), kava, valerian, CBD, melatonin.

## Comparison logic

- Chronic worry → **ashwagandha** KSM-66 300–600mg or Shoden 120–240mg, 8 weeks (Akhgarjand 2022 SMD −1.55).
- Acute / situational → **L-theanine 200mg** (Hidese 2019; onset 30–40 min).
- Low-Mg / tension / PMS → **magnesium glycinate** 200–300mg ± B6 30mg (Pickering 2020 n=264; Boyle 2017).
- Multi-domain stress + cognitive load → **B-complex** ~3× RDA, 30–90d (Young 2019 SMD=0.23).
- Stress + fatigue / HPA overlap → **shilajit** adjunct (Surapaneni 2012; small-n).
- Cognitive demand + sleep restriction → **creatine 5g/d** (Xu 2024 SMD=0.31; greater in females).
- Caffeine-driven jitters → reduce intake; pair with **L-theanine** 2:1.

<!-- BEGIN merged -->
### Per-supplement specifics

**ashwagandha:**
- KSM-66 600mg/day matches the Chandrasekhar 2012 protocol; Sensoril works at 125-250mg; Shoden at 120-240mg — all anchor to the same anxiolytic effect.
- Lower doses (under 500mg) over longer durations (over 8 weeks) gave greater benefits per Bonilla 2024.

**vitamin-b-complex:**
- Benefit emerges at ~3x RDA (Kennedy 2010 protocol); FSSAI 1-RDA caps may not deliver trial-level doses.
- Effect is on perceived stress (SMD=0.23) — no significant effect on anxiety or depression in healthy populations.
<!-- END merged -->

## Cross-references

Often co-occurs with: `sleep`, `mood`, `hormonal_menstrual`, `gut_digestion`, `energy`, `focus_cognition`.

- Racing thoughts at night → `sleep` (ashwagandha + magnesium overlap).
- Low mood / anhedonia → `mood` (PHQ-9; saffron overlaps).
- Cycle-linked / perimenopausal → `hormonal_menstrual` (Mg+B6 stronger in PMS).
- IBS + anxiety → `gut_digestion` (psychobiotic strain-specific; modest).
- Fatigue dominant → `energy` (rule out anaemia, B12, hypothyroidism).
- Concentration deficits → `focus_cognition` (L-theanine + caffeine).

## Demographic considerations

- **Pregnancy / lactation:** Avoid herbal anxiolytics; B-complex (folic acid) and omega-3 (DHA ≥200–300mg) acceptable. CBT-first; defer to OB.
- **Elderly (65+):** Pooled anxiety prevalence 18.7% (Susanto 2024). "Start low, go slow"; renal check before Mg; fall risk with sedating combos.
- **Women / perimenopausal:** Mean Indian menopause 45.5 yrs; subclinical hypothyroidism (8.73% women) HAM-A anxiety 49.7% — screen TSH first.
- **Students / exam stress:** ~75% NEET-UG aspirants stress-positive (Kulkarni 2020). Acute interventions (L-theanine, hygiene) over chronic herbs.
- **IT / BPO / shift workers:** High-caffeine + sleep disruption; address those first.
- **India (NMHS 2016):** Current anxiety prevalence ~3.5–3.6%; higher in urban metros and women. Treatment gap 82.9% — supplements address only the lower-severity end. Ashwagandha AYUSH-recognised and India-RCT-rich.

<!-- BEGIN merged -->
### Per-supplement specifics

**ashwagandha:**
- Pregnancy and breastfeeding: avoid (France ANSES 2024; traditional contraindication).
- Hyperthyroid, on levothyroxine, or pre-existing liver disease: avoid — additive thyroid effects and rare idiosyncratic hepatotoxicity (Philips 2023; van der Hooft 2022).

**vitamin-b-complex:**
- India urban adults: ~50% B2, ~46% B6 deficient (Sivakumar 2019) — replete-baseline assumption doesn't hold.
- MTHFR C677T carriers (~40%): 5-MTHF preferred over folic acid to bypass conversion bottleneck.
<!-- END merged -->

## When NOT to supplement

- **DSM-5 GAD / panic / social anxiety / PTSD / OCD** — SSRI/SNRI + CBT first-line (NICE CG113; APA).
- **Acute crisis / suicidality / psychosis** — emergency mental health.
- **Caffeine-driven jitters** — reduce intake first (Vilarim 2011: >50% panic-prone get attacks after caffeine).
- **On SSRIs/SNRIs/MAOIs** — avoid ashwagandha (serotonin syndrome case-reports), 5-HTP.
- **On benzodiazepines / alcohol** — additive sedation with herbal anxiolytics.
- **Pregnancy / lactation** — avoid herbal anxiolytics.
- **Hyperthyroidism / on levothyroxine** — avoid ashwagandha (thyrotoxicosis case-reports).
- **Kava** — FDA hepatotoxicity warning, EMA/WHO restrictions (LiverTox).
- **Oral GABA** — BBB permeability unestablished in humans (Boonstra 2015).
- **Valerian for anxiety** — Cochrane (Miyasaka 2006) insufficient evidence; one trial null vs placebo.
- **CBD for GAD/panic** — heterogeneous evidence, unstandardized dosing, not guideline-endorsed.
- **Melatonin for daytime anxiety** — evidence limited to pre-procedural anxiety.
- **Already-replete** — Mg / B-complex effects concentrate in low-baseline cohorts (Boyle 2017; Young 2019).
