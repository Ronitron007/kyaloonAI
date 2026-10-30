import { PROFILE_CONDITION_NEED } from '../llm/system_prompt';
import { BOUNDS } from './check';
import { AttributeCode, type ArgError, type CollectionId, type Constraint, type CriterionCode, type FindProductsArgs, type Tilt } from './schema';
import type { CategoryContext, ContextField, ResolvedRequest } from './stored';
import type { SearchProfile } from './types';
import { DAY, toCanonical, writtenUnitsOf } from './units';

export const MAX_TILT_TOTAL = 0.2;

type Checked = { ok: true; request: ResolvedRequest } | { ok: false; errors: ArgError[] };

type Index = {
  collections: CollectionId[];
  fields: Map<AttributeCode, ContextField>;
  criteria: CriterionCode[];
};

const filtersOrRanksIfAnyCollectionSays = (seen: ContextField, field: ContextField): ContextField =>
  ({ ...seen, filterable: seen.filterable || field.filterable, comparable: seen.comparable || field.comparable });

function indexContext(context: CategoryContext): Index {
  const fields = new Map<AttributeCode, ContextField>();
  for (const field of context.flatMap((entry) => entry.fields)) {
    const seen = fields.get(field.code);
    fields.set(field.code, seen === undefined ? field : filtersOrRanksIfAnyCollectionSays(seen, field));
  }
  return {
    collections: [...new Set([
      ...context.flatMap(({ collection }) => (collection.parent === undefined ? [collection.id] : [collection.id, collection.parent])),
      ...context.flatMap((entry) => entry.related.map((related) => related.id)),
    ])],
    fields,
    criteria: [...new Set(context.flatMap((entry) => entry.criteria.map((criterion) => criterion.code)))],
  };
}

const listOf = (codes: readonly string[]) => codes.join(', ');
const withArticle = (word: string) => `${/^[aeiou]/.test(word) ? 'an' : 'a'} ${word}`;
const codesWhere = (fields: Map<AttributeCode, ContextField>, flag: 'filterable' | 'comparable') =>
  listOf([...fields.values()].filter((field) => field[flag]).map((field) => field.code));

