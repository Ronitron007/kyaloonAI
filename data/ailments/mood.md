---
ailment_id: mood
display_name: Mood
aliases:
  - low mood
  - sad
  - down
  - depression support
  - emotional balance
  - mood swings
version: 1.0.0
last_updated: 2026-05-15
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408cba2c6ae0800a78f5
  - trun_dda882ffe91a408cb6b6582f788481aa
  - trun_dda882ffe91a408c8964ad4ef85bc0ee
web_searches_run: 3
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Ashwagandha** (KSM-66, Sensoril, or Shoden) — withanolides reduce cortisol and modulate GABAergic and serotonergic pathways; meta-analysis of 22 RCTs (n=1,391) confirms reductions in depression alongside stress and anxiety. Evidence: moderate. Source: Deshpande 2024.

- **Omega-3 Fatty Acids** (EPA-predominant ≥60% EPA) — EPA's anti-inflammatory action on neuroinflammation supports depressive symptoms at 0.5–2g/day EPA. DHA-dominant formulations are ineffective for mood. Evidence: moderate. Source: Sublette 2011; Liao 2019.

- **Magnesium** — may support low mood via NMDA receptor modulation and HPA axis regulation. Single open-label trial at 450-500mg showed PHQ-9 reduction; no benefit observed at 120mg. Evidence: weak. Source: Tarleton 2017.
<!-- END merged -->

## Discovery questions

1. **Bipolar / hypomania screen** → slot: `bipolar_risk`
   "Ever had a period of unusually high energy, decreased need for sleep, racing thoughts, or impulsive behaviour lasting at least a few days?"
   _Why we ask: a positive screen contraindicates serotonergic supplements and routes to clinician referral._

2. **Cyclical / perinatal pattern** → slot: `mood_timing_pattern`
   "If you menstruate, do symptoms worsen the week before your period and lift after it starts? If you recently gave birth, did symptoms begin afterwards?"
   _Why we ask: PMDD vs postpartum vs non-cyclical low mood pick different supplement and referral paths._

3. **Deficiency / thyroid screen** → slot: `deficiency_risk_signals`
   "Heavy fatigue, feeling cold, hair loss, paleness, tingling — or strict vegetarian / vegan diet?"
   _Why we ask: India-specific B12 (51% general, 65–70% vegetarians), vitamin D (50–80% <20 ng/mL), and iron deficiency mimic low mood — labs first._

4. **Severity / duration** → slot: `symptom_duration_weeks`
   "How long have you felt this way, and is it affecting work, sleep, eating, or relationships?"
   _Why we ask: ≥2 weeks with functional impairment crosses the DSM-5 MDD threshold — clinician referral, not supplementation._

## Misfit signals

User signals that suggest they may NOT actually be in this ailment:

- "I can't sleep and feel awful" → may actually be `sleep` (insomnia / OSA) — clarify whether mood is driven by sleep loss.
- "I feel panicky, on edge, my heart races" → may actually be `stress_anxiety` (GAD / panic).
- "I have no energy, I feel weak all day" → may actually be `energy` (iron / B12 / thyroid) — lab-first.
- "Irritable and angry right before my period" → may actually be `hormonal_menstrual` (PMDD pattern).
- "Weeks of high energy where I don't need to sleep, then I crash" → likely bipolar — escalate.
- "After I had my baby, I see/hear things that aren't there" → postpartum psychosis — emergency referral.

## Red flags

User signals that warrant doctor referral, not supplementation:

