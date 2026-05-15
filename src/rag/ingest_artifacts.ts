export type RagUploadIndex = 'facts' | 'safety';

export type RagSourceKind =
  | 'ailment_brief'
  | 'category_research'
  | 'v2_rubric_evidence_brief'
  | 'safety_doc';

export interface RagSourceFile {
  fileName: string;
  content: string;
}

export interface RagArtifactInputs {
  ailments: RagSourceFile[];
  categoryResearch: RagSourceFile[];
  rubrics: RagSourceFile[];
  safety: RagSourceFile[];
}

export interface RagUploadArtifact {
  index: RagUploadIndex;
  key: string;
  content: string;
  sourceKind: RagSourceKind;
  sourceFileName: string;
}

function baseName(fileName: string): string {
  const parts = fileName.split(/[\\/]/);
  return parts[parts.length - 1] ?? fileName;
}

function withoutMarkdownExtension(fileName: string): string {
  return baseName(fileName).replace(/\.md$/i, '');
}

function supplementFromRubricFileName(fileName: string): string {
  return withoutMarkdownExtension(fileName).replace(/-evaluation-rubric-v2$/i, '');
}

function isV2RubricFileName(fileName: string): boolean {
  return /-evaluation-rubric-v2\.md$/i.test(baseName(fileName));
}

function normalizeHeadingText(line: string): string {
  return line
    .replace(/^#+\s*/, '')
    .replace(/\s+#+\s*$/, '')
    .trim()
    .toLowerCase();
}

export function extractMarkdownSection(markdown: string, heading: string): string | undefined {
  const target = heading.trim().toLowerCase();
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+/.test(line) && normalizeHeadingText(line) === target);
  if (start === -1) return undefined;

  const relativeEnd = lines
    .slice(start + 1)
    .findIndex((line) => /^##\s+/.test(line));
  const end = relativeEnd === -1 ? lines.length : start + 1 + relativeEnd;
  const section = lines.slice(start, end).join('\n').trim();
  return section.length > 0 ? `${section}\n` : undefined;
}

function artifact(
  input: RagSourceFile,
  index: RagUploadIndex,
  key: string,
  content: string,
  sourceKind: RagSourceKind,
): RagUploadArtifact {
  return {
    index,
    key,
    content,
    sourceKind,
    sourceFileName: baseName(input.fileName),
  };
}

export function buildRagUploadArtifacts(inputs: RagArtifactInputs): RagUploadArtifact[] {
  const out: RagUploadArtifact[] = [];

  for (const input of inputs.ailments) {
    out.push(artifact(
      input,
      'facts',
      `facts/ailments/${withoutMarkdownExtension(input.fileName)}.md`,
      input.content,
      'ailment_brief',
    ));
  }

  for (const input of inputs.categoryResearch) {
    out.push(artifact(
      input,
      'facts',
      `facts/category-research/${baseName(input.fileName)}`,
      input.content,
      'category_research',
    ));
  }

  for (const input of inputs.rubrics) {
    if (!isV2RubricFileName(input.fileName)) continue;
    const section = extractMarkdownSection(input.content, 'Evidence Landscape Brief');
    if (section === undefined) continue;
    out.push(artifact(
      input,
      'facts',
      `facts/rubric-evidence-brief/${supplementFromRubricFileName(input.fileName)}.md`,
      section,
      'v2_rubric_evidence_brief',
    ));
  }

  for (const input of inputs.safety) {
    out.push(artifact(
      input,
      'safety',
      `safety/${withoutMarkdownExtension(input.fileName)}.md`,
      input.content,
      'safety_doc',
    ));
  }

  return out;
}
