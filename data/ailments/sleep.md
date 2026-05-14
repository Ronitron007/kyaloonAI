---
ailment_id: sleep
display_name: Sleep Support
aliases:
  - insomnia
  - trouble sleeping
  - sleep quality
  - can't fall asleep
  - waking up at night
  - restless nights
  - poor sleep
version: 1.0.0
last_updated: 2026-05-13
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408c84f53f8d26479152
  - trun_dda882ffe91a408cbd699caf49146f29
  - trun_dda882ffe91a408cb1b1f3bd09954bec
web_searches_run: 12
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Ashwagandha** (KSM-66 or Shoden preferred) — GABA-A positive allosteric modulation plus cortisol reduction supports sleep onset and quality; actigraphy-confirmed sleep efficiency gains in insomniacs. Evidence: strong. Source: Cheah 2021; Langade 2019.

- **Melatonin** (IR 0.5-5mg, ~30-60 min before bedtime) — chronobiotic neurohormone signalling darkness via MT1/MT2 receptors; reduces sleep onset latency ~7 min and increases total sleep time ~8 min in meta-analysis. Best for sleep-onset difficulty and jet lag, not deep-sleep enhancement. Evidence: strong. Source: Ferracioli-Oda 2013; Cruz-Sanabria 2024.

- **Magnesium** (bisglycinate preferred) — acts as an NMDA blocker and GABA agonist, modulating the HPA axis to support sleep onset and depth. Effect is small and concentrates in users with low baseline intake. Evidence: moderate. Source: Maruyama 2025; Abbasi 2012.
<!-- END merged -->

## Discovery questions

1. **Onset vs maintenance** → slot: `onset_vs_maintenance`
   "Trouble falling asleep, or waking in the middle of the night / too early?"
   _Why: onset → IR melatonin / glycine / ashwagandha; maintenance in 55+ → PR melatonin 2mg (Lemoine 2007)._

2. **Duration & frequency** → slot: `duration_weeks` + `nights_per_week`
   "How many nights a week, for how long?"
   _Why: ≥3 nights/week for ≥3 months = DSM-5 chronic insomnia; CBT-I first-line, not supplements (AASM 2021). <2 weeks is situational._

3. **Driver** → slot: `sleep_driver`
   "What's keeping you up — racing thoughts, body restlessness, jet lag / shift work, hot flashes, or nothing specific?"
   _Why: stress → ashwagandha / L-theanine; circadian → timed melatonin; hot flashes → perimenopause; legs → RLS / iron._

4. **Schedule preference** → slot: `circadian_misalignment_flag`
   "On a free weekend, when would you naturally fall asleep and wake — and sleep well then?"
   _Why: sleeps fine 4am–noon, forced to 11pm–7am = DSWPD, not insomnia — 0.5mg timed melatonin (Sletten 2018)._

## Misfit signals

- "Partner says I snore / gasp / stop breathing" → likely OSA — STOP-BANG screen.
- "I doze off during the day / fall asleep driving" → OSA, narcolepsy, or hypersomnolence — Epworth >10, escalate.
- "Racing thoughts that won't switch off" → may be `stress_anxiety` (GAD-7).
- "Persistently low / lost interest / mornings worst" → may be `mood` (PHQ-9).
- "Crawly / uncomfortable legs at night" → RLS — ferritin <75 ng/mL (IRLSSG).
- "Hot flashes / night sweats wake me up" → `hormonal_menstrual` (perimenopause).
- "Fine on my own schedule, bad on weekdays" → circadian disorder (DSWPD / shift-work), not insomnia.

## Red flags

- **Witnessed apneas / STOP-BANG ≥3** → OSA; refer for sleep study.
- **Epworth ≥11** (driving near-misses, commercial drivers) → urgent sleep medicine.
- **≥3 nights/week for ≥3 months with daytime impairment** → DSM-5 chronic insomnia; CBT-I first-line (AASM 2021).
- **Dream enactment / violent nocturnal behaviors** → REM Sleep Behavior Disorder; urgent neurology / sleep.
- **Suicidality, severe depression, psychosis** → emergency psychiatric assessment.
- **Suspected narcolepsy (cataplexy)** → sleep specialist (MSLT).
- **RLS with ferritin <75 ng/mL** → iron repletion under clinician.
- **On SSRI/SNRI/MAOI** → avoid 5-HTP (serotonin syndrome); fluvoxamine raises melatonin AUC ~17× (Härtter 2001).

## Comparison logic

- Onset, no anxiety driver → **melatonin** IR 0.5–3mg, 30–60 min pre-bed (Cruz-Sanabria 2024).
- Onset with stress / racing thoughts → **ashwagandha** KSM-66 600mg or Shoden 120mg (Langade 2019; Deshpande 2020), or **L-theanine** 200mg (Hidese 2019).
- Maintenance, 55+ → **PR melatonin 2mg** (Lemoine 2007; Wade 2007).
- Circadian (jet lag / DSWPD / shift) → **timed low-dose melatonin** 0.3–0.5mg, 1–4h pre-bedtime (Sletten 2018; Cochrane 2002).
- Tense + low-Mg diet / cramps → **magnesium glycinate** 200–350mg elemental (Maruyama 2025; small effect).
- Onset, non-hormonal preferred → **glycine 3g** at bedtime (Yamadera 2007).

