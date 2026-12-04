import { describe, expect, it } from 'vitest'
import page from './fixtures/magnesium-v1.json'
import { picksForCard, type PageOutline } from '../../src/display/card-picks'

const outline = page as PageOutline

describe('picksForCard on the magnesium-v1 page', () => {
  it('picks the dose axis and the upper-limit gate for a dose check', () => {
    expect(picksForCard(outline, 'dose_check')).toEqual([
      { universal: 'dosage', component_id: 'elemental_dose_axis' },
      { universal: 'safety_interactions', component_id: 'ul_gate' },
    ])
  })

  it('picks the per-salt breakdown for a form check', () => {
    expect(picksForCard(outline, 'form_check')).toEqual([
      { universal: 'form', component_id: 'meter' },
      { universal: 'form', component_id: 'per_salt_breakdown' },
    ])
  })

  it('falls back to the next kind when a layout lacks the first one', () => {
    const noBands: PageOutline = { criteria: outline.criteria.map(c => ({ ...c, components: c.components.filter(x => x.kind !== 'bands') })) }
    expect(picksForCard(noBands, 'dose_check')[0]).toEqual({ universal: 'dosage', component_id: 'dose_at_a_glance' })
  })

  it('reports wire size of picks against the full components', () => {
    const picks = picksForCard(outline, 'dose_check')
    const full = picks.map(p => outline.criteria.find(c => c.universal === p.universal)?.components.find(c => c.id === p.component_id))
    console.log(`picks=${JSON.stringify(picks).length} chars, full=${JSON.stringify(full).length} chars`)
    expect(picks.length).toBe(2)
  })
})
