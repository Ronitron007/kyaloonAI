// Verbatim port of stages/supplement_recomendation/data.py.
// Each label is normalized as entry.split("(")[0].trim().toLowerCase().

const AILMENT_RAW = `Weakness
Tiredness (fatigue)
Fever
Chills
Body aches
Sweating excessively
Headache
Dizziness
Migraine (a more intense recurring headache)
Brain fog (difficulty concentrating)
Stomach pain
Bloating
Gas
Indigestion
Nausea
Vomiting
Diarrhea
Constipation
Acid reflux or heartburn
Cough
Cold or runny nose
Sore throat
Sneezing
Shortness of breath
Sinus congestion
Back pain
Neck pain
Joint pain
Muscle cramps
Stiffness
Itching
Rash
Dry skin
Acne
Allergic reactions
Stress
Anxiety
Low mood
Irritability
Sleep problems (insomnia)
Dehydration
Loss of appetite
Weight gain
Weight loss
Eye strain
Ear pain
High Weight`;

const SUPPLEMENT_RAW = `magnesium
creatine
fish oil and omega 3
vitmain B complex
collagen
ashwagandha
shilajit
melatonin
whey protien (not plant)
plan protien (not whey)
yeast protien (not plant or whey)
glycine
glutathione
probiotics
spirulina
biotin
Calcium and D3
fiber supplement
vitamin C`;

function normalize(label: string): string {
  return (label.split('(')[0] ?? '').trim().toLowerCase();
}

export const AILMENTS: readonly string[] = AILMENT_RAW.split('\n').map(normalize);
export const SUPPLEMENTS: readonly string[] = SUPPLEMENT_RAW.split('\n').map(normalize);

