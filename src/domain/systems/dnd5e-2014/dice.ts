import { badRequest, forbidden } from '@/domain/errors';

export type RollMode = 'advantage' | 'normal' | 'disadvantage';

export const SUPPORTED_VIRTUAL_DICE_SIDES = [4, 6, 8, 10, 12, 20] as const;
export type VirtualDieSides = (typeof SUPPORTED_VIRTUAL_DICE_SIDES)[number];

/**
 * Type of d20 roll under D&D 5e (2014) rules.
 * Critical hits (natural 20) and automatic misses (natural 1) apply ONLY to 'attack' rolls
 * (PHB 2014 p. 194), never to ability checks, skill checks, initiative, or saving throws.
 */
export type D20RollCheckType = 'ability' | 'skill' | 'saving_throw' | 'attack' | 'initiative';

export interface ResolveRollModeInput {
  explicitMode?: RollMode;
  advantageSources?: number;
  disadvantageSources?: number;
}

/**
 * Resolves D&D 5e (2014) advantage/disadvantage state.
 * Per PHB 2014 p. 173, ANY combination of advantage and disadvantage cancels out to 'normal'.
 */
export function resolveRollMode(input: ResolveRollModeInput): RollMode {
  const hasAdvantage =
    input.explicitMode === 'advantage' || (input.advantageSources ?? 0) > 0;
  const hasDisadvantage =
    input.explicitMode === 'disadvantage' || (input.disadvantageSources ?? 0) > 0;

  if (hasAdvantage && hasDisadvantage) {
    return 'normal';
  }
  if (hasAdvantage) {
    return 'advantage';
  }
  if (hasDisadvantage) {
    return 'disadvantage';
  }
  return 'normal';
}

export interface D20RollInput {
  modifier: number;
  checkType?: D20RollCheckType;
  mode?: RollMode;
  advantageSources?: number;
  disadvantageSources?: number;
  rng?: () => number;
}

export interface D20RollResult {
  checkType: D20RollCheckType;
  mode: RollMode;
  dice: number[];
  keptDie: number;
  discardedDie: number | null;
  modifier: number;
  total: number;
  isNatural20: boolean;
  isNatural1: boolean;
  isCriticalHit: boolean;
  isCriticalMiss: boolean;
}

function rollSingleD20(rng: () => number): number {
  const raw = Math.floor(rng() * 20) + 1;
  return Math.min(20, Math.max(1, raw));
}

/**
 * Executes a D&D 5e (2014) d20 check with modifier and advantage/disadvantage.
 * Per PHB 2014 p. 173 & p. 194, natural 20 and natural 1 trigger automatic critical hit / miss
 * ONLY when `checkType === 'attack'`, never on ability checks, skills, or saving throws.
 */
export function rollD20Check(input: D20RollInput): D20RollResult {
  const rng = input.rng ?? Math.random;
  const checkType: D20RollCheckType = input.checkType ?? 'ability';
  const isAttack = checkType === 'attack';
  const mode = resolveRollMode({
    explicitMode: input.mode,
    advantageSources: input.advantageSources,
    disadvantageSources: input.disadvantageSources,
  });

  if (mode === 'normal') {
    const d1 = rollSingleD20(rng);
    return {
      checkType,
      mode,
      dice: [d1],
      keptDie: d1,
      discardedDie: null,
      modifier: input.modifier,
      total: d1 + input.modifier,
      isNatural20: d1 === 20,
      isNatural1: d1 === 1,
      isCriticalHit: isAttack && d1 === 20,
      isCriticalMiss: isAttack && d1 === 1,
    };
  }

  const d1 = rollSingleD20(rng);
  const d2 = rollSingleD20(rng);
  const keptDie = mode === 'advantage' ? Math.max(d1, d2) : Math.min(d1, d2);
  const discardedDie = mode === 'advantage' ? Math.min(d1, d2) : Math.max(d1, d2);

  return {
    checkType,
    mode,
    dice: [d1, d2],
    keptDie,
    discardedDie,
    modifier: input.modifier,
    total: keptDie + input.modifier,
    isNatural20: keptDie === 20,
    isNatural1: keptDie === 1,
    isCriticalHit: isAttack && keptDie === 20,
    isCriticalMiss: isAttack && keptDie === 1,
  };
}

export interface ExecuteVirtualRollInput {
  virtualDiceEnabled: boolean;
  modifier: number;
  checkType?: D20RollCheckType;
  storedMode?: RollMode;
  advantageSources?: number;
  disadvantageSources?: number;
  rng?: () => number;
}

/**
 * Executes an interactive virtual roll ONLY when `campaign.virtualDiceEnabled` is true.
 * Combines the character's per-skill/save stored preference with situational sources
 * under strict D&D 5e (2014) mutual cancellation rules.
 */
