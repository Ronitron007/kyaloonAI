---
ailment_id: energy
display_name: Energy & Fatigue
aliases:
  - tired
  - low energy
  - fatigue
  - exhausted
  - sluggish
  - no energy
  - afternoon crash
version: 1.0.0
last_updated: 2026-05-13
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408c851cbc9df253530c
  - trun_dda882ffe91a408cb7fff1a60d1c384b
  - trun_dda882ffe91a408c81238fe2e52e8ca1
web_searches_run: 17
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Creatine** (monohydrate) — regenerates ATP from ADP via the phosphocreatine shuttle, sustaining peak power and fatigue resistance in short, high-intensity efforts. Most useful for training energy, not general daytime fatigue. Evidence: strong. Source: Glaister & Rhodes 2022; Wang 2024.

- **Shilajit** (standardized extract, ideally PrimaVie) — dibenzo-alpha-pyrones stabilize mitochondrial CoQ10 and boost electron transport efficiency; clinically reduced fatigue-induced muscle force decline in active adults at 500 mg/day. Evidence: moderate. Source: Keller 2019; Bhattacharyya 2009.

- **Vitamin B-Complex** — B1/B2/B3/B5 are obligate coenzymes in pyruvate dehydrogenase, electron transport, and NAD+ redox; deficiency in any creates a metabolic bottleneck. May support endurance and reduce fatigue. Evidence: moderate. Source: Huang 2023.
<!-- END merged -->

## Discovery questions

1. **Sleep vs energy** → slot: `daytime_sleepiness_flag`
   "Do you doze off during the day, or just feel low-energy while awake?"
   _Why: Epworth ≥10 routes to OSA workup; "low while awake" = fatigue track._

2. **Trigger pattern** → slot: `pem_flag`
   "After ordinary activity, do you crash for 24–48+ hours?"
   _Why: PEM = ME/CFS (IOM 2015; NICE NG206); contraindicates graded exercise and "energy boost" supplementing._

3. **Risk-factor stack** → slot: `iron_b12_risk_flag`
   "Heavy periods, vegetarian diet, long-term metformin/PPIs, GI surgery, or new tingling in hands/feet?"
   _Why: anchors iron- vs B12-deficiency pretest probability. India: 57% anemic women, 25% men (NFHS-5); 51–70% B12-deficient in vegetarians (Sivakumar 2019)._

4. **Mood + duration** → slot: `phq2_score` + `duration_weeks`
   "Last 2 weeks, little interest or down? How many weeks has tiredness lasted?"
   _Why: PHQ-2 ≥3 → PHQ-9 (Sarris 2016: B-vits not antidepressants). ≥6 mo + PEM = ME/CFS; <2 wks usually self-limiting._

## Misfit signals

- "Nod off while driving / snore and gasp" → OSA — STOP-BANG.
- "Nothing gives pleasure / feel hopeless" → anhedonia → `mood`.
- "Wiped 24–48h after small exertion" → ME/CFS PEM — escalate.
- "Cold, dry skin, weight gain, constipated" → hypothyroidism — TSH.
- "Crave/chew ice (pagophagia)" → iron deficiency — ferritin.
- "Racing thoughts" → `stress_anxiety`. "Can't fall asleep / 3 AM waking" → `sleep`.
- "Tingling, balance off" → B12 neuropathy — serum B12 ± MMA.
- "Thirsty, peeing a lot" → uncontrolled diabetes — HbA1c.

## Red flags

- **Weight loss, drenching night sweats, persistent fever, lymphadenopathy** → urgent malignancy/infection workup.
- **Focal neuro deficits, exertional chest pain, syncope, severe dyspnea** → immediate evaluation.
- **>6 months + PEM + unrefreshing sleep + cognitive impairment** → ME/CFS (IOM 2015; NICE NG206); no graded exercise.
- **Suicidal ideation** → emergency mental-health.
- **Hb <12 g/dL women / <13 men, or ferritin <30 ng/mL with symptoms** → iron workup (WHO 2024; ASH 2024).
- **TSH >10 mIU/L** → overt hypothyroidism (AACE/ATA 2020).
- **B12 <200 pg/mL, or 200–300 with paresthesias** → replacement; MMA check.
- **Postpartum heavy bleeding + crashing fatigue** → postpartum anemia / pituitary.
- **Long-term metformin + neuropathy** → B12 depletion (10–30%).

## Comparison logic

Baseline mapping (Phase 3 enriches per-supplement):

