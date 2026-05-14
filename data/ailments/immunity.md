---
ailment_id: immunity
display_name: Immunity
aliases:
  - immune support
  - falling sick
  - infections
  - immunity boost
  - frequent colds
version: 1.0.0
last_updated: 2026-05-13
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408cb7cdafbc14fc044f
  - trun_dda882ffe91a408c8bcb26ad71bea6a4
  - trun_dda882ffe91a408c935115ea4a64f2f0
web_searches_run: 9
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Prebiotics + Probiotics (Synbiotic)** — Combined live microbes + selectively fermented substrate; ICU-infection meta-analysis shows synbiotic reduced infections while probiotic-only groups showed no effect. India-specific neonatal sepsis RCT (n=4,556) demonstrated significant sepsis/death reduction. Evidence: moderate. Source: Panigrahi 2017; Pourrajab 2022.

- **Probiotics** (*Lactobacillus*/*Bifidobacterium*) — Modulate secretory IgA and gut-immune axis; URTI prevention network meta-analysis shows modest seasonal effect for *B. animalis* and LGG at 10^9-10^11 CFU/day over 3-6 months. General-wellness immunity trials remain heterogeneous. Evidence: weak. Source: McFarland 2014.
<!-- END merged -->

## Discovery questions

1. **Frequency & severity** → slot: `infection_burden`
   "How many infections in the past 12 months, and did any need antibiotics or hospitalisation?"
   _Why: ≥4 antibiotic-requiring infections/yr, ≥2 pneumonias in 3 yrs, or any IV-antibiotics = ESID/JMF warning signs — refer, don't supplement._

2. **Acute vs maintenance** → slot: `onset_vs_maintenance`
   "Sick right now (within 24-48h), or trying to stop getting sick so often?"
   _Why: acute URTI within 24h has a zinc-acetate lozenge window (Hemilä 2017 — non-RealDose); maintenance maps to probiotics / lifestyle / deficiency correction._

3. **Driver** → slot: `immune_driver`
   "Anything driving this — stress / poor sleep / heavy training / vegetarian diet / diabetes / immunosuppression?"
   _Why: stress-sleep → ashwagandha; endurance → yeast beta-glucan (Talbott 2012); vegetarian + fatigue → B12 / iron / D screen; diabetes / immunosuppression → refer._

4. **Red-flag screen** → slot: `red_flag_flag`
   "Unexplained weight loss, drenching night sweats, fever >2 weeks, chronic cough, known HIV / TB / on steroids or biologics?"
   _Why: India TB endemicity (ICMR NTEP) — B-symptoms need CXR + sputum CBNAAT + HIV test, not a supplement._

## Misfit signals

- "Always tired, sleep all day, never rested" → likely `energy` (anaemia, B12, hypothyroid) — CBC + ferritin + TSH.
- "Sneezing, itchy eyes, runny nose seasonally / near dust" → allergic rhinitis (>30% India prevalence) — intranasal steroids, not immune supplement.
- "Chronic cough, low fever, weight loss, night sweats" → suspected TB / malignancy — urgent CXR + sputum CBNAAT.
- "Frequent UTIs post-coital / postmenopausal" → behavioural / urogenital atrophy, not systemic immunity.
- "Recurrent boils / skin abscesses" → *S. aureus* carriage or uncontrolled diabetes — culture + HbA1c.
- "Bloating, loose stools, food triggers" → may be `gut_digestion`.
- "Rundown only when stressed / before exams" → may be `stress_anxiety`.

## Red flags

- **ESID/JMF warning signs** (≥4 antibiotic-needing infections/yr, recurrent pneumonia, IV-antibiotic dependence, deep abscesses, opportunistic organisms) → immunology referral.
- **Constitutional B-symptoms** (fever >2 wk, night sweats, ≥5% weight loss, chronic cough >2 wk, haemoptysis) → TB / malignancy / HIV workup (WHO, ICMR NTEP).
- **Known HIV / transplant / chemo / high-dose steroids / biologics / neutropenia** → physician-only; avoid live probiotics (rare bacteraemia / fungemia).
- **Severe acute infection / sepsis signs** (high fever, dyspnoea, confusion, hypotension) → ER. IV vitamin C *not* indicated (LOVIT 2022; Surviving Sepsis 2021).
- **Quantitative IgG <4 g/L, ANC <500/µL, CD4 <200/µL** (if labs known) → urgent immunology referral.
- **Pregnancy / lactation with frequent infection** → OB-led; avoid echinacea, ashwagandha, high-dose herbals.

## Comparison logic

- Acute URTI within 24h → strongest evidence is **zinc-acetate lozenges 75-100 mg elemental/day** (Hemilä 2017, ~33% shorter cold) — non-RealDose; OTC + rest + fluids.
- Maintenance / winter URTI cluster → **probiotics** strain-specific, 10⁹–10¹¹ CFU/day (*B. animalis*, LGG, multi-strain; Zhao 2022 Cochrane: ~24% incidence reduction).
- Heavy training / endurance / shift-worker URTI cluster → purified **yeast beta-glucan** 250-500 mg/day (Audet 2021 meta, 13 RCTs, OR=0.345). Yeast-*protein* products only qualify if they quantify a clinical beta-glucan dose.
- Gut barrier / antibiotic recovery → **prebiotics+probiotics** synbiotic (≥3-5 g FOS/inulin + ≥10⁹ CFU).
- Stress / poor sleep driving "low immunity" perception → **ashwagandha** for the stress / sleep pathway; direct URTI evidence is preclinical only — flag the limitation.
- Chronic inflammation overlay → **omega-3** EPA+DHA 1-2 g/day for inflammatory tone (Kavyani 2022 umbrella, CRP −0.40), not URTI prophylaxis.
- Vegetarian + fatigue + frequent illness → screen B12 / iron / vitamin D first; **vitamin-b-complex** corrects documented deficiency, not generic immunity.

<!-- BEGIN merged -->
### Per-supplement specifics

**prebiotics+probiotics:**
- Synbiotic > probiotic-alone specifically for ICU-acquired infection prevention — prebiotic co-administration appears to drive the colonization benefit (Pourrajab 2022).
- For general adult URTI prevention, evidence remains heterogeneous and synbiotic-specific data is limited; probiotic-only data dominates.
<!-- END merged -->

## Cross-references

Often co-occurs with: `gut_digestion`, `stress_anxiety`, `sleep`, `energy`, `recovery_muscle`.

- Gut symptoms + frequent illness → `gut_digestion` (probiotics overlap, strain-specific).
- Stress / poor sleep + perceived rundown → `stress_anxiety` and `sleep` (HPA-driven; treat cause).
- Fatigue dominant → `energy` (rule out anaemia, B12, hypothyroidism, vitamin D).
- Endurance / "open window" URTI cluster → `recovery_muscle` (beta-glucan, protein adequacy).
- Recurrent UTIs / skin / periodontitis → `cardiometabolic` (screen HbA1c).

## Demographic considerations

- **Pregnancy / lactation:** Avoid echinacea (NCCIH; insufficient safety data, esp. T1) and ashwagandha (ANSES 2024). Routine prenatal vitamin D ≤4000 IU UL, zinc ≤40 mg UL, vitamin C ≤2000 mg UL acceptable; OB-led.
- **Elderly (65+):** Higher Vitamin D / B12 deficiency; metformin / PPI users → screen B12. Avoid chronic zinc >40 mg/day (copper deficiency, neutropenia). Probiotics modest URTI benefit; avoid in severely immunocompromised.
- **Vegetarian / Indian-diet:** B12 deficiency 16-77% in cohorts; anaemia ~57% women of reproductive age (NFHS) — these masquerade as "low immunity"; screen first.
- **India epidemiology:** Vitamin D deficiency 70-90% adult cohorts (ICMR Delhi NCR urban median 7.7 ng/mL). TB endemic — B-symptoms ⇒ CBNAAT before any immune supplement. AYUSH COVID-era ashwagandha/tulsi advisories lack ICMR endorsement as URTI prophylaxis.
- **Polluted metros (PM2.5 spike season):** rhinitis is more often allergic than infectious — intranasal steroids first.

<!-- BEGIN merged -->
### Per-supplement specifics

**prebiotics+probiotics:**
- India neonatal context: *L. plantarum* ATCC 202195 (10^9 CFU/day) + 150 mg FOS for 7 days, rural community-based RCT — significant sepsis/death reduction over 60 days (Panigrahi 2017, *Nature*).
- Immunocompromised, ICU central-line, or critically-ill patients: physician-only — rare bacteremia/fungemia risk; spore-formers or postbiotics may be safer.
<!-- END merged -->

## When NOT to supplement

- **Replete adults** (25(OH)D ≥50 nmol/L, normal zinc / vitamin C): no immune benefit from routine supplementation (NIH ODS; Martineau 2017 subgroup).
- **Acute severe infection / sepsis / pneumonia:** ER + antibiotics. IV vitamin C *not* for sepsis (LOVIT 2022 harm signal; Surviving Sepsis 2021).
- **Routine perioperative prophylaxis** (vitamin C / D / zinc / echinacea / elderberry): no benefit in well-nourished surgical adults (ERAS).
- **Echinacea for prevention or treatment of colds:** Cochrane (Karsch-Völk 2014) — no significant prevention effect, weak / heterogeneous treatment effect.
- **Megadose vitamin C (>2 g/day chronic) for cold prevention:** general-population incidence unchanged (Hemilä Cochrane); duration shortened only ~8%. GI distress + oxalate-stone risk above UL 2000 mg.
- **Intranasal zinc:** FDA warning — permanent anosmia case reports. Lozenges only.
- **Chronic zinc >40 mg/day:** copper deficiency → sideroblastic anaemia, neutropenia, neuropathy.
- **"Boosts immunity" claims on ashwagandha, generic yeast protein, generic multivitamins:** RealDose v2 rubrics flag these — ashwagandha has only preclinical immune data; yeast-protein studies do not transfer to URTI evidence (that data is for purified beta-glucan extracts like Wellmune / Yestimun).
- **Severely immunocompromised** (advanced HIV, transplant, chemo, neutropenia, ICU): avoid live probiotics (rare bacteraemia / fungemia).
- **Suspected TB / HIV / malignancy:** treat the disease — supplements delay diagnosis.
