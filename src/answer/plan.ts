import { BOUNDS } from './check';
import { AttributeCode, type ArgError, type CollectionId, type Constraint, type CriterionCode, type FindProductsArgs, type Tilt } from './schema';
import type { CategoryContext, ContextField, ResolvedRequest, SearchProfile } from './types';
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
    collections: [...new Set([...context.map((entry) => entry.collection.id), ...context.flatMap((entry) => entry.related.map((related) => related.id))])],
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
  const flag = (attribute: string, on: boolean): FlagConstraint => ({ attribute: AttributeCode.parse(attribute), op: 'eq', value: { shape: 'flag', on }, need: 'must' });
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
  });
  return [...constraints.filter((constraint) => !owned.has(constraint.attribute)), ...added];
}

function scaleTiltsToLimit(tilts: readonly Tilt[]): Tilt[] {
  const total = tilts.reduce((sum, tilt) => sum + Math.abs(tilt.delta), 0);
  if (total <= MAX_TILT_TOTAL) return [...tilts];
  const factor = MAX_TILT_TOTAL / total;
  return tilts.map((tilt) => ({ ...tilt, delta: tilt.delta * factor }));
}

export function applyTilts(weights: ReadonlyMap<CriterionCode, number>, tilts: readonly Tilt[]): Map<CriterionCode, number> {
  const delta = new Map(tilts.map((tilt) => [tilt.criterion, tilt.delta]));
  const moved = [...weights].map(([criterion, weight]) => [criterion, Math.max(0, weight + (delta.get(criterion) ?? 0))] as const);
  const total = moved.reduce((sum, [, weight]) => sum + weight, 0);
  return new Map(moved.map(([criterion, weight]) => [criterion, total > 0 ? weight / total : 0]));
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
