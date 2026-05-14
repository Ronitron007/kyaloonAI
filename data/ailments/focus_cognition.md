---
ailment_id: focus_cognition
display_name: Focus & Cognition
aliases:
  - brain fog
  - can't concentrate
  - memory
  - mental clarity
  - sharper
  - focus better
version: 1.0.0
last_updated: 2026-05-13
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408ca1a9c422c1b93905
  - trun_dda882ffe91a408cb7e7f9ae1d4366a2
  - trun_dda882ffe91a408cb0c9b394141e829d
web_searches_run: 16
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Creatine** (monohydrate, 5g/d) — supplies cerebral phosphocreatine via SLC6A8 transport across the BBB, supporting memory and processing speed. Effect is modest (SMD=0.31) and largest under metabolic stress. EFSA declined the cognitive health claim in 2024. Evidence: moderate. Source: Xu 2024.

- **Vitamin B-Complex** (VITACOG protocol: B9 0.8 mg + B12 0.5 mg + B6 20 mg) — lowers homocysteine and slows brain atrophy in MCI; benefit concentrated in elevated-homocysteine subgroup, not healthy adults. Evidence: moderate. Source: Smith 2010; Douaud 2013.

- **Ashwagandha** (KSM-66) — BDNF upregulation and reduced neural oxidative stress may aid executive function and processing speed in adults with mild cognitive impairment. Single unreplicated pilot. Evidence: weak. Source: Choudhary 2017.

- **Magnesium L-threonate** (Magtein) — unique CNS penetration via the threonate carrier supports synaptic Mg and memory pathways. Preclinical and one small human RCT only; landmark trial used a multi-ingredient formula. Evidence: weak. Source: Slutsky 2010; Liu 2022.
<!-- END merged -->

## Discovery questions

1. **Onset & pattern** → slot: `onset_pattern`
   "Gradual over years, sudden after illness, or lifelong since school?"
   _Why: gradual + 65+ → MCI (MoCA); post-infectious → long-COVID; lifelong → adult ADHD (ASRS) — none supplement-first._

2. **Driver** → slot: `cognition_driver`
   "Biggest contributor — poor sleep, stress, low energy, low mood, or none?"
   _Why: stress → ashwagandha/rhodiola; sleep-dep → caffeine acute, creatine chronic; low mood → `mood` first; fatigue → `energy`._

3. **Acute vs chronic horizon** → slot: `acute_or_chronic_goal`
   "Need help today or steady support over weeks/months?"
   _Why: acute → caffeine ± L-theanine; subacute → adaptogens, creatine; chronic → bacopa, omega-3 in MCI._

4. **Deficiency risk** → slot: `deficiency_risk`
   "Vegetarian, heavy periods, low sun, or tested low on B12/iron/vitamin D?"
   _Why: India B12 deficiency 45–55% (60–65% vegetarians); women 15–49 anaemic 57% (NFHS-5); vit D inadequate 50–90%. Repletion high-yield; replete null (Ford & Almeida 2012)._

## Misfit signals

- "Tired all the time, thinking is slow" → `energy`/anaemia/hypothyroidism — CBC + ferritin + TSH.
- "Fall asleep at desk / nodding off driving" → OSA — STOP-BANG / Epworth, sleep medicine.
- "Been like this since school" → adult ADHD — ASRS v1.1.
- "Started after COVID" → long-COVID — rehab, not supplements.
- "Persistently low, no interest" → `mood` (PHQ-9 ≥10).
- "Forgetting recent events, family says it's worse" → MCI/dementia — MoCA, neurology.
- "Foggy + hot flashes + irregular periods" → `hormonal_menstrual`.
- "Racing thoughts that won't switch off" → `stress_anxiety` (GAD-7).

## Red flags

- **Sudden facial droop / arm weakness / slurred speech / sudden vision-balance loss** → FAST — emergency 102/108 (AHA/ASA).
- **Acute confusion + fluctuating attention** → delirium — emergency workup (NICE CG103).
- **Rapidly progressive decline over weeks** → urgent neurology (autoimmune encephalitis, prion).
- **New focal neuro signs / severe headache with vomiting** → emergency imaging.
- **Cognitive symptoms + neuropathy / gait disturbance** → urgent B12 workup; delay risks permanent damage.
- **PHQ-9 ≥10 with item-9 suicidality** → urgent mental health.
- **MoCA <24/30 (educ-adjusted) with functional decline** → memory clinic.
- **STOP-BANG ≥3 in safety-critical driver** → expedited sleep medicine.
- **Suspected adult ADHD (ASRS ≥4 + lifelong)** → psychiatry; no self-treat with "nootropic" stacks.
- **Concussion symptoms persisting >12 weeks** → concussion clinic.

## Comparison logic

