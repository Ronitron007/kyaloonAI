---
ailment_id: recovery_muscle
display_name: Recovery & Muscle
aliases:
  - muscle recovery
  - post-workout
  - muscle soreness
  - performance
  - strength
version: 1.0.0
last_updated: 2026-05-15
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408c8ca8a90f1a7dfc9d
  - trun_dda882ffe91a408cad10c4a14686e086
  - trun_dda882ffe91a408cb61d51095d73fc76
web_searches_run: 2
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Creatine** (monohydrate) — raises intramuscular phosphocreatine, buffering ATP for high-intensity work and triggering cell volumization that supports lean mass accretion alongside resistance training. Evidence: strong. Source: Forbes 2022; Lanhers 2017.

- **Whey Protein** (WPI preferred for India) — fast-digesting complete protein with highest leucine density (~11%); 20-40g pre/post-exercise triggers MPS via mTOR, supports muscle mass and 1RM strength gains with resistance training. Evidence: strong. Source: Morton 2018; Ji 2025.

- **Ashwagandha** (KSM-66 or Sensoril) — adaptogenic and androgenic effects support strength gains, VO2max, and recovery when paired with resistance training. Bayesian meta of 12 RCTs favors over placebo. Evidence: moderate. Source: Bonilla 2021; Wankhede 2015.

- **Collagen** (hydrolyzed peptides, 15g/day with resistance training) — supports fat-free mass and strength gains via amino acid substrate plus connective-tissue signaling; benefit is exercise-dependent and requires training stimulus alongside the dose. Evidence: moderate. Source: Zdzieblik 2015.

- **Creatine + Whey Protein** (3g monohydrate + 25-30g WPI per serving) — direct combination RCTs show whey+creatine outperforms whey-only for lean mass and bench-press strength; whey's insulin response also enhances SLC6A8 creatine uptake by ~60%. Evidence: moderate. Source: Burke 2001; Cribb 2007.

- **Shilajit** (PrimaVie standardized extract) — 500 mg/day for 8 weeks blunted fatigue-induced MVIC decline in top responders and upregulated extracellular matrix genes (COL1A1, COL3A1, elastin), supporting connective-tissue recovery alongside exercise. Evidence: moderate. Source: Keller 2019; Das 2016.

- **Yeast Protein** (isolate, e.g. AnPro) — complete protein (PDCAAS 1.0, DIAAS ~82%) with leucine sufficient to trigger MPS; one industry-funded RCT showed lean-mass gains comparable to whey at 40-80 g/day with resistance training. Evidence: weak. Source: Briskey 2024; Zheng 2025.
<!-- END merged -->

## Discovery questions

1. **Onset & trigger** → slot: `onset_pattern`
   "When did it start — during a workout, 24–72h after, or creeping up over weeks?"
   _Why: 24–72h post-load = DOMS (low-yield); during exertion = strain/cramp; gradual weeks = sarcopenia or myopathy (escalate)._

2. **Distribution & character** → slot: `symptom_distribution`
   "Muscles you trained or widespread? Ache, sharp pain, cramp? Any joint pain, numbness?"
   _Why: localised → DOMS/strain; widespread + bad sleep → fibromyalgia; joints > muscles → `joint_mobility`; proximal weakness → myopathy/sarcopenia._

3. **Severity & red flags** → slot: `red_flag_check`
   "How severe (0–10)? Any dark/tea-coloured urine, severe weakness, inability to move a limb?"
   _Why: dark urine + severe weakness = rhabdomyolysis — ER, not supplements._

4. **Medication & medical history** → slot: `meds_history`
   "On statins, thyroid meds, anticoagulants? Recent fever/vomiting? Kidney/liver issues?"
   _Why: statin myalgia, hypothyroid myopathy, post-illness rhabdo risk, CKD/anticoagulant contraindications gate the recommendation._

## Misfit signals

- "Tired all the time / always exhausted" → may be `energy`, anaemia, hypothyroidism, or `mood` — screen PHQ-9 / iron / TSH.
- "Ache everywhere and never feel rested" → fibromyalgia / widespread pain — FSQ, not supplements.
- "Joints hurt more than muscles / morning stiffness >30–60 min" → `joint_mobility` (inflammatory arthritis) — rheumatology.
- "Sleep isn't refreshing / partner says I snore" → `sleep` (OSA / insomnia) — STOP-BANG / ISI.
- "Losing muscle, weak going up stairs / rising from a chair" → sarcopenia or myopathy — SARC-F ≥4, geriatric assessment.
- "Calves cramp at night" → idiopathic cramps — magnesium **not** indicated for general adults (Garrison 2020 Cochrane).