const listOr = (items: readonly string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`);

function inCanonicalUnit(constraint: Constraint, field: ContextField, at: string, errors: ArgError[]): Constraint {
  const canonical = field.unit ?? (field.kind === 'span' ? DAY : undefined);
  const value = constraint.value;
  if (canonical === undefined || (value.shape !== 'amount' && value.shape !== 'range' && value.shape !== 'span')) return constraint;
  const written = writtenUnitsOf(canonical);
  if (!written.includes(value.unit)) {
    errors.push({ path: `${at}/value/unit`, message: `"${constraint.attribute}" is in ${canonical}. Write the value in ${listOr(written)}.` });
    return constraint;
  }
  const convert = (num: number, key: string) => {
    const converted = toCanonical(num, value.unit, canonical);
    if (converted === null) errors.push({ path: `${at}/value/${key}`, message: `"${constraint.attribute}" needs a value of 0 or more.` });
    return converted ?? num;
  };
  switch (constraint.op) {
    case 'between': {
      const { low, high } = constraint.value;
      return {
        ...constraint,
        value: { shape: 'range', ...(low === undefined ? {} : { low: convert(low, 'low') }), ...(high === undefined ? {} : { high: convert(high, 'high') }), unit: canonical },
      };
    }
    case 'eq':
    case 'gte':
    case 'lte': {
      const bound = constraint.value;
      if (bound.shape !== 'amount' && bound.shape !== 'span') return constraint;
      return { ...constraint, value: { shape: bound.shape, num: convert(bound.num, 'num'), unit: canonical } };
    }
    case 'in':
    case 'contains':
      return constraint;
  }
}

function resolveConstraint(constraint: Constraint, at: string, index: Index, errors: ArgError[]): Constraint {
  const field = index.fields.get(constraint.attribute);
  const filterable = codesWhere(index.fields, 'filterable');
  if (field === undefined) {
    errors.push({ path: `${at}/attribute`, message: `"${constraint.attribute}" is not a field of the category context. Use one of these fields: ${filterable}.` });
    return constraint;
  }
  if (!field.filterable) {
    errors.push({ path: `${at}/attribute`, message: `"${constraint.attribute}" is not filterable. Use one of these fields: ${filterable}.` });
    return constraint;
  }
  const expected = BOUNDS[field.kind][constraint.op];
  if (expected === undefined) {
    const ops = Object.keys(BOUNDS[field.kind]);
    errors.push({
      path: `${at}/op`,
      message: ops.length === 0
        ? `"${constraint.attribute}" is a ${field.kind} field and takes no constraint.`
        : `Op ${constraint.op} does not apply to "${constraint.attribute}", ${withArticle(field.kind)} field. Use one of these ops: ${listOf(ops)}.`,
    });
    return constraint;
  }
  const value = constraint.value;
  if (value.shape !== expected) {
    errors.push({ path: `${at}/value/shape`, message: `"${constraint.attribute}" with op ${constraint.op} needs ${withArticle(expected)} value.` });
    return constraint;
  }
  if (value.shape === 'choice' && field.values !== undefined) {
    const allowed = field.values;
    const codes = 'codes' in value ? value.codes.map((code, i) => ({ code, path: `${at}/value/codes/${i}` })) : [{ code: value.code, path: `${at}/value/code` }];
    for (const { code, path } of codes) {
      if (!allowed.includes(code)) errors.push({ path, message: `"${code}" is not a value of "${constraint.attribute}". Use one of these values: ${listOf(allowed)}.` });
    }
  }
  return inCanonicalUnit(constraint, field, at, errors);
}

type FlagConstraint = Constraint & { op: 'eq'; value: { shape: 'flag'; on: boolean } };

function profileConstraints(profile: SearchProfile): FlagConstraint[] {
  const flag = (attribute: string, on: boolean): FlagConstraint => ({ attribute: AttributeCode.parse(attribute), op: 'eq', value: { shape: 'flag', on }, need: PROFILE_CONDITION_NEED });
  return [
    ...profile.dietary_preferences.map((diet) => flag(`diet_${diet}`, true)),
    ...profile.allergies.map((allergen) => flag(`allergen_${allergen}`, false)),
  ];
}

function withProfile(constraints: readonly Constraint[], profile: SearchProfile, errors: ArgError[]): Constraint[] {
  const added = profileConstraints(profile);
  const owned = new Map(added.map((constraint) => [constraint.attribute, constraint]));
  constraints.forEach((constraint, i) => {
    const own = owned.get(constraint.attribute);
    const agrees = constraint.op === 'eq' && constraint.value.shape === 'flag' && constraint.value.on === own?.value.on;
    if (own !== undefined && !agrees) {
      errors.push({ path: `/constraints/${i}`, message: `"${constraint.attribute}" contradicts the shopper's profile. Leave it out, or update the profile first.` });
    }
    // An agreeing constraint keeps the stronger need, so a must of the shopper never becomes the prefer of the profile.
    if (own !== undefined && agrees && constraint.need === 'must') owned.set(constraint.attribute, { ...own, need: 'must' });
  });
  return [...constraints.filter((constraint) => !owned.has(constraint.attribute)), ...added.map((constraint) => owned.get(constraint.attribute) ?? constraint)];
}

function scaleTiltsToLimit(tilts: readonly Tilt[]): Tilt[] {
  const total = tilts.reduce((sum, tilt) => sum + Math.abs(tilt.delta), 0);
  if (total <= MAX_TILT_TOTAL) return [...tilts];
  const factor = MAX_TILT_TOTAL / total;
  return tilts.map((tilt) => ({ ...tilt, delta: tilt.delta * factor }));
}

export type WeightBounds = { min: number; max: number };
type Share = { criterion: CriterionCode; share: number } & WeightBounds;

const SUM_TOLERANCE = 1e-9;
const held = (row: Share, scale: number) => Math.min(row.max, Math.max(row.min, scale * row.share));
const totalAt = (rows: readonly Share[], scale: number) => rows.reduce((sum, row) => sum + held(row, scale), 0);

// Each weight is its share times one common scale, held inside its bounds. The total only grows with the
// scale, so one scale gives a total of 1. On the segment between two breakpoints, the same rows are free,
// so that scale has an exact solution there.
function withinBounds(rows: readonly Share[]): Map<CriterionCode, number> | null {
  const breakpoints = [0, ...rows.flatMap((row) => (row.share > 0 ? [row.min / row.share, row.max / row.share] : []))].sort((a, b) => a - b);
  const end = breakpoints.findIndex((scale) => totalAt(rows, scale) >= 1 - SUM_TOLERANCE);
  const high = breakpoints[end];
  if (high === undefined || totalAt(rows, 0) > 1 + SUM_TOLERANCE) return null;
  const middle = ((breakpoints[end - 1] ?? high) + high) / 2;
  const free = rows.filter((row) => row.share > 0 && row.min < middle * row.share && middle * row.share < row.max);
  const fixed = rows.filter((row) => !free.includes(row)).reduce((sum, row) => sum + held(row, middle), 0);
  const scale = (1 - fixed) / free.reduce((sum, row) => sum + row.share, 0);
  return new Map(rows.map((row) => [row.criterion, free.includes(row) ? scale * row.share : held(row, middle)]));
}