- Acute focus, sleep-deprived → **caffeine** 100–200mg (Kamimori 2015).
- Caffeine causes jitter → **caffeine 50–100mg + L-theanine 100–200mg** (Nawarathna 2025).
- Stress-driven fog → **ashwagandha** 300–600mg/day standardized root (Choudhary 2017).
- Burnout / shift-work → **rhodiola** 200–600mg/day (Cropley 2015).
- Chronic memory, healthy adult → **bacopa** 300mg/day ≥12 weeks (Kongkeaw 2014).
- Vegetarian / sleep-deprived → **creatine** 3–5g/day (Xu 2024 SMD=0.31).
- MCI 65+ with high homocysteine → **vitamin-b-complex** B9/B12/B6 (VITACOG, Smith 2010).
- MCI 65+ with low fish intake → **omega-3** 1–2g/day EPA+DHA (null in healthy ≥60, Sydenham 2012).
- Cognitive-positioned magnesium → **magnesium L-threonate** 1.5–2g/day (Lopresti 2025; emerging).
- Confirmed B12 / iron / vit D deficiency → **repletion** (null if replete).

<!-- BEGIN merged -->
### Per-supplement specifics

**vitamin-b-complex:**
- VITACOG dose: B9 800 mcg + B12 500 mcg + B6 20 mg over 24 months; below this is "underdosed for claim".
- Ford & Almeida 2012 (Cochrane n=22,000+): no cognitive benefit in cognitively healthy adults — supplement is for MCI/at-risk, not nootropic.

**magnesium:**
- L-threonate is the only Mg form with cognitive-specific evidence — other forms (glycinate, citrate, oxide) are not appropriate for focus or cognitive endpoints.
- Score L-threonate against compound dose (~1.5-2g) rather than elemental Mg, which is inherently low (~55-144mg).
<!-- END merged -->

## Cross-references

Often co-occurs with: `sleep`, `stress_anxiety`, `mood`, `energy`, `hormonal_menstrual`.

- Daytime sleepiness / snoring → screen OSA first; CPAP improves vigilance.
- Persistent low mood → `mood` first; cognitive symptoms usually resolve.
- Stress + racing thoughts → `stress_anxiety` (adaptogens overlap).
- Hot flashes / perimenopausal → `hormonal_menstrual`.
- Fatigue dominant → `energy` — rule out iron / TSH / B12 first.

## Demographic considerations

- **Pregnancy / lactation:** avoid bacopa, ginkgo, huperzine A, lion's mane — no safety data. Prioritise iron, folate, B12, vitamin D under obstetric guidance.
- **Elderly (65+):** review anticholinergic burden (AGS Beers 2023) — antihistamines, TCAs, bladder antimuscarinics often drive cognitive symptoms. Caution with renally cleared magnesium when eGFR <60. India LASI-DAD: MCI 17.6%, dementia 7.2% in 60+.
- **Women 15–49 (India):** anaemia 57% (NFHS-5) — low threshold for CBC + ferritin; iron repletion high-yield.
- **Vegetarians (India):** B12 deficiency 60–65%; ICMR RDA 2.2 µg/day. Test serum B12 + MMA; oral 1000–2000 µg/day, IM if neurological signs.
- **Shift workers / IT-BPO:** treat the sleep restriction, not just the symptom.
- **Post-COVID:** no supplement has consistent RCT support (RECOVER-NEURO 2025 null); rehab pathway.

<!-- BEGIN merged -->
### Per-supplement specifics

**creatine:**
- Vegetarians: greater cognitive response than omnivores due to lower baseline stores (Benton & Donohoe 2011).
- Females and stressed users (sleep-deprived, high cognitive load): largest benefit in the Xu 2024 meta-analysis.

**vitamin-b-complex:**
- Elderly with homocysteine >13 µmol/L: 53% slower atrophy in VITACOG subgroup analysis.
- B6 form matters at 20 mg: P5P avoids the pyridoxine neuropathy paradox (Vrolijk 2017); EFSA UL is 12 mg/day for pyridoxine.

**ashwagandha:**
- Healthy non-stressed young adults: benefits minimal to absent — evidence concentrates in stressed or sleep-deprived populations.
- Mild cognitive impairment (older adults): only population where cognitive gains have been measured (Choudhary 2017, n=50).
<!-- END merged -->

## When NOT to supplement

- **Acute neurological emergency / delirium** — treat the cause; no RCT support for supplements.
- **Untreated OSA / chronic sleep deprivation** — CPAP and sleep hygiene; stimulants mask the deficit.
- **Untreated depression with cognitive features** — antidepressant pathway first.
- **Suspected adult ADHD** — refer; unregulated stacks risk abuse, adulteration.
- **Biochemically replete adult** — null for B-vitamins (Ford & Almeida 2012), omega-3 (Sydenham 2012, MAPT 2017).
- **Ginkgo for dementia prevention** — refuted (GEM, DeKosky 2008, n=3,069).
- **Coconut oil / MCT for Alzheimer's** — no rigorous RCT support.
- **Lion's mane for general "focus"** — only small unreplicated MCI pilots (Mori 2009).
- **"Nootropic" stacks / microdosing** — placebo-driven (Szigeti 2021); FDA tianeptine warnings.
- **Chemo-brain during chemotherapy** — cognitive rehab + CBT + exercise have the evidence.
- **Post-anaesthesia (POCD)** — perioperative care, not supplementation.
- **High-dose folic acid without B12 status** — masks B12 deficiency.
- **Ginkgo / high-dose omega-3 + anticoagulants** — bleeding-risk; defer to prescriber.