- Healthy adult, stress-driven low energy → **ashwagandha** (4–8 wk adaptogen; not instant).
- Vegetarian, brain-fog tiredness → **vitamin-b-complex** with methylcobalamin ≥500 mcg (Eussen 2005).
- Age 60+, low-protein, sedentary → **whey-protein** 1.6–2.2 g/kg/day + resistance (Clin Nutr 2024).
- Training fatigue, sleep-deprived shift work → **creatine** monohydrate 3–5 g/day (Glaister 2022; Nutrients 2024).
- Ayurvedic-context exercise fatigue → **shilajit** 500 mg/day standardized extract (Keller 2019).
- Confirmed iron- or B12-deficiency → **not OTC** — clinician-supervised IFA/B12.

<!-- BEGIN merged -->
### Per-supplement specifics

**vitamin-b-complex:**
- Anti-fatigue dosing (B1: 30-50 mg, B2: 30-50 mg, B6: 10-25 mg, 28 days) raised endurance 1.26x in a single small RCT (n=32).
- "Energy boost" is not stimulant action — benefit only meaningful where one or more B vitamins are deficient.
<!-- END merged -->

## Cross-references

Often co-occurs with: `sleep`, `stress_anxiety`, `mood`, `hormonal_menstrual`, `gut_digestion`, `recovery_muscle`.

- Daytime sleepiness / snoring → `sleep` (rule out OSA first).
- Stress / overwhelm → `stress_anxiety` (ashwagandha overlap).
- Anhedonia → `mood`. Heavy periods → `hormonal_menstrual` (iron).
- Malabsorption → `gut_digestion`. Post-exercise wipe-out → `recovery_muscle`.

## Demographic considerations

- **Pregnancy / lactation:** NFHS-5 52.2% pregnant anemic. Prophylactic IFA 60 mg iron + 500 mcg folate from 14–16 wks (NHM). Avoid ashwagandha (NCCIH; AYUSH 2024).
- **Elderly (65+):** Broader differential — sarcopenia, B12, vitamin D, hypothyroidism. Whey-protein + resistance is strongest sarcopenia lever. Avoid pyridoxine >12 mg/day (EFSA 2023).
- **Menstruating women:** Iron-deficiency without anemia (NAID) most common reversible cause; iron trial if ferritin <30 ng/mL with symptoms (Vaucher 2012; ASH 2024).
- **Vegetarians:** 65–70% B12-deficient (Indian meta); methylcobalamin ≥500 mcg/day.
- **Shift workers (IT/BPO):** Sleep-debt fatigue; caffeine ≤400 mg/day + timed melatonin are adjuncts (Khanjani 2024).
- **India epidemiology:** Anemia 57% women / 25% men; vitamin D 70–100% urban; B12 51% national. Test before empirical OTC.

<!-- BEGIN merged -->
### Per-supplement specifics

**creatine:**
- Vegetarians: lower baseline muscle stores (~100 vs ~120 mmol/kg) translate to larger ergogenic response.
- Non-responders (~20-30%): higher baseline creatine and lower Type II fibre share blunt the effect.

**vitamin-b-complex:**
- India vegetarians: 65-70% B12 deficient — energy-fatigue overlap with anemia/neuropathy makes B12 dose adequacy load-bearing.
- Metformin users (~10-30% develop B12 deficiency after ≥5 years): peripheral neuropathy mimics diabetic neuropathy.
<!-- END merged -->

## When NOT to supplement

- **Acute viral fatigue (<2–4 wks)** — no RCT support in non-deficient adults; rest + graded return.
- **Short-term sleep deprivation / shift work** — fix sleep; multivitamins/B12 null in non-deficient (Markun 2021).
- **Post-procedure recovery** — physiological; only correct documented deficiencies.
- **Already replete (normal ferritin, B12, vitamin D, TSH)** — B12 SR (PMC8000524) null without deficiency; multivitamins inconclusive (USPSTF 2022).
- **Suspected OSA** — sedating supplements worsen airway; CPAP indicated.
- **ME/CFS (PEM-defined)** — no supplement disease-modifying (NICE NG206); pacing only.
- **Depression with anergia** — psychiatric pathway, not B-vitamins (Sarris 2016).
- **"Adrenal fatigue"** — not recognized (Endocrine Society; Cadegiani 2016 null); products may contain hidden steroids.
- **B12 injection in B12-replete adults** — no benefit (PMC8000524); rare anaphylaxis.
- **Multivitamin "for energy"** in healthy adults — null evidence.
- **Ashwagandha for "instant energy"** — effect takes 4–8 weeks (Akhgarjand 2022); avoid in pregnancy, hyperthyroidism, on levothyroxine (thyrotoxicosis case reports — van der Hooft 2005).
- **High-dose pyridoxine B6 (>50 mg)** — neuropathy risk (Vrolijk 2017; EFSA 2023 UL 12 mg). Neurobion Forte (100 mg) not for self-use.