export const UTILITY_ARRAY: ReadonlyArray<ReadonlyArray<number>> = [
  [7, 6, 4, 3, 6, 6, 7, 6, 7, 6, 7, 7, 4, 6, 6, 6, 5, 7, 4, 3, 3, 2, 4, 5, 1, 6, 4, 4, 7, 6, 4, 5, 3, 4, 6, 6, 6, 6, 7, 7, 3, 4, 4, 4, 6, 3, 5],
  [7, 7, 1, 1, 5, 3, 3, 4, 4, 6, 1, 5, 5, 1, 5, 3, 1, 5, 5, 1, 1, 1, 5, 3, 1, 3, 2, 2, 4, 6, 3, 1, 1, 1, 3, 6, 4, 4, 4, 1, 1, 2, 7, 3, 1, 1, 4],
  [7, 6, 4, 7, 6, 3, 6, 6, 4, 6, 6, 5, 5, 4, 7, 5, 5, 1, 4, 5, 4, 4, 4, 5, 4, 4, 4, 6, 4, 7, 7, 7, 6, 4, 6, 6, 6, 6, 6, 6, 1, 3, 4, 4, 6, 3, 4],
  [7, 7, 5, 5, 5, 5, 5, 5, 6, 7, 3, 3, 1, 5, 7, 3, 1, 1, 2, 5, 4, 2, 3, 2, 3, 3, 3, 3, 7, 5, 5, 5, 6, 4, 1, 6, 7, 5, 7, 3, 1, 4, 1, 3, 5, 2, 2],
  [3, 3, 1, 1, 6, 1, 4, 2, 2, 3, 2, 1, 1, 1, 2, 1, 2, 1, 3, 1, 1, 2, 1, 2, 1, 4, 4, 6, 1, 7, 4, 2, 3, 3, 1, 3, 2, 1, 3, 1, 1, 1, 2, 3, 2, 1, 2],
  [6, 7, 4, 2, 6, 4, 6, 5, 4, 6, 4, 6, 5, 4, 6, 4, 4, 4, 4, 3, 4, 4, 5, 3, 3, 4, 4, 4, 4, 6, 4, 4, 4, 4, 4, 7, 7, 7, 6, 6, 1, 6, 4, 4, 4, 3, 4],
  [6, 7, 4, 3, 6, 3, 4, 4, 4, 6, 4, 6, 4, 4, 3, 3, 4, 6, 4, 4, 3, 3, 3, 3, 3, 4, 3, 6, 3, 4, 4, 3, 4, 3, 4, 6, 4, 4, 6, 6, 1, 5, 3, 3, 3, 1, 3],
  [3, 6, 4, 4, 3, 3, 6, 3, 6, 6, 5, 4, 3, 3, 5, 4, 3, 3, 4, 3, 5, 2, 4, 3, 3, 3, 3, 3, 2, 4, 3, 3, 1, 4, 4, 6, 4, 4, 4, 6, 1, 3, 4, 2, 5, 2, 4],
  [6, 6, 4, 2, 6, 4, 3, 3, 4, 6, 3, 5, 5, 3, 4, 3, 1, 3, 5, 3, 5, 4, 5, 3, 5, 4, 3, 4, 2, 7, 5, 5, 3, 5, 3, 4, 4, 6, 6, 3, 1, 4, 3, 5, 1, 1, 6],
  [5, 4, 5, 5, 5, 5, 5, 3, 3, 3, 4, 4, 5, 5, 5, 3, 5, 5, 5, 3, 5, 3, 1, 1, 1, 4, 4, 3, 4, 6, 1, 5, 1, 4, 5, 6, 4, 4, 4, 4, 1, 6, 6, 6, 1, 1, 7],
  [6, 6, 4, 2, 4, 3, 3, 4, 4, 4, 5, 6, 5, 3, 4, 3, 4, 1, 4, 3, 5, 1, 3, 1, 4, 3, 3, 4, 3, 4, 1, 4, 4, 6, 5, 4, 4, 4, 4, 3, 1, 3, 4, 6, 1, 1, 6],
  [3, 6, 4, 2, 4, 3, 4, 2, 6, 4, 4, 4, 3, 4, 4, 4, 3, 1, 4, 4, 4, 5, 2, 4, 3, 4, 4, 4, 3, 7, 4, 3, 3, 4, 4, 6, 4, 6, 6, 6, 1, 4, 3, 3, 4, 4, 2],
  [4, 6, 4, 7, 4, 2, 4, 5, 4, 4, 3, 4, 3, 4, 4, 4, 3, 1, 3, 4, 4, 3, 5, 4, 3, 3, 2, 4, 3, 4, 4, 5, 3, 6, 4, 4, 4, 4, 4, 3, 2, 4, 3, 3, 4, 3, 3],
  [5, 4, 3, 3, 5, 5, 4, 3, 4, 6, 7, 6, 5, 6, 7, 7, 7, 6, 4, 4, 4, 3, 5, 3, 4, 1, 1, 6, 4, 7, 5, 7, 3, 4, 7, 7, 6, 6, 6, 4, 6, 5, 3, 4, 3, 2, 4],
  [6, 6, 4, 3, 6, 2, 3, 4, 4, 4, 6, 6, 5, 6, 6, 3, 4, 4, 4, 3, 4, 2, 3, 4, 4, 3, 3, 6, 4, 7, 4, 4, 4, 4, 6, 6, 6, 4, 4, 3, 2, 4, 3, 4, 3, 3, 4],
  [5, 3, 3, 1, 3, 1, 1, 1, 2, 5, 1, 1, 1, 1, 2, 2, 1, 1, 1, 1, 1, 1, 1, 3, 1, 2, 2, 1, 1, 1, 5, 3, 4, 3, 1, 1, 1, 1, 3, 2, 1, 3, 2, 2, 1, 1, 1],
  [6, 6, 5, 5, 7, 5, 3, 7, 6, 6, 2, 4, 3, 4, 5, 5, 3, 1, 6, 3, 6, 2, 5, 5, 4, 4, 4, 4, 7, 6, 7, 5, 4, 6, 6, 6, 4, 4, 5, 6, 3, 4, 3, 3, 5, 3, 3],
  [5, 4, 5, 5, 3, 3, 5, 2, 4, 2, 7, 6, 5, 5, 5, 5, 5, 7, 5, 5, 1, 1, 5, 1, 1, 2, 2, 2, 1, 5, 1, 5, 1, 4, 5, 6, 6, 3, 5, 4, 1, 3, 3, 7, 1, 1, 6],
  [3, 3, 3, 3, 3, 2, 3, 3, 4, 4, 5, 2, 2, 4, 7, 3, 4, 4, 3, 4, 4, 3, 4, 4, 4, 2, 1, 4, 1, 7, 4, 5, 4, 4, 6, 6, 3, 3, 5, 3, 1, 5, 2, 2, 2, 4, 2],
];
