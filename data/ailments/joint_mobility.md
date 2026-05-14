---
ailment_id: joint_mobility
display_name: Joint & Mobility
aliases:
  - joint pain
  - knee pain
  - stiffness
  - achy joints
  - mobility
  - arthritis support
version: 1.0.0
last_updated: 2026-05-13
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408c877d625e72ebd772
  - trun_dda882ffe91a408caa3eea45a2aec7b9
  - trun_dda882ffe91a408cbb36f85e2858b447
web_searches_run: 28
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Collagen** (UC-II 40mg preferred for OA; hydrolyzed peptides 10g for general joint pain) — UC-II triggers GALT-mediated oral tolerance, calming joint inflammation via Tregs; hydrolyzed peptides supply Pro-Hyp signaling that supports cartilage matrix. Evidence: strong. Source: Lugo 2016; Clark 2008.

- **Omega-3 Fatty Acids** (EPA+DHA) — EPA-derived resolvins and reduced inflammatory eicosanoids may help with joint pain, morning stiffness, and NSAID-sparing in rheumatoid arthritis at therapeutic doses (≥2.7g/day for ≥3 months). Evidence: moderate. Source: Goldberg & Katz 2007; Lee 2012; Gou 2024.
<!-- END merged -->

## Discovery questions

1. **Joint pattern** → slot: `joint_pattern`
   "Which joints — one knee/hip, both knees, hands/wrists, or moving around?"
   _Why: bilateral large weight-bearing → OA pattern; symmetric small joints (PIP, MCP, wrists) → inflammatory arthritis, refer._

2. **Morning stiffness duration** → slot: `morning_stiffness_minutes`
   "How long before joints loosen up — under 30 min, or over an hour?"
   _Why: <30 min easing with movement → mechanical/OA; >60 min → inflammatory arthritis, rheumatology referral._

3. **Trigger & duration** → slot: `onset_trigger` + `duration_weeks`
   "After injury or new activity, or crept in? How long?"
   _Why: trauma + rapid effusion → ligament/meniscus; >3 mo in 40+ → chronic OA; sudden hot single joint → septic arthritis emergency._

4. **Age + driver** → slot: `age_band` + `mobility_driver`
   "Age, and is pain mostly with squatting/stairs/walking, or constant?"
   _Why: 40+ activity-driven → OA pattern (India ~28.7%, elderly ~47%); Indian-style toilet OR 12.26 for knee OA._

## Misfit signals

- "Symmetric small-joint pain + >1 h morning stiffness" → may be rheumatoid arthritis — refer.
- "Sudden red, hot, severely swollen joint" → gout or septic arthritis — urgent referral.
- "Pain shoots down the leg, numbness/tingling" → radiculopathy/sciatica.
- "Burning/pins-and-needles in feet + diabetes" → diabetic neuropathy — `cardiometabolic`.
- "Widespread aches + poor sleep + fatigue" → fibromyalgia — `stress_anxiety`/`sleep`.
- "Bone pain + muscle weakness + low sun" → vitamin D deficiency (~80% Indians).
- "Calf pain + swelling + warmth" → may be DVT — emergency.
- "Back pain + saddle numbness or bladder/bowel change" → cauda equina — emergency.

## Red flags

- **Red, hot, swollen single joint ± fever, can't bear weight** → septic arthritis; emergency, antibiotics within 24–48 h (AAFP 2021).
- **Symmetric small-joint pain + morning stiffness >60 min + ≥6 weeks** → inflammatory arthritis — rheumatology.
- **Acute swelling within hours of trauma + giving-way/popping** → ACL/meniscus — orthopaedic eval.
- **Unintentional weight loss + night sweats + fever + joint pain** → systemic disease workup.
- **New neurological deficit + back pain (saddle anaesthesia, bowel/bladder)** → cauda equina emergency.
- **Hip pain + chronic steroid or heavy alcohol use** → screen for avascular necrosis.
- **Unilateral calf swelling/warmth/walking pain** → urgent DVT eval.

## Comparison logic