<!-- BEGIN merged -->
### Per-supplement specifics

**ashwagandha:**
- KSM-66 600mg/day for 10 weeks shortened sleep onset 30% and lifted PSQI vs placebo (Langade 2019); Shoden delivers comparable improvement at 120mg (Deshpande 2020).
- Insomnia subgroup shows larger effect than general adults — better fit for diagnosed sleeplessness than mild restlessness.

**melatonin:**
- IR (1-5mg) for sleep onset; PR/ER 2mg (Circadin pattern) for sleep maintenance / 3 AM waking in adults ≥55.
- Sublingual strip/spray (~2x bioavailability, Tmax ~20-25 min) when fast onset is the priority over standard tablet.
- Jet lag: 0.5-5mg at destination bedtime, 2-5 days; 5mg works best, >5mg adds no benefit (Cochrane).
- Low-dose physiological 0.3-0.5mg primarily for circadian phase-shifting (DSWPD); higher doses do not outperform 3-4mg for sleep onset.

**magnesium:**
- Glycinate/bisglycinate preferred over citrate or oxide for sleep — best GI tolerability at the 250-500mg range used in trials.
- Greater benefit when baseline dietary intake is low; smaller effect for replete users.
<!-- END merged -->

## Cross-references

Often co-occurs with: `stress_anxiety`, `mood`, `hormonal_menstrual`, `energy`.

- Racing thoughts / stress → `stress_anxiety` (ashwagandha overlaps).
- Persistent low mood / early waking → `mood` — don't supplement depression's insomnia alone.
- Hot flashes / perimenopausal age → `hormonal_menstrual`.
- Daytime fatigue dominant → `energy` (rule out OSA, iron-deficiency, hypothyroidism).

## Demographic considerations

- **Pregnancy / lactation:** Most sleep supplements (melatonin, valerian, ashwagandha, CBD, kava, 5-HTP) lack safety data; CBT-I preferred. RLS worsens in pregnancy — check iron with OB.
- **Elderly (65+):** Falls / next-day sedation dominates. PR melatonin 2mg preferred for maintenance (EU). Avoid high-dose IR melatonin and valerian; magnesium needs renal check.
- **Perimenopause:** Vasomotor symptoms often the real driver. LASI 2024: Indian women sleep-disorder prevalence 12.66%, menopause a major contributor.
- **Shift workers (IT / BPO / healthcare):** Shift-work disorder 43–60% in occupational cohorts. Timed low-dose melatonin is adjunctive.
- **India epidemiology:** Pooled insomnia ~25.7% (LASI 2024; 32.3% in patient populations). Treatment-seeking ~3%. Older adults and peri/postmenopausal women are high pre-test-probability.

<!-- BEGIN merged -->
### Per-supplement specifics

**ashwagandha:**
- Pregnancy and breastfeeding: avoid (France ANSES 2024).
- Hyperthyroid or on levothyroxine: avoid — additive HPT-axis effects with case-report thyrotoxicosis at high doses (van der Hooft 2022).

**melatonin:**
- Adults ≥55: 2mg prolonged-release improves sleep quality and morning alertness without rebound (Lemoine 2007; Wade 2007).
- Pediatric (ASD / neurodevelopmental insomnia): PedPRM 2-5mg increases TST ~57 min and reduces SOL ~40 min (Gringras 2017); requires medical guidance.
- Pregnancy: avoid unless directed by physician — crosses placenta, no adequate safety data.
- Autoimmune conditions / on immunosuppressants: avoid — melatonin activates immune signalling.
- On SSRIs (especially fluvoxamine) or warfarin: high-severity interaction; discuss with doctor before use.
<!-- END merged -->

## When NOT to supplement

- **Suspected OSA** — sedating supplements worsen airway collapse; CPAP is the indication.
- **DSM-5 chronic insomnia (≥3 months)** — CBT-I first-line (AASM 2021, ACP, NICE). AASM 2017 recommends *against* melatonin for chronic insomnia.
- **Acute insomnia <2 weeks** — usually self-limiting; hygiene + stimulus control.
- **Depression with suicidality** — psychiatric assessment first.
- **RLS with low ferritin** — iron repletion is the targeted treatment.
- **On SSRI/SNRI/MAOI** — avoid 5-HTP; low-dose melatonin only with prescriber awareness.
- **On warfarin / anticoagulants** — melatonin has case-report bleeding interaction; defer to prescriber.
- **Magnesium-replete diet + normal renal function** — Maruyama 2025 effect is modest, limited to low-baseline adults.
- **"Natural sleeping pill" from valerian / oral GABA / CBD / kava** — valerian 2024 umbrella review null; oral GABA doesn't cross BBB; AASM doesn't endorse CBD; kava has documented hepatotoxicity (FDA / EMA / WHO).
- **High-dose melatonin (10mg+)** — dose-response plateaus near 4mg (Cruz-Sanabria 2024); recommend 0.5–3mg.