export function applyTilts(input: {
  weights: ReadonlyMap<CriterionCode, number>;
  tilts: readonly Tilt[];
  bounds: ReadonlyMap<CriterionCode, WeightBounds>;
}): { ok: true; weights: Map<CriterionCode, number> } | { ok: false; reason: string } {
  const delta = new Map(input.tilts.map((tilt) => [tilt.criterion, tilt.delta]));
  const moved = [...input.weights].map(([criterion, weight]) => ({ criterion, weight: Math.max(0, weight + (delta.get(criterion) ?? 0)) }));
  const total = moved.reduce((sum, { weight }) => sum + weight, 0);
  const rows = moved.map(({ criterion, weight }) => ({ criterion, share: total > 0 ? weight / total : 0, ...(input.bounds.get(criterion) ?? { min: 0, max: 1 }) }));
  const invalid = rows.find((row) => !(row.min >= 0 && row.min <= row.max && row.max <= 1));
  if (invalid !== undefined) return { ok: false, reason: `The bounds of "${invalid.criterion}" need 0 ≤ min ≤ max ≤ 1.` };
  const weights = withinBounds(rows);
  return weights === null ? { ok: false, reason: 'The bounds of the criteria cannot give weights that sum to 1.' } : { ok: true, weights };
}

export function checkPlan(input: { args: FindProductsArgs; context: CategoryContext; profile: SearchProfile }): Checked {
  const { args, profile } = input;
  const index = indexContext(input.context);
  const errors: ArgError[] = [];

  if (args.collections.length === 0 && args.text === null && args.mentions.length === 0) {
    errors.push({ path: '', message: 'The plan names nothing to search. Add a collection from the category context, a text query or a mentioned product.' });
  }

  const seenCollections = new Set<CollectionId>();
  args.collections.forEach(({ id }, i) => {
    if (!index.collections.includes(id)) {
      errors.push({ path: `/collections/${i}/id`, message: `"${id}" is not in the category context. Use one of these collections: ${listOf(index.collections)}.` });
    } else if (seenCollections.has(id)) {
      errors.push({ path: `/collections/${i}/id`, message: `"${id}" is listed twice.` });
    }
    seenCollections.add(id);
  });

  const resolved = args.constraints.map((constraint, i) => resolveConstraint(constraint, `/constraints/${i}`, index, errors));
  const needOf = new Map<AttributeCode, Constraint['need']>();
  args.constraints.forEach((constraint, i) => {
    const need = needOf.get(constraint.attribute);
    if (need !== undefined && need !== constraint.need) {
      errors.push({ path: `/constraints/${i}/need`, message: `"${constraint.attribute}" has must and prefer constraints. Give one field one need.` });
    }
    needOf.set(constraint.attribute, need ?? constraint.need);
  });
  const constraints = withProfile(resolved, profile, errors);

  // A condition holds what no field holds, so its id never names a field.
  const fieldCodes = new Set<string>(index.fields.keys());
  args.conditions.forEach(({ id }, i) => {
    if (fieldCodes.has(id)) {
      errors.push({ path: `/conditions/${i}/id`, message: `"${id}" is a field of the category context. Use a constraint on that field, or give the condition another id.` });
    }
  });

  if (args.objective.kind !== 'best_fit') {
    const field = index.fields.get(args.objective.attribute);
    const comparable = codesWhere(index.fields, 'comparable');
    if (field === undefined) {
      errors.push({ path: '/objective/attribute', message: `"${args.objective.attribute}" is not a field of the category context. Use one of these fields: ${comparable}.` });
    } else if (!field.comparable) {
      errors.push({ path: '/objective/attribute', message: `"${args.objective.attribute}" is not comparable. Use one of these fields: ${comparable}.` });
    }
  }

  const tilted = new Set<CriterionCode>();
  args.tilts.forEach(({ criterion }, i) => {
    if (!index.criteria.includes(criterion)) {
      errors.push({ path: `/tilts/${i}/criterion`, message: `"${criterion}" is not a criterion of the category context. Use one of these criteria: ${listOf(index.criteria)}.` });
    } else if (tilted.has(criterion)) {
      errors.push({ path: `/tilts/${i}/criterion`, message: `"${criterion}" is tilted twice. Tilt each criterion once.` });
    }
    tilted.add(criterion);
  });

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, request: { ...args, constraints, tilts: scaleTiltsToLimit(args.tilts), populations: [...profile.populations] } };
}
