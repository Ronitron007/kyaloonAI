export const UNIVERSALS = ['dosage', 'form', 'formulation_cofactors', 'additive_profile', 'safety_interactions', 'communication'] as const
export type Universal = (typeof UNIVERSALS)[number]
export type ComponentKind = 'meter' | 'beadset' | 'notes' | 'split' | 'bands' | 'chain' | 'claimcheck' | 'gate' | 'repeat' | 'cost'

export interface PageOutline {
  criteria: { universal: Universal; components: { id: string; kind: ComponentKind }[] }[]
}

export interface ComponentPick {
  universal: Universal
  component_id: string
}

interface Slot {
  universal: Universal
  kinds: ComponentKind[]
}

export const CARD_RECIPES = {
  dose_check: [
    { universal: 'dosage', kinds: ['bands', 'beadset'] },
    { universal: 'safety_interactions', kinds: ['gate'] },
  ],
  safety_check: [
    { universal: 'safety_interactions', kinds: ['meter'] },
    { universal: 'safety_interactions', kinds: ['gate', 'beadset'] },
  ],
  form_check: [
    { universal: 'form', kinds: ['meter'] },
    { universal: 'form', kinds: ['repeat', 'beadset', 'split'] },
  ],
  label_claims: [
    { universal: 'communication', kinds: ['claimcheck'] },
    { universal: 'communication', kinds: ['chain'] },
  ],
} satisfies Record<string, Slot[]>

export type CardType = keyof typeof CARD_RECIPES

export function picksForCard(page: PageOutline, card: CardType): ComponentPick[] {
  const used = new Set<string>()
  return CARD_RECIPES[card].flatMap((slot: Slot) => {
    const criterion = page.criteria.find(c => c.universal === slot.universal)
    for (const kind of slot.kinds) {
      const hit = criterion?.components.find(c => c.kind === kind && !used.has(`${slot.universal}/${c.id}`))
      if (hit) {
        used.add(`${slot.universal}/${hit.id}`)
        return [{ universal: slot.universal, component_id: hit.id }]
      }
    }
    return []
  })
}

export interface ComponentPicker {
  pick(page: PageOutline, question: string): Promise<ComponentPick[]>
}

export function rulesPicker(classify: (question: string) => CardType | null): ComponentPicker {
  return {
    async pick(page, question) {
      const card = classify(question)
      return card ? picksForCard(page, card) : []
    },
  }
}
