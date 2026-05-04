// Plan 3 RAG stubs. Plan 4 / KYA-71 replaces these with AI Search calls.

export async function lookupSupplementFacts(
  _input: { query: string; supplement?: string; ailment?: string },
): Promise<{ text: string; sources: unknown[] }> {
  return { text: '(Plan 4 will populate from AI Search)', sources: [] };
}

export async function lookupSafety(
  _input: { supplement: string; user_context: string },
): Promise<{ text: string; sources: unknown[] }> {
  return { text: '(Plan 4 will populate from AI Search)', sources: [] };
}