export function executeVirtualD20Check(input: ExecuteVirtualRollInput): D20RollResult {
  if (!input.virtualDiceEnabled) {
    throw forbidden(
      'VIRTUAL_DICE_DISABLED',
      'El dau virtual està desactivat en aquesta campanya. Utilitza daus físics.'
    );
  }

  return rollD20Check({
    modifier: input.modifier,
    checkType: input.checkType,
    mode: input.storedMode,
    advantageSources: input.advantageSources,
    disadvantageSources: input.disadvantageSources,
    rng: input.rng,
  });
}

export interface VirtualDiceRollInput {
  virtualDiceEnabled: boolean;
  dieSides: VirtualDieSides;
  count?: number;
  modifier?: number;
  mode?: RollMode;
  checkType?: D20RollCheckType;
  advantageSources?: number;
  disadvantageSources?: number;
  rng?: () => number;
}

export interface VirtualDiceRollResult {
  dieSides: VirtualDieSides;
  count: number;
  checkType: D20RollCheckType | null;
  mode: RollMode;
  dice: number[];
  keptDie: number | null;
  discardedDie: number | null;
  modifier: number;
  total: number;
  isNatural20: boolean;
  isNatural1: boolean;
  isCriticalHit: boolean;
  isCriticalMiss: boolean;
}

function rollSingleDie(sides: number, rng: () => number): number {
  const raw = Math.floor(rng() * sides) + 1;
  return Math.min(sides, Math.max(1, raw));
}

/**
 * Executes an interactive virtual dice roll (d4, d6, d8, d10, d12, d20) strictly when
 * `campaign.virtualDiceEnabled` is true.
 * - Advantage / disadvantage apply ONLY to single d20 rolls (`dieSides === 20 && count === 1`).
 * - Critical hit / miss apply ONLY to single d20 attack rolls (`checkType === 'attack'`).
 * - Never mutates any character sheet data.
 */
export function executeVirtualDiceRoll(input: VirtualDiceRollInput): VirtualDiceRollResult {
  if (!input.virtualDiceEnabled) {
    throw forbidden(
      'VIRTUAL_DICE_DISABLED',
      'El dau virtual està desactivat en aquesta campanya. Utilitza daus físics.'
    );
  }

  if (!(SUPPORTED_VIRTUAL_DICE_SIDES as readonly number[]).includes(input.dieSides)) {
    throw badRequest(
      'INVALID_DIE_SIDES',
      'Només es permeten tirades de d4, d6, d8, d10, d12 o d20.'
    );
  }

  const count = input.count ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 20) {
    throw badRequest(
      'INVALID_DICE_COUNT',
      'El nombre de daus ha de ser un enter entre 1 i 20.'
    );
  }

  const modifier = input.modifier ?? 0;
  if (!Number.isInteger(modifier) || modifier < -100 || modifier > 100) {
    throw badRequest(
      'INVALID_DICE_MODIFIER',
      'El modificador ha de ser un enter entre -100 i +100.'
    );
  }

  const requestedMode: RollMode = input.mode ?? 'normal';
  if (
    (requestedMode !== 'normal' ||
      (input.advantageSources ?? 0) > 0 ||
      (input.disadvantageSources ?? 0) > 0) &&
    (input.dieSides !== 20 || count !== 1)
  ) {
    throw badRequest(
      'ADVANTAGE_ONLY_FOR_SINGLE_D20',
      'L’avantatge i el desavantatge només s’apliquen a tirades d’1d20.'
    );
  }

  if (input.dieSides === 20 && count === 1) {
    const d20 = rollD20Check({
      modifier,
      checkType: input.checkType ?? 'ability',
      mode: requestedMode,
      advantageSources: input.advantageSources,
      disadvantageSources: input.disadvantageSources,
      rng: input.rng,
    });
    return {
      dieSides: 20,
      count: 1,
      checkType: d20.checkType,
      mode: d20.mode,
      dice: d20.dice,
      keptDie: d20.keptDie,
      discardedDie: d20.discardedDie,
      modifier: d20.modifier,
      total: d20.total,
      isNatural20: d20.isNatural20,
      isNatural1: d20.isNatural1,
      isCriticalHit: d20.isCriticalHit,
      isCriticalMiss: d20.isCriticalMiss,
    };
  }

  const rng = input.rng ?? Math.random;
  const dice: number[] = [];
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const rolled = rollSingleDie(input.dieSides, rng);
    dice.push(rolled);
    sum += rolled;
  }

  return {
    dieSides: input.dieSides,
    count,
    checkType: null,
    mode: 'normal',
    dice,
    keptDie: null,
    discardedDie: null,
    modifier,
    total: sum + modifier,
    isNatural20: false,
    isNatural1: false,
    isCriticalHit: false,
    isCriticalMiss: false,
  };
}
