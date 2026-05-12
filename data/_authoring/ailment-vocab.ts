/**
 * Ailment keyword regex vocabulary.
 *
 * Used by Phase 0.5 (matrix extraction) to flag which supplements have
 * source mentions of each ailment, and by Phase 5 (cross-check) to verify
 * coverage in the merged ailment briefs.
 *
 * Intentionally PERMISSIVE — we'd rather over-flag and let agents skip
 * incidental mentions than miss a real evidence signal.
 *
 * Each pattern uses `\b` word boundaries where appropriate and case-insensitive
 * matching. Add aliases liberally; remove only if they cause persistent false
 * positives in cross-check.
 */

export type AilmentId =
  | "sleep"
  | "stress_anxiety"
  | "energy"
  | "focus_cognition"
  | "joint_mobility"
  | "immunity"
  | "mood"
  | "gut_digestion"
  | "weight_metabolism"
  | "hormonal_menstrual"
  | "recovery_muscle"
  | "cardiometabolic";

export const AILMENT_KEYWORDS: Record<AilmentId, RegExp> = {
  sleep:
    /\b(sleep|insomnia|drowsy|melatonin|circadian|sleep[-_ ]?onset|sleep[-_ ]?quality|night[-_ ]?wak)/i,
  stress_anxiety:
    /\b(stress|anxiety|anxiolytic|cortisol|GABA|HPA[-_ ]?axis|relax|calm|panic)/i,
  energy: /\b(energy|fatigue|tired|ATP|mitochondri|stamina|vitality|adrenal)/i,
  focus_cognition:
    /\b(cognit|focus|memory|attention|NMDA|brain[-_ ]?fog|nootropic|neuro[-_ ]?protect)/i,
  joint_mobility:
    /\b(joint|cartilage|collagen|mobility|stiffness|osteoarthr|tendon)/i,
  immunity:
    /\b(immun(e|ity)|infection|cold|antiviral|antibacterial|cytokine|inflammat)/i,
  mood: /\b(mood|depression|serotonin|PHQ[-_ ]?9|antidepress|emotional|melanchol)/i,
  gut_digestion:
    /\b(gut|digest|gastrointestinal|GI|bloat|IBS|microbio|probiotic|prebiotic|constipa|diarrhea)/i,
  weight_metabolism:
    /\b(weight|metabol(ism|ic)|appetite|lipolys|thermogen|adipos|fat[-_ ]?loss)/i,
  hormonal_menstrual:
    /\b(hormon|menstrual|PCOS|menopaus|estrogen|testosterone|progester|androgen)/i,
  recovery_muscle:
    /\b(muscle|recover|hypertroph|protein[-_ ]?synthes|sarco|workout|exercise[-_ ]?performance|strength)/i,
  cardiometabolic:
    /\b(blood[-_ ]?pressure|hypertens|cholesterol|cardiovasc|HDL|LDL|triglyc|glucose|HbA1c|glycem|insulin[-_ ]?resist|pre[-_ ]?diabet)/i,
};

export const AILMENT_IDS: AilmentId[] = Object.keys(
  AILMENT_KEYWORDS,
) as AilmentId[];
