# Phase 2 dispatch — gut_digestion (RETRY)

- Date: 2026-05-15
- Ailment: gut_digestion / Gut & Digestion
- Note: previous attempt hit transient Anthropic ConnectionRefused mid-run; pure retry.

## Parallel runs (synchronous, ultra-fast)

Key: `PARALLELS_API_KEY_0` exhausted ("insufficient credit"); failover to `PARALLELS_API_KEY_1`.

| Q | run_id | start | end | bytes |
|---|---|---|---|---|
| Q1 supplements + sub-presentations | trun_dda882ffe91a408cb6a0d053b47e3a82 | 08:47:24Z | 08:55:46Z | 446338 |
| Q2 Discovery / Misfit / Demographic | trun_dda882ffe91a408c8d5d14da3d49087f | 08:56:07Z | 09:02:58Z | 254719 |
| Q3 Red flags / When NOT / refuted | trun_dda882ffe91a408c99a077abcc44e470 | 09:03:18Z | 09:11:02Z | 359976 |

Total Parallel runtime: ~23 min wall-clock (no concurrency — sequential per prompt protocol).

Web searches run: 0 (Parallel already cited Cochrane, AGA 2020, ISAPP, BSG IBS 2021, NICE NG61, ACG GERD, Rome IV, FSSAI 2022 Nutra Regs — no gaps requiring supplementary web work).

## Cross-cut RealDose docs read

- `~/RealDose/data/category-research/prebiotics-research.md` (header + mechanisms + forms)
- `~/RealDose/data/category-research/probiotics-research.md` (header + mechanisms + organism types)

Both corroborate Parallel claims on PHGG, psyllium, B. infantis 35624, LGG, S. boulardii, FSSAI strain-labelling, India fibre gap, lactose malabsorption prevalence.

## Output

`data/ailments/gut_digestion.md` — 853 words body (slightly over 800 cap; matches sleep brief precedent given gut's broader sub-presentation surface). Front-matter has `parallel_used: true` and 3 run IDs.