## Red flags

- **Dark / tea-coloured urine after exertion, severe diffuse pain, or anuria** → suspected exertional rhabdomyolysis — ER (CK, creatinine, electrolytes).
- **Tense, swollen limb with pain out of proportion** → compartment syndrome — ER for surgical evaluation.
- **Rapidly progressive weakness, dysphagia, dysarthria, or dyspnoea** → neuromuscular emergency — same-day neurology / ER.
- **New severe muscle pain or weakness on a statin** (CK >3–10× ULN or functional impairment) → contact prescriber; statin may need to be stopped.
- **Progressive proximal weakness over weeks** → inflammatory myopathy / endocrine cause (hypothyroid, Cushing's) — work-up first.
- **Athlete with sustained weight loss, amenorrhoea, recurrent stress fractures, or performance decline** → RED-S — multidisciplinary referral.
- **Older adult with rapid functional decline, frequent falls, SARC-F ≥4** → urgent geriatric / rehab assessment.
- **CK 5–10× ULN (1,000–5,000 U/L) with symptoms** → same-day outpatient evaluation.

## Comparison logic

- Chronic strength / hypertrophy → **creatine** 3–5 g/day monohydrate + **whey-protein** 20–40 g/session to hit 1.2–1.6 g/kg/day (Kreider 2017; Jager 2017 ISSN; Macnaughton 2016).
- Trainee + stress / sleep co-issue → **ashwagandha** KSM-66 600 mg or Sensoril 500 mg/day, 8–12 weeks (Wankhede 2015; Ziegenfuss 2018; Bonilla 2021 meta).
- Vegetarian / vegan, leucine-poor diet → **whey-protein** or **yeast-protein** to bridge leucine threshold (~2.5–3 g/meal).
- Sarcopenia / 65+ → **whey-protein** to 1.2–1.5 g/kg/day at 25–40 g/meal + resistance training; **creatine** 3–5 g/day adjunctive; correct vitamin-D.
- Endurance / DOMS modulation → **omega-3** 1–3 g EPA+DHA/day, several weeks.
- Acute DOMS in healthy adult → sleep, total protein, progressive load — supplementation low-yield.
- Cramps → hydration, electrolytes, stretching — **not** magnesium (Garrison 2020 Cochrane).

<!-- BEGIN merged -->
### Per-supplement specifics

**creatine:**
- Monohydrate is the only form backed by hundreds of RCTs; HCl, Kre-Alkalyn, and CEE show no superiority (CEE inferior) in head-to-head trials.
- Loading (20g/d x 5-7d) only speeds saturation; 3g/d maintenance reaches the same outcome in ~28 days and is FSSAI-compliant in India.

**whey-protein:**
- 20g whey saturates MPS after single-muscle-group work; 40g preferred for whole-body sessions (Macnaughton 2016).
- WPI preferred over WPC in India due to 57-79% lactose malabsorption; no long-term FFM difference between WPC, WPI, or WPH (Nascimento 2019).
- Grass-fed and native whey premium not justified — no recovery advantage vs conventional (Barenie 2024).

**ashwagandha:**
- KSM-66 600mg/day with resistance training added +46kg bench 1RM vs +26kg placebo over 8 weeks (Wankhede 2015); Sensoril 500mg/day produced comparable squat gains in the STAR trial (Ziegenfuss 2018).
- Endurance use case: KSM-66 600mg lifted VO2max +3.0 mL/kg/min in pooled meta (Perez-Gomez 2020).

**collagen:**
- Whey protein is superior to collagen for muscle protein synthesis — choose collagen only when also targeting connective tissue / joint outcomes alongside training.
- For tendon and ligament work: 15g gelatin + 50mg vitamin C pre-exercise (Shaw 2017), not standard hydrolyzed peptides.

**creatine+whey-protein:**
- Co-ingestion advantage is real: insulin-mediated creatine uptake (Green 1996; Nilsson 2004) makes whey+creatine more effective than creatine with water alone — bundle/single-blend format matters less than timing them together.
- Single-blend convenience vs bundle dosing flexibility — single-blend locks the ratio, bundle lets you titrate creatine and protein independently.
- Older adults (48-72): Bemben 2010 found no added advantage over training alone — combo benefit appears largest in younger trainees.

**yeast-protein:**
- Hydrolysate form gives ~25% faster peak plasma leucine than isolate — preferred for post-workout timing (Marvin 2023).
- Per-serving leucine (~2.2-2.6 g at 25 g protein) sits just under the ~2.7 g MPS threshold, so a ~36 g serving may be needed to match whey's leucine delivery.
<!-- END merged -->

## Cross-references

Often co-occurs with: `joint_mobility`, `energy`, `sleep`, `stress_anxiety`, `hormonal_menstrual`.

- Tired despite training → also `energy` (iron, thyroid, sleep).
- Sore + racing thoughts / poor sleep → also `sleep`, `stress_anxiety`.
- Joint-dominant pain or morning stiffness → switch to `joint_mobility`.
- Peri/post-menopausal woman + weakness + bone concern → also `hormonal_menstrual`.
- Recovery worsens with poor sleep → resolve `sleep` first; sleep loss blunts MPS.

## Demographic considerations

- **Pregnancy / lactation:** Avoid creatine, high-dose HMB, herbal "test-boosters", isolated amino acids — safety data insufficient. Food-first protein ~1.1 g/kg/day; whey only with clinician sign-off.
- **Elderly / sarcopenia:** 1.2–1.5 g/kg/day protein at 25–40 g/meal (leucine threshold ~2.5–3 g). Creatine 3–5 g/day and HMB 3 g/day adjunctive; correct vitamin-D (800–2,000 IU/day). Indian community prevalence ~10% sarcopenia / 4.2% severe, rural > urban (Rao 2024); Indian Consensus 2024 grip-strength cutoffs <27.5 kg male / <18.0 kg female.
- **Post-menopausal women:** Sarcopenia + osteoporosis stack — protein ≥1.2 g/kg/day + vitamin-D + resistance training.
- **India epidemiology:** Many adults at 0.6–0.8 g/kg/day protein (below ICMR-NIN 2020 RDA); vegetarian diets often miss per-meal leucine ("vegetarian protein gap"). Co-prevalent B12 40–70%, vitamin-D >60%, IDA >50% (older adults) — screen first. Food-first: paneer, curd, tofu, soy, dal+rice; whey/soy/yeast-protein bridges shortfall.
- **CKD (non-dialysis):** Protein 0.6–0.8 g/kg/day per nephrology; no high-dose creatine without clearance; magnesium contraindicated in severe renal impairment.
- **Anticoagulants:** Caution with high-dose omega-3, vitamin-E, ginkgo — bleeding risk.

<!-- BEGIN merged -->
### Per-supplement specifics

**creatine:**
- Vegetarians/vegans: lower baseline muscle creatine, largest absolute response — highly relevant in India.
- Older adults (55+): 0.10-0.14 g/kg/day with resistance training adds ~1.37 kg lean mass (Chilibeck 2017).

**whey-protein:**
- Elderly (anabolic resistance): 30-40g per serving needed for maximal MPS; whey + resistance training drives lower-body strength gains (Yang 2012; Al-Rawhani 2024).
- India context: lactose-intolerant majority should choose WPI; watch for amino spiking — pharma-grade brands 89% taurine-spiked (Philips 2025).

**creatine+whey-protein:**
- India: creatine at 3g per scoop is FSSAI-compliant maximum and matches Burke 2001's combo arm; vegetarians (~39% of adults, lower baseline stores) likely strongest responders.
- Watch sub-functional creatine (<1.5g) in single-blend products — at that dose creatine acts as nitrogen filler for amino-spiking rather than ergogenic ingredient (Philips 2024).
<!-- END merged -->

## When NOT to supplement

- **Suspected rhabdomyolysis** — ER, not supplements.
- **Statin-associated muscle symptoms with raised CK** — prescriber decision first; do not "cover" with creatine or magnesium.
- **Mild self-limited DOMS in healthy adults** — sleep, hydration, total protein, time beat any supplement.
- **Idiopathic muscle cramps** — magnesium no meaningful benefit (Garrison 2020 Cochrane, 11 trials).
- **Glutamine in healthy adults** — RCT evidence inconsistent / null.
- **BCAAs when protein already 1.2–1.6 g/kg/day** — no additive benefit vs whole protein.
- **Herbal "testosterone boosters"** (tribulus, fenugreek) — no meaningful T or strength effect.
- **High-dose antioxidants (vitamin C/E) around training** — blunts mitochondrial biogenesis and adaptation.
- **Untrained novices expecting supplement-driven gains** — training + protein + sleep dominate first months.
- **CKD or advanced liver disease** — self-supplementation contraindicated; clinician approval required.
