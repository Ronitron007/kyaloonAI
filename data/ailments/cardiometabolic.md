---
ailment_id: cardiometabolic
display_name: Cardiometabolic Health
aliases:
  - blood pressure
  - hypertension
  - cholesterol
  - blood sugar
  - pre-diabetic
  - glycemic control
version: 1.0.0
last_updated: 2026-05-15
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408c9c083b792c6122e5
  - trun_dda882ffe91a408ca7fffce7aedcd2c3
  - trun_dda882ffe91a408ca6f87ffa55d2af9b
web_searches_run: 0
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Magnesium** — competes with calcium for vasodilation and acts as an eNOS cofactor for nitric oxide synthesis. Multiple large meta-analyses show ~2-3 mmHg SBP reduction at 300-500mg/day, with greater effect in at-risk groups. Evidence: strong. Source: Zhang 2016; Argeros 2025.

- **Omega-3 Fatty Acids** (high-dose pure EPA for therapeutic use; EPA+DHA for wellness) — Reduces hepatic VLDL-TG synthesis, stabilizes plaque, and improves endothelial function. 4g/day pure EPA cut MACE 25% in REDUCE-IT (n=8,179). Evidence: strong. Source: Bhatt 2019 (REDUCE-IT); Skulas-Ray 2019.

- **Prebiotics + Probiotics (Synbiotic)** — In T2DM, synbiotic group showed superior efficacy versus probiotic-only for fasting blood glucose (Li 2024, n=120). Meta-analysis of 56 RCTs (n=3,317) shows synbiotic supplementation significantly reduces systolic BP, diastolic BP, and triglycerides. Evidence: strong. Source: Li 2024; FSHW 2024 CVD meta.

- **Vitamin B-Complex** (B9 0.5-5 mg + B12 0.02-0.5 mg + B6 10-25 mg, ≥3 years) — lowers homocysteine and reduces stroke risk; stroke is the only cardiovascular endpoint with replicated benefit. Evidence: moderate. Source: Ji 2013; Li 2016.

