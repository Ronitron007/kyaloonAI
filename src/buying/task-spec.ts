// Node 14 Q2 `create`: the TaskSpec that ChatDO builds from a validated get_buy_targets result. Pure.
import {
  DEFAULT_TASK_LIMITS,
  TaskSpec,
  isEligibleTarget,
  maxUnitPriceInrFor,
  validateTaskSpec,
  type BuyTargets,
} from '../agent-contracts';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const MAX_TASK_TOTAL_INR = 100_000;
/** N14-D31: the room above the unit cap for fees and delivery. */
export const TASK_TOTAL_HEADROOM_INR = 500;

/** `task_` plus a ULID: 10 characters of time, then 16 random characters. */
export function mintTaskId(now: number, random: Uint8Array = crypto.getRandomValues(new Uint8Array(16))): string {
  let time = '';
  let rest = now;
  for (let i = 0; i < 10; i += 1) {
    time = CROCKFORD.charAt(rest % 32) + time;
    rest = Math.floor(rest / 32);
  }
  const tail = [...random.slice(0, 16)].map((byte) => CROCKFORD.charAt(byte % 32)).join('');
  return `task_${time}${tail}`;
}

/** N14-D31: `min(100000, ceil(max_unit_price_inr * quantity) + 500)`. */
export function maxTotalInrFor(max_unit_price_inr: number, quantity: number): number {
  return Math.min(MAX_TASK_TOTAL_INR, Math.ceil(max_unit_price_inr * quantity) + TASK_TOTAL_HEADROOM_INR);
}

/**
 * The eligible targets in their stored order, with the fixed caps. BuyTargets and validateTaskSpec
 * both require that order to be lowest price first. Null when no target is eligible or the spec fails I08/I09.
 */
export function buildTaskSpec(targets: BuyTargets, quantity: number, task_id: string, now: number): TaskSpec | null {
  const eligible = targets.targets.filter(isEligibleTarget);
  const first = eligible[0];
  if (first === undefined) return null;
  const max_unit_price_inr = maxUnitPriceInrFor(first.expectedPriceInr);
  const parsed = TaskSpec.safeParse({
    task_id,
    created_at: new Date(now).toISOString(),
    identity: targets.identity,
    targets: eligible,
    caps: { quantity, max_unit_price_inr, max_total_inr: maxTotalInrFor(max_unit_price_inr, quantity), ...DEFAULT_TASK_LIMITS },
  });
  if (!parsed.success || validateTaskSpec(parsed.data).length > 0) return null;
  return parsed.data;
}
