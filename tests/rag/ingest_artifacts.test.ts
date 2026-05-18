import { describe, expect, it } from 'vitest';
import {
  buildRagUploadArtifacts,
  extractMarkdownSection,
} from '../../src/rag/ingest_artifacts';

describe('extractMarkdownSection', () => {
  it('extracts the requested H2 section and stops before the next H2', () => {
    const doc = [
      '# Melatonin Rubric',
      '',
      '## Evidence Landscape Brief',
      '',
      'Allowed overview.',
      '',
      '### Forms',
      '',
      'Allowed forms detail.',
      '',
      '## Scoring Criteria',
      '',
      'Do not ingest this scoring machinery.',
    ].join('\n');

    const section = extractMarkdownSection(doc, 'Evidence Landscape Brief');

    expect(section).toContain('## Evidence Landscape Brief');
    expect(section).toContain('Allowed overview.');
    expect(section).toContain('### Forms');
    expect(section).not.toContain('## Scoring Criteria');
    expect(section).not.toContain('Do not ingest this scoring machinery.');
  });
});

describe('buildRagUploadArtifacts', () => {
  it('emits whole approved docs plus only the V2 rubric evidence brief', () => {
    const artifacts = buildRagUploadArtifacts({
      ailments: [
        {
          fileName: 'sleep.md',
          content: '# Sleep\n\n## Pivot overview\n\nMelatonin can help sleep onset.',
        },
      ],
      categoryResearch: [
        {
          fileName: 'melatonin-research.md',
          content: '# Melatonin\n\n## Dose Ranges by Use Case\n\nJet lag dose details.',
        },
      ],
      rubrics: [
        {
          fileName: 'melatonin-evaluation-rubric-v2.md',
          content: [
            '# Melatonin Evaluation Rubric',
            '',
            '## Evidence Landscape Brief',
            '',
            'This evidence is chat-facing.',
            '',
            '### Dose-by-use-case',
            '',
            'Dose table summary.',
            '',
            '## Scoring Criteria',
            '',
            'MG1 secret scoring criteria.',
            '',
            '## Application Examples',
            '',
            'Worked product example.',
          ].join('\n'),
        },
        {
          fileName: 'magnesium-evaluation-rubric-parallels.md',
          content: [
            '# Magnesium Parallel Notes',
            '',
            '## Evidence Landscape Brief',
            '',
            'This file is outside the approved V2 rubric pattern.',
          ].join('\n'),
        },
      ],
      safety: [
        {
          fileName: 'melatonin.md',
          content: '# Melatonin Safety\n\n## Safety: pregnancy\n\nAvoid unless physician directed.',
        },
      ],
    });

    expect(artifacts.map((artifact) => artifact.key)).toEqual([
      'facts/ailments/sleep.md',
      'facts/category-research/melatonin-research.md',
      'facts/rubric-evidence-brief/melatonin.md',
      'safety/melatonin.md',
    ]);

    const rubricArtifact = artifacts.find((artifact) => artifact.key === 'facts/rubric-evidence-brief/melatonin.md');
    expect(rubricArtifact?.content).toContain('## Evidence Landscape Brief');
    expect(rubricArtifact?.content).toContain('Dose table summary.');
    expect(rubricArtifact?.content).not.toContain('MG1 secret scoring criteria.');
    expect(rubricArtifact?.content).not.toContain('Worked product example.');
    expect(artifacts.map((artifact) => artifact.sourceKind)).toEqual([
      'ailment_brief',
      'category_research',
      'v2_rubric_evidence_brief',
      'safety_doc',
    ]);
  });
});
