---
ailment_id: weight_metabolism
display_name: Weight & Metabolism
aliases:
  - weight loss
  - metabolism
  - fat loss
  - weight management
  - belly fat
version: 1.0.0
last_updated: 2026-05-14
parallel_used: true
parallel_run_ids:
  - trun_dda882ffe91a408c91d02faad75752ca
  - trun_5a69ba072e804ed5877a21224ac279db
  - trun_5a69ba072e804ed5a4e6f111f45a45bf
web_searches_run: 8
generated_by: phase_2_ailment_research_agent
---

## Pivot overview

<!-- Phase 3 fills this section. Leave empty body. -->

<!-- BEGIN merged -->
- **Magnesium** — required for insulin receptor tyrosine kinase activity and GLUT4 translocation. Meta-analyses confirm fasting glucose reduction at 250-400mg/day over 4+ months. Evidence: strong. Source: Asbaghi 2025; Simental-Mendia 2016.

- **Whey Protein** (WPI preferred for India) — high satiety via ghrelin suppression and GLP-1 stimulation; supports fat-mass reduction and lean-mass preservation during caloric deficit when paired with resistance training. Evidence: strong. Source: Alavizadeh 2022; Longland 2016.

- **Yeast Protein** (low-MW hydrolysate) — proposed appetite-suppression mechanism; 0.5-1 g/day yeast hydrolysate over 8-10 weeks reduced body weight, BMI, and CT-measured abdominal fat in obese adults without lean-mass loss in two single-group trials. Evidence: weak. Source: Jung 2014; Jung 2017.
<!-- END merged -->

## Discovery questions

1. **Where is the weight carried** → slot: `central_adiposity_flag`
   "Roughly what's your waist (at the navel) and height/weight — and any flagged labs like high triglycerides, low HDL, fasting glucose or BP medication?"
   _Why we ask: Asian/South-Asian cut-offs (≥90 cm men, ≥80 cm women) and Indian BMI thresholds (overweight 23, obese 25) drive the cardiometabolic vs aesthetic split (ICMR-INDIAB-23). Central obesity prevalence ~39.5% (Anjana 2023)._

2. **Sub-presentation driver** → slot: `weight_driver`
   "Is the weight gain coming with stress eating, post-pregnancy retention, low strength/muscle, irregular periods, or feeling cold and constipated all the time?"
   _Why we ask: stress-eating → ashwagandha-style cortisol axis (Choudhary 2017); sarcopenic-obesity → whey-protein + creatine + resistance training; PCOS / hypothyroid cues → red-flag to clinician first._

3. **Lifestyle baseline** → slot: `activity_protein_baseline`
   "Are you resistance-training or walking regularly, and roughly how much protein per day?"
   _Why we ask: anchors recommendation strength — protein and creatine effects are exercise-conditional; without resistance training they're materially weaker (Morton 2018; PMC5679696)._

4. **Already trying anything** → slot: `current_interventions`
   "Are you on a GLP-1 (semaglutide/tirzepatide), bariatric post-op, or any weight-loss medication / herbal fat-burner / detox tea right now?"
   _Why we ask: GLP-1 and post-bariatric users need protein/micronutrient support, not "fat burners"; flagged herbals (garcinia, raspberry ketones) need proactive pushback._

## Misfit signals

- "Always cold + tired + constipation + weight gain" → may be hypothyroidism — TSH/T4 before any supplement.
- "Irregular periods + acne / facial hair + weight gain" → may be `hormonal_menstrual` (PCOS / Rotterdam criteria) — clinician path.
- "Dark velvety skin on neck or armpits" (acanthosis nigricans) → may be insulin resistance / pre-diabetes — `cardiometabolic` path.
- "Big belly + high BP + high TG + low HDL + high fasting sugar" → metabolic syndrome — re-route to `cardiometabolic`.
- "Losing weight without trying / clothes loose / no appetite" → red flag (see below), not weight-loss path.
- "Stressed-eating, sleep poor, irritable" → may be `stress_anxiety` driving weight; address the upstream first.
- "Weaker grip, harder to climb stairs, waist still growing" → sarcopenic obesity — flip to protein + resistance, not fat-burners.

## Red flags

- **Unintentional weight loss >5% in 6–12 months** → clinician work-up (malignancy, cachexia, hyperthyroidism); cachexia diagnostic boundary is >5% loss or >2% with BMI <20 (Fearon 2011) — do not "support metabolism" with supplements.
- **Classic diabetes symptoms** (polyuria, polydipsia, unexplained weight loss with random glucose ≥200 mg/dL) → emergency / urgent clinician evaluation.
- **Suspected hypothyroidism** (cold intolerance, weight gain, fatigue, dry skin, constipation) → TSH/T4 before supplementing.
- **Cushing's features** (proximal muscle weakness, wide purple striae >1 cm, easy bruising, moon face) → endocrinology referral.
- **Eating disorder cues** (SCOFF ≥2, secret food behaviours, fear of weight gain, induced vomiting) → no weight-loss supplements; mental-health referral.
- **BMI ≥35**, or **BMI 30–34.9 with metabolic disease** → bariatric/metabolic surgery consultation (ESI 2025 India guidelines); supplements are adjunctive at best.
- **On GLP-1 agonists / post-bariatric** → defer to prescribing clinician for protein and micronutrient protocol; avoid stacking unproven "fat burners".

## Comparison logic