- **Yeast Protein** (brewer's yeast form) — chromium-rich brewer's yeast potentiates insulin signalling and yields ACE-inhibitory peptides; replicated RCTs show meaningful FBS, HbA1c, and BP reductions in T2DM at 1800 mg/day. Evidence: moderate. Source: Balk 2007; Hosseinzadeh 2013.

- **Shilajit** (standardized extract) — fulvic-acid antioxidant activity improved MDA, SOD, and GSH markers in hypertensive patients, and earlier work at 2 g/day for 45 days improved lipid markers; no hard cardiovascular endpoints studied. Evidence: weak. Source: Patil 2023; Sharma 2003.
<!-- END merged -->

## Discovery questions

1. **Which dial is off** → slot: `cardiometabolic_axis`
   "Which of these has a clinician or recent lab flagged — blood pressure, cholesterol (LDL or triglycerides), fasting glucose / HbA1c, or a combination? Numbers if you have them."
   _Why we ask: each axis maps to a different first-line supplement category — plant sterols / soluble fibre / red yeast rice for high LDL, omega-3 EPA/DHA 2–4g/day for high TG, magnesium / hibiscus / aged garlic for BP, berberine / soluble fibre for impaired fasting glucose / HbA1c 5.7–6.4%._

2. **Diagnostic boundary** → slot: `overt_disease_flag`
   "Latest HbA1c, fasting glucose, LDL, BP and resting heart rate — and are you on a statin, antihypertensive or diabetes medication?"
   _Why we ask: HbA1c ≥6.5%, fasting glucose ≥126 mg/dL on two occasions, LDL ≥190 mg/dL, BP ≥180/120, or active prescription path = clinician-led management, not a supplement-only pathway (ADA 2026; ACC/AHA 2026)._

3. **Indian phenotype + waist** → slot: `waist_and_phenotype`
   "Waist at the navel and any family history of early heart attack or very high cholesterol relatives?"
   _Why we ask: South-Asian IDF cutoffs (≥90 cm men, ≥80 cm women) drive the metabolic-syndrome flag at lower BMI; positive family history at LDL ≥190 mg/dL signals familial hypercholesterolemia → lipid specialist, not supplements._

4. **Diet, statin tolerance, sleep-apnea screen** → slot: `diet_statin_osa_flags`
   "Vegetarian or vegan diet? Snoring / witnessed apneas / unrefreshing sleep? Any new muscle aches since starting a cholesterol pill?"
   _Why we ask: vegetarian Indian diets → elevated homocysteine via B12/B6/folate gap; OSA / resistant HTN → sleep study before supplement loop; new myalgia on a statin → SAMS workup before stacking red yeast rice (also a statin)._

## Misfit signals

- "Always thirsty, peeing a lot, losing weight without trying" → overt T2D / hyperglycemic crisis — urgent clinician, not supplements.
- "Chest pain or pressure when I walk up stairs" → suspected stable angina / CAD — emergency / cardiology, not a lipid supplement.
- "My muscles ache since starting my cholesterol pill" → statin-associated myopathy — prescribing clinician; do NOT add red yeast rice.
- "BP still high on three drugs" / loud snoring + daytime sleepiness → suspected resistant HTN / OSA — sleep medicine + endocrinology workup.
- "I crash and shake an hour after meals" → reactive hypoglycemia — clinical evaluation, distinct from pre-diabetes.
- "Always cold, gaining weight, constipated" → may be hypothyroidism — TSH/free-T4 first (also drives lipids).
- "Big belly + waist >90/80 cm + low HDL + high TG + creeping fasting sugar" → metabolic syndrome — overlaps `weight_metabolism`; treat as a cluster, not a single supplement gap.

## Red flags

- **BP ≥180/120** → hypertensive urgency / emergency; immediate care if chest pain, neuro deficit, or vision change (ACC/AHA 2026).
- **HbA1c ≥6.5%, fasting glucose ≥126 mg/dL on two occasions, or random ≥200 mg/dL with symptoms** → overt T2D; clinician-led management (ADA Standards of Care 2026).
- **LDL-C ≥190 mg/dL** → suspected familial hypercholesterolemia → lipid specialist + cascade family screening (ACC/AHA 2026; ESC/EAS 2019).
- **Triglycerides ≥500 mg/dL** (urgent at ≥1000) → acute pancreatitis risk; clinical management, not OTC fish oil.
- **Polyuria + polydipsia + unexplained weight loss** → possible DKA / HHS — urgent / emergency.
- **Exertional chest pain, syncope, palpitations with known arrhythmia, unilateral leg swelling** → cardiology / vascular eval; not a supplement window.
- **Post-MI / post-stroke / recent revascularisation** → structured cardiology follow-up; supplements are adjunctive at best (REDUCE-IT framework only in clinician-supervised statin context).
- **New muscle pain or weakness on a statin** → check CK, contact prescriber; never co-administer red yeast rice (same monacolin K → lovastatin mechanism).

## Comparison logic

- High LDL only → **plant sterols/stanols** 2 g/day (6–12% LDL drop) and/or **soluble fibre** (psyllium 10–15 g/day; beta-glucan from oats); **red yeast rice** only with clinician supervision because monacolin K = statin.
- High triglycerides → **omega-3 EPA/DHA** 2–4 g/day; high-risk statin-treated with TG 135–499 → icosapent-ethyl 4 g/day under clinician (REDUCE-IT, Bhatt 2019).
- Stage-1 hypertension, no end-organ damage → **magnesium** 300–400 mg elemental/day, **aged garlic extract**, **hibiscus** tea/extract; **CoQ10** and **L-citrulline** are second-line (moderate-but-heterogeneous evidence).
- Pre-diabetes (fasting glucose 100–125 or HbA1c 5.7–6.4) → **berberine** ~1 g/day in divided doses, **soluble fibre**, **bioavailable curcumin**; **magnesium** if dietary intake low; **fenugreek** / **gymnema** as Indian adjuncts.
- Vegetarian Indian diet with elevated homocysteine → **B12** 500–1000 µg + targeted **B6/folate** repletion (test first; outcome benefit is for homocysteine, NOT for hard CV events).
- Metabolic-syndrome cluster (waist + ≥2 of BP / TG / HDL / glucose) → combine: berberine + omega-3 + magnesium + soluble fibre, alongside the lifestyle pillars; cross-link to `weight_metabolism`.

<!-- BEGIN merged -->
### Per-supplement specifics

**omega-3:**
- Pure high-dose EPA (REDUCE-IT, JELIS) shows CV event reduction; mixed EPA+DHA at standard or high doses (VITAL, ASCEND, STRENGTH) does not — DHA may raise LDL-C ~5–15% and antagonize EPA's CV benefit (Bhatt 2019; Nicholls 2020).
- Triglyceride reduction is dose-dependent: ~15% at 2g/day, 25–35% at 4g/day; <500mg EPA+DHA has negligible TG effect (Skulas-Ray 2019).
- AF risk rises dose-dependently (HR ~1.49 at >1g/day) — relevant at therapeutic doses, not wellness doses (Gencer 2021).

**prebiotics+probiotics:**
- Synbiotic > probiotic-alone specifically for fasting glucose in T2DM — co-administered prebiotic substrate appears necessary for the metabolic effect.
- Cardiometabolic claims require gram-level prebiotic dosing; the typical Indian capsule "synbiotic" at 100–150 mg FOS is sub-therapeutic for this outcome.

**vitamin-b-complex:**
- Stroke benefit (RR=0.93, n=54,913) concentrated in trials ≥3 years and populations without cereal folate fortification.
- Clarke 2012 (n=37,485): homocysteine lowered 25% but no MI, CVD, or all-cause mortality benefit — do not claim general CVD prevention.

**yeast-protein:**
- Brewer's yeast tablets (1800 mg/day, 12 weeks) is the form with replicated glycemic and BP evidence — yeast protein isolate/hydrolysate is not a direct substitute for this use case.
- Balk 2007 meta-analysis: brewer's yeast had greatest net FBS reduction (-1.1 mmol/L) versus chromium picolinate (-0.8) and chromium chloride (-0.3).
<!-- END merged -->

## Cross-references

Often co-occurs with: `weight_metabolism`, `gut_digestion`, `sleep`, `stress_anxiety`, `energy`.

- High waist + low HDL + creeping fasting glucose → `weight_metabolism` (central adiposity is the upstream driver in the Indian "thin-fat" phenotype).
- Loud snoring / unrefreshing sleep + resistant HTN → `sleep` (OSA workup, not melatonin).
- Stress-driven BP spikes / shift-worker pattern → `stress_anxiety` (ashwagandha overlaps; modest BP effect).
- NAFLD / MASLD on imaging → cardiometabolic stays primary; berberine and red yeast rice need extra LFT caution.
- Fatigue dominant + low B12 in a vegetarian → `energy` (B12 repletion overlaps).

## Demographic considerations

- **Pregnancy / lactation:** Avoid **red yeast rice** (monacolin K is a statin — teratogenic) and **berberine** (animal teratogenicity; neonatal jaundice signal). Omega-3 with DHA emphasis is generally safe at prenatal doses (≤1 g/day combined EPA+DHA); follow obstetric guidance. Treat gestational hypertension and gestational diabetes as clinician-managed conditions.
- **Elderly with polypharmacy:** Drug-supplement interaction is the dominant risk. Avoid red yeast rice on top of a prescribed statin (additive myopathy). Use berberine cautiously — CYP3A4 / P-gp inhibition alters antihypertensives, anticoagulants, and oral hypoglycaemics; start at 500 mg once daily and check INR within 3–7 days for warfarin users. High-dose omega-3 raises bleeding risk with anticoagulants. Magnesium needs renal function check (avoid in CKD stage ≥4).
- **Postmenopausal women:** LDL rises after menopause; plant sterols, soluble fibre, and (under supervision) low-dose RYR are reasonable adjuncts. Reassess lipid panel 8–12 weeks after starting.
- **PCOS:** Insulin resistance and atherogenic dyslipidemia drive risk early; berberine 1000–1500 mg/day and omega-3 1–4 g/day overlap with `hormonal_menstrual` evidence.
- **India-specific:** ICMR-INDIAB (Anjana 2023) estimates ~136 million Indian adults with pre-diabetes and Asian-Indian phenotype risk at lower BMI / waist (IDF cutoffs ≥90 cm men, ≥80 cm women). Vegetarian-diet B12 deficiency → elevated homocysteine; test B12, MMA, homocysteine before empirical mega-dosing. FSSAI / AYUSH supplement quality is highly variable — emphasise standardised, third-party-tested products.

<!-- BEGIN merged -->
### Per-supplement specifics

**magnesium:**
- Hypertensive or hypomagnesemic: 5-8 mmHg SBP reduction; effect concentrates here.
- Normotensive and replete: not significant — Schutten 2022 trial neutral.

**omega-3:**
- India baseline: EPA+DHA intake extremely low (~40mg/day in school children vs WHO 250–500mg); benefit is plausibly larger in low-baseline populations — VITAL low-fish-intake subgroup saw 19% MACE and 40% MI reduction (Manson 2019).
- OTC supplements (FSSAI) cannot legally claim CVD treatment; therapeutic high-dose EPA is prescription-only (CDSCO icosapent ethyl).

**vitamin-b-complex:**
- India: mandatory atta/rice folic acid fortification raises baseline folate intake — favors 5-MTHF supplementation to avoid UMFA accumulation.
- CKD/diabetic nephropathy: cyanocobalamin worsened GFR (House 2010, n=2,056); methylcobalamin preferred.
<!-- END merged -->

## When NOT to supplement

- **Overt T2D, BP ≥180/120, LDL ≥190 mg/dL, TG ≥500 mg/dL, post-MI / post-stroke** — clinician-led pharmacotherapy is first-line; supplements are adjunctive at best.
- **Replacing a prescribed statin with red yeast rice** — same monacolin K → lovastatin mechanism, unregulated dose, same myopathy / hepatotoxicity risk; FDA has issued withdrawal warnings and ESC/EAS 2023 caution against unsupervised use.
- **CoQ10 for statin-associated muscle symptoms** — UPenn RCT (Taylor 2015) and subsequent meta-analyses null; not an evidence-based answer to SAMS.
- **Cinnamon / chromium / apple cider vinegar / green-tea extract for HbA1c in non-deficient adults** — Cochrane (Leach 2012) and NCCIH 2024 show minimal-to-no clinically significant effect on long-term glycemic control.
- **Garlic as a stand-alone cholesterol fix** — Cochrane (Stevinson 2000) and more recent meta-analyses show small / inconsistent LDL effects; antiplatelet activity matters if combined with anticoagulants.
- **Vitamin E or beta-carotene for primary CV prevention** — HOPE-TOO (Lonn 2005) found no benefit and a heart-failure signal for vitamin E; ATBC 1994 and CARET 1996 found increased lung-cancer risk for beta-carotene in smokers.
- **High-dose niacin added to a statin** — AIM-HIGH 2011 and HPS2-THRIVE 2014 negative for hard CV outcomes; adverse-event burden.
- **Folic acid alone for stroke / CVD without baseline deficiency** — HOPE-2 2006 limited reduction (stroke only) without translation to mortality or events.
- **High-dose vitamin C or D for primary CV prevention** — VITAL 2019, VIDA, D-Health null for major CV endpoints.
- **"Natural means safe" framing** — many cardiometabolic herbals carry real risk (RYR myopathy / hepatotoxicity, Cassia cinnamon coumarin, high-dose green-tea EGCG hepatotoxicity, beta-carotene harm in smokers); evidence and standardisation matter more than the "natural" label.
- **"High HDL is always protective"** — AIM-HIGH and HPS2-THRIVE refute the assumption that pharmacologically raising HDL improves outcomes; do not chase HDL with niacin.