- **Suicidal ideation, intent, plan, or recent attempt** → surface crisis resources (India: iCall, Vandrevala, AASRA) and urge same-day clinician / ED contact.
- **Psychotic symptoms** (hallucinations, fixed false beliefs) → urgent psychiatric evaluation.
- **Mania / hypomania features** (DSM-5: ≥1 week elevated/irritable mood + ≥3 symptoms — decreased sleep need, grandiosity, risky behaviour) → bipolar workup.
- **Postpartum EPDS ≥13** or suicidal / psychotic feature in the perinatal year → urgent obstetric-psychiatric referral.
- **Severe functional decline** (can't perform basic self-care or work) → clinician.
- **Persistent ≥2 weeks with ≥5 DSM-5 symptoms and impairment** → meets MDD threshold; clinician assessment.
- **Catatonia, rapidly worsening symptoms, or mood shifts during substance intoxication / withdrawal** → emergency care.

## Comparison logic

- Mild-to-moderate low mood, no antidepressant, no bipolar features → EPA-predominant `omega-3` (≥60% EPA, ~1–2 g/day EPA; Sublette 2011 PMID 21939614, Liao 2019 PMID 31383846).
- Documented / high-probability B12 / folate deficiency (vegetarian, fatigue, paleness, neuropathy) → `vitamin-b-complex` with methylcobalamin + 5-MTHF (Eussen 2005 — ≥500 mcg B12); not a standalone depression treatment (Sarris 2016).
- Stress-linked low mood + tension, no bipolar features → `ashwagandha` (KSM-66 / Shoden 300–600 mg/day; Akhgarjand 2022, 22 RCTs n=1,391).
- PMS / luteal-phase mood swings → see `hormonal_menstrual`.
- Mood secondary to insomnia → see `sleep` first.
- Mood secondary to anxiety / panic → see `stress_anxiety` first.

<!-- BEGIN merged -->
### Per-supplement specifics

**omega-3:**
- EPA ≥60% of total omega-3 is required — DHA-predominant or low-EPA fish oils show no antidepressant benefit (Sublette 2011; Liao 2019).
- Standard 30%-concentration fish oil (180mg EPA + 120mg DHA per 1000mg softgel) typically falls short of the 0.5–1g/day EPA threshold at 1 capsule/day.
<!-- END merged -->

## Cross-references

Often co-occurs with: `sleep`, `stress_anxiety`, `energy`, `hormonal_menstrual`.

If sleep disturbance dominates, explore `sleep` first. If panic / worry dominates, route to `stress_anxiety`. If fatigue / weakness without low mood, explore `energy` (lab-first). If cyclical with menstrual cycle, explore `hormonal_menstrual`.

## Demographic considerations

- **Pregnancy / lactation**: most herbal mood supplements (St John's wort, SAMe, kava, 5-HTP, high-dose ashwagandha) lack safety data — avoid. EPA-predominant omega-3 (algal for vegetarians) plus screened/repleted B12, vitamin D, iron are safer. Indian PPD prevalence ~20%; EPDS screening is a clinician's job.
- **Elderly**: B12 malabsorption (atrophic gastritis, metformin depletion 10–30% of long-term users); start B12 ≥500 mcg/day methylcobalamin. Lower starting doses; watch drug–supplement interactions.
- **Menstruating individuals**: screen ferritin (<30 ng/mL) before attributing fatigue/low mood to a mood disorder; iron-deficiency anaemia affects ~40–50% of Indian women of reproductive age (NFHS).
- **Indian vegetarians / sun-deprived urban populations**: 51% general / 65–70% vegetarian B12 deficiency; 50–80% adults vitamin D <20 ng/mL despite sunlight. Lab-first repletion beats generic stacks. NMHS 2015–16: depressive disorder ~2.7% overall, ~5.17% in large metros.

<!-- BEGIN merged -->
### Per-supplement specifics

**ashwagandha:**
- Disease-treatment framing prohibited — supports mood, does not treat depression (FSSAI structure-function rules).
- Pregnancy and breastfeeding: avoid (France ANSES 2024).
<!-- END merged -->

## When NOT to supplement

- **Severe MDD, suicidal ideation, psychosis, or mania** — guideline-based care (APA, NICE) only.
- **Concurrent SSRI / SNRI** — serotonergic supplements (St John's wort, SAMe, 5-HTP, tryptophan) raise serotonin-syndrome risk; St John's wort induces CYP3A4 → oral-contraceptive, anticoagulant, antiretroviral failure.
- **Suspected bipolar disorder** — antidepressant-acting supplements (St John's wort, SAMe, high-dose EPA) can induce mania.
- **B12 / vitamin D / ferritin tested and replete** — no incremental mood benefit; B vitamins not effective as standalone depression treatment (Sarris 2016).
- **Acute postpartum psychosis or post-procedural delirium** — neuropsychiatric emergencies.
- **Kava** — FDA / EMA / TGA hepatotoxicity warnings.
- **Oral GABA** — poor blood-brain barrier penetration.
- **5-HTP as a "natural SSRI alternative"** — low-quality evidence, historical eosinophilia-myalgia concern, serotonin-syndrome risk.