- Central adiposity + metabolic-syndrome features → `cardiometabolic` path (berberine 1g/day ~−2.07kg WMD, omega-3 for TG, magnesium for insulin sensitivity).
- Sarcopenic obesity / 50+ + low strength → **whey-protein** 25–40g + **creatine monohydrate** 3–5g/day, paired with resistance training (Longland 2016; PMC5679696).
- Stress-driven weight gain + cravings → **ashwagandha** KSM-66 300mg BID for 8 weeks reduced weight and food cravings vs placebo in chronically stressed adults (Choudhary 2017); modest effect.
- Adequate protein, exercise present, wants gut-axis support → **inulin-type prebiotic** 5–10g/day for modest weight/BMI reduction in pre-diabetics (Q1 inulin profile).
- Hypertriglyceridaemia / NAFLD alongside weight → **omega-3** EPA+DHA 2–4g/day (REDUCE-IT framework) — metabolic, not weight, endpoint.

<!-- BEGIN merged -->
### Per-supplement specifics

**whey-protein:**
- For body recomposition use 25-50g per serving — higher doses enhance satiety and preserve lean mass during deficit (Longland 2016).
- Daily total protein 1.6-2.4 g/kg/day during caloric deficit; 2.4 g/kg/day outperformed 1.2 g/kg/day for lean-mass retention (Longland 2016).
- Whey not superior to casein or pea protein for appetite suppression alone — its weight-loss edge comes from MPS-protecting lean mass during deficit.

**yeast-protein:**
- Weight-management evidence is specific to low-dose (<10 kDa) hydrolysate at 0.5-1 g/day — not extrapolable to standard 20-40 g yeast protein isolate servings.
- Both supporting RCTs come from a single research group with small n; not independently replicated (Jung 2014, Jung 2017).
<!-- END merged -->

## Cross-references

Often co-occurs with: `cardiometabolic`, `hormonal_menstrual`, `gut_digestion`, `stress_anxiety`, `recovery_muscle`.

- High waist + lab flags → `cardiometabolic` (the dominant adult path in India; ICMR-INDIAB 254M generalized + 351M abdominal obesity).
- PCOS or perimenopausal weight gain → `hormonal_menstrual`.
- Stress-eating / cortisol → `stress_anxiety` (ashwagandha overlaps both).
- 50+ with strength loss → `recovery_muscle` (whey + creatine overlap).
- Bloating, irregular bowel patterns with weight → `gut_digestion` (prebiotic/probiotic path).

## Demographic considerations

- **Pregnancy / lactation:** Weight loss is not the goal; avoid berberine (bilirubin risk in lactation), avoid high-dose green-tea catechins (hepatotoxicity signal >800mg EGCG/day), avoid garcinia, raspberry ketones, fat-burners and detox teas. Caffeine ≤200mg/day. Focus on protein adequacy and micronutrients.
- **Elderly (65+):** Sarcopenic obesity dominates — protein target 1.0–1.5g/kg/day (ESPEN/PROT-AGE), 30–40g whey per meal to overcome anabolic resistance (Yang 2012, Bauer 2015 PROVIDE), creatine 3–5g/day with resistance training (Devries 2014 fat-mass meta). De-prioritize stimulant "fat-burners".
- **Reproductive-age women:** Screen for PCOS (Rotterdam) and post-partum weight retention before supplement path; PCOS-specific options sit under `hormonal_menstrual`.
- **South Asian / India phenotype:** "Thin-fat" / normal-weight obesity — high visceral fat at BMI <25 (Misra 2019; ICMR-INDIAB-23). Use Asian waist cut-offs (≥90 cm men, ≥80 cm women) rather than BMI alone. Background B12 deficiency ~47% and vitamin D / magnesium deficiency are highly prevalent and should be tested before assuming "slow metabolism" is the cause.

<!-- BEGIN merged -->
### Per-supplement specifics

**whey-protein:**
- India context: WPI mitigates lactose-malabsorption GI discomfort (57-79% prevalence, Babu 2010) which can otherwise derail adherence during dieting.
- Indian buyers: amino-spiking risk means real protein per serving may be 30-40% lower than label — choose nutraceutical-segment WPI with verified amino profile (Philips 2025).
<!-- END merged -->

## When NOT to supplement

- **Unintentional weight loss / cachexia / suspected malignancy** — clinician first, never supplement-led.
- **Undiagnosed hypothyroidism, Cushing's, or PCOS** — treat the endocrine driver, not the symptom.
- **Active eating disorder** — weight-loss supplements can exacerbate restriction / purging.
- **On GLP-1 agonists or within 12 months post-bariatric** — defer to prescriber; avoid OTC fat-burners; focus on protein adequacy and bariatric vitamin protocol.
- **Already nutrient-replete adults** — chromium, single-vitamin B, "metabolism-booster" multivitamins show minimal RCT effect on weight (NIH ODS).
- **No resistance training in place** — whey-protein and creatine fat-mass / lean-mass effects are exercise-conditional; without training, expected benefit shrinks to noise (Morton 2018).
- **Garcinia cambogia, raspberry ketones, green coffee bean, apple cider vinegar tablets, detox teas, bitter orange + caffeine "ephedra replacements"** — Cochrane / meta-analyses show null or non-significant effects; hepatotoxicity (garcinia, high-dose EGCG), esophageal injury (ACV tablets), and FDA-flagged adulteration are recurring concerns. Push back proactively.
- **Shilajit "for weight loss"** — no peer-reviewed human RCT for this indication; weight-loss claims violate India's Drugs and Magic Remedies Act.
- **CLA in metabolic-syndrome / T2D users** — t10,c12 isomer worsens insulin sensitivity and lipid profile.
