// Tools whose input can carry the user's location. Location never reaches a
// log line or the stored transcript (spec 2026-10-03 §12, RealDose
// qc-deliverable.ts "never logged, never stored").
const LOCATION_TOOLS: ReadonlySet<string> = new Set(['qc_deliverable_products']);

export function isLocationTool(name: string): boolean {
  return LOCATION_TOOLS.has(name);
}