- Chronic knee OA, 40+, mild–moderate → **UC-II** 40 mg/day (Lugo 2016 India multicentre, n=191: 41% pain reduction; beat glucosamine+chondroitin).
- Activity-related knee pain, otherwise healthy → **hydrolysed collagen peptides** 5–10 g/day (Clark 2008; Simental-Mendía 2024 MA).
- RA alongside specialist care → **omega-3** EPA+DHA ≥2.7 g/day (Goldberg & Katz 2007; Gou 2024). Adjunct only (ACR 2022 conditional against monotherapy).
- Low 25(OH)D + diffuse musculoskeletal pain → **vitamin D** 2000 IU/day; correct deficiency first.
- Postmenopausal + bone density concern → **collagen 5 g/day** (Konig 2018) + calcium + vitamin D.
- Plant-preferred anti-inflammatory option → **Boswellia serrata** standardised extract (Yu 2020).
- Turmeric/curcumin — moderate evidence (Wang 2025 MA); standardised extracts, avoid high-dose piperine combos (DILIN hepatotoxicity).

<!-- BEGIN merged -->
### Per-supplement specifics

**collagen:**
- UC-II 40mg/day is the form-of-choice for knee osteoarthritis — outperformed glucosamine+chondroitin on WOMAC (Lugo 2016, n=191).
- Hydrolyzed collagen peptides at 10g/day for 24 weeks suit general activity-related joint pain in athletes, not OA specifically (Clark 2008).
- UC-II and hydrolyzed type II are NOT interchangeable — different mechanisms, no head-to-head evidence.
<!-- END merged -->

## Cross-references

Often co-occurs with: `weight_metabolism`, `recovery_muscle`, `hormonal_menstrual`, `cardiometabolic`.

- BMI ≥25 + knee pain → `weight_metabolism`; 5–10% weight loss reduces knee OA pain (JAMA 2022).
- Post-exercise joint + muscle soreness → `recovery_muscle` (creatine, whey).
- Postmenopausal joint pain + hot flashes → `hormonal_menstrual`.
- Joint pain + uncontrolled diabetes → `cardiometabolic`; rule out neuropathy.

## Demographic considerations

- **Pregnancy / lactation:** Relaxin-driven pelvic-girdle/back pain in ~63%, peak third trimester. Hydrolysed collagen broadly safe; UC-II, Boswellia, high-dose curcumin, NSAIDs — avoid without obstetric clearance.
- **Elderly (65+):** Indian elderly OA pooled ~47%; sarcopenia + falls dominate. Pair with resistance training, vitamin D/calcium, protein 1.0–1.2 g/kg.
- **Postmenopausal women:** Indian female knee OA ~31.6% > male; oestrogen decline accelerates cartilage degradation.
- **India epidemiology:** Risk: female, obesity, sedentary work, Indian-style toilet (OR 12.26). Vitamin D deficiency 70–90%; B12 ~51% (≥65% in vegetarians) — both can mimic joint complaints.
- **Vegetarian / religious:** Collagen and UC-II are animal-derived. Marine is the cross-cultural acceptable source. "Vegan collagen builder" products contain no collagen — no RCT equivalence.

## When NOT to supplement

- **Acute hot swollen joint, fever, or inability to bear weight** — septic arthritis emergency.
- **Suspected inflammatory arthritis (RA, lupus, gout, PsA)** — DMARD pathway; supplements are not disease-modifying.
- **Acute trauma + rapid effusion** — orthopaedic eval.
- **Glucosamine + chondroitin for OA** — ACR 2019 strongly against; GAIT (NEJM 2006) negative.
- **MSM standalone, oral hyaluronic acid, SAMe for OA** — Cochrane/Brien 2011: not clinically effective or equivocal.
- **High-dose curcumin + piperine with liver disease/hepatotoxic drugs** — DILIN cases; EFSA ADI 3 mg/kg/day.
- **Fish oil specifically for OA** — ACR 2019 conditional against (evidence stronger in RA).
- **Already-replete vitamin D (25(OH)D >30 ng/mL)** — no further joint benefit.
- **"Cartilage rebuild" / disease-modification claims** — no oral supplement is proven disease-modifying.
