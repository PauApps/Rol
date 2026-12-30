import { randomUUID } from 'node:crypto';
import { characterRevisions } from '@/db/schema';
import type { AppDatabase } from '@/db/types';
import type {
  Dnd5e2014SheetData,
  NormalizedCharacterFieldPermissions,
} from '@/domain/systems/dnd5e-2014';

export type CharacterRevisionOperation =
  | 'character.base_created'
  | 'character.copied_from_campaign'
  | 'character.updated'
  | 'character.leveled_up'
  | 'character.owner_changed'
  | 'character.short_rest'
  | 'character.long_rest'
  | 'character.custom_field_created'
  | 'character.custom_field_updated'
  | 'character.custom_field_deleted';

export const REVISION_OPERATION_PATH = '$operation';

export interface CharacterRevisionStateSnapshot {
  name: string;
  memberId: string | null;
  sheetData: Dnd5e2014SheetData;
  customFields: Record<string, unknown>;
  fieldPermissions: NormalizedCharacterFieldPermissions;
  gmNotes: string;
}

export interface CharacterFieldDiff {
  fieldPath: string;
  previousValue: unknown;
  newValue: unknown;
}

export interface RevisionOperationAnchor {
  batchId: string;
  operation: CharacterRevisionOperation;
  changedFields: string[];
  [key: string]: unknown;
}

export interface GroupedCharacterRevisionBatch {
  batchId: string;
  operation: CharacterRevisionOperation | 'character.updated';
  createdAt: Date;
  changedByUserId: string | null;
  changedByMemberId: string | null;
  reason: string | null;
  sessionRef: string | null;
  changedFields: string[];
  metadata: Record<string, unknown>;
  diffs: CharacterFieldDiff[];
}

const SHEET_WHOLE_SECTION_KEYS = new Set<string>([
  'attacks',
  'inventory',
  'traitsAndFeatures',
  'spells',
  'spellSlotsUsed',
  'spellSlotOverrides',
  'resourceUsage',
  'customResources',
]);

const SHEET_OBJECT_SECTION_KEYS = [
  'generalInfo',
  'raceAndClass',
  'abilities',
  'savingThrows',
  'skills',
  'proficiencies',
  'hitPoints',
  'armorClass',
  'initiative',
  'speed',
  'attunement',
  'currency',
  'spellcasting',
  'progression',
  'background',
] as const;

function cloneJson<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Deterministic deep JSON equality with order-independent plain-object key comparison.
 */
export function canonicalJsonEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!canonicalJsonEquals(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
    if (!canonicalJsonEquals(objA[key], objB[key])) return false;
  }
  return true;
}

/**
 * Computes minimal, disjoint field-level diffs between two normalized character snapshots.
 * Untouched fields (including untouched `gmNotes` and `gm_only` custom fields) are omitted.
 */
export function computeCharacterStateDiffs(
  before: CharacterRevisionStateSnapshot,
  after: CharacterRevisionStateSnapshot
): CharacterFieldDiff[] {
  const diffs: CharacterFieldDiff[] = [];

  if (!canonicalJsonEquals(before.name, after.name)) {
    diffs.push({
      fieldPath: 'name',
      previousValue: before.name,
      newValue: after.name,
    });
  }

  if (!canonicalJsonEquals(before.memberId, after.memberId)) {
    diffs.push({
      fieldPath: 'memberId',
      previousValue: before.memberId,
      newValue: after.memberId,
    });
  }

  if (!canonicalJsonEquals(before.fieldPermissions, after.fieldPermissions)) {
    diffs.push({
      fieldPath: 'fieldPermissions',
      previousValue: cloneJson(before.fieldPermissions),
      newValue: cloneJson(after.fieldPermissions),
    });
  }

  if (!canonicalJsonEquals(before.gmNotes, after.gmNotes)) {
    diffs.push({
      fieldPath: 'gmNotes',
      previousValue: before.gmNotes,
      newValue: after.gmNotes,
    });
  }

  const customKeys = new Set([
    ...Object.keys(before.customFields ?? {}),
    ...Object.keys(after.customFields ?? {}),
  ]);
  for (const key of Array.from(customKeys).sort()) {
    const prevVal = Object.prototype.hasOwnProperty.call(before.customFields, key)
      ? before.customFields[key]
      : null;
    const nextVal = Object.prototype.hasOwnProperty.call(after.customFields, key)
      ? after.customFields[key]
      : null;
    if (!canonicalJsonEquals(prevVal, nextVal)) {
      diffs.push({
        fieldPath: `customFields.${key}`,
        previousValue: cloneJson(prevVal),
        newValue: cloneJson(nextVal),
      });
    }
  }

  const beforeSheet = before.sheetData as Record<string, unknown>;
  const afterSheet = after.sheetData as Record<string, unknown>;

  for (const sectionKey of SHEET_OBJECT_SECTION_KEYS) {
    const prevSec = isPlainObject(beforeSheet[sectionKey])
      ? (beforeSheet[sectionKey] as Record<string, unknown>)
      : {};
    const nextSec = isPlainObject(afterSheet[sectionKey])
      ? (afterSheet[sectionKey] as Record<string, unknown>)
      : {};
    const subKeys = new Set([...Object.keys(prevSec), ...Object.keys(nextSec)]);
    for (const subKey of Array.from(subKeys).sort()) {
      const prevVal = Object.prototype.hasOwnProperty.call(prevSec, subKey)
        ? (prevSec[subKey] ?? null)
        : null;
      const nextVal = Object.prototype.hasOwnProperty.call(nextSec, subKey)
        ? (nextSec[subKey] ?? null)
        : null;
      if (!canonicalJsonEquals(prevVal, nextVal)) {
        diffs.push({
          fieldPath: `${sectionKey}.${subKey}`,
          previousValue: cloneJson(prevVal),
          newValue: cloneJson(nextVal),
        });
      }
    }
  }

  for (const sectionKey of SHEET_WHOLE_SECTION_KEYS) {
    const prevVal = beforeSheet[sectionKey];
    const nextVal = afterSheet[sectionKey];
    if (!canonicalJsonEquals(prevVal, nextVal)) {
      diffs.push({
        fieldPath: sectionKey,
        previousValue: cloneJson(prevVal),
        newValue: cloneJson(nextVal),
      });
    }
  }

  return diffs;
}

/**
 * Builds the initial creation/copy revision diffs representing the full starting state.
 */
export function buildInitialCharacterDiffs(
  initial: CharacterRevisionStateSnapshot
): CharacterFieldDiff[] {
  const diffs: CharacterFieldDiff[] = [
    { fieldPath: 'name', previousValue: null, newValue: initial.name },
  ];

  if (initial.memberId !== null) {
    diffs.push({ fieldPath: 'memberId', previousValue: null, newValue: initial.memberId });
  }

  diffs.push({
    fieldPath: 'sheetData',
    previousValue: null,
    newValue: cloneJson(initial.sheetData),
  });

  diffs.push({
    fieldPath: 'fieldPermissions',
    previousValue: null,
    newValue: cloneJson(initial.fieldPermissions),
  });

  for (const key of Object.keys(initial.customFields ?? {}).sort()) {
    diffs.push({
      fieldPath: `customFields.${key}`,
      previousValue: null,
      newValue: cloneJson(initial.customFields[key]),
    });
  }

  if (initial.gmNotes.length > 0) {
    diffs.push({
      fieldPath: 'gmNotes',
      previousValue: null,
      newValue: initial.gmNotes,
    });
  }

  return diffs;
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Persists a grouped batch of character field diffs plus a lightweight `$operation` anchor
 * row inside the caller's database transaction, sharing the exact same `createdAt` timestamp.
 * Skips writing noisy empty batches when `diffs.length === 0`.
 */
export async function recordCharacterRevisionBatch(
  tx: AppDatabase,
  params: {
    batchId?: string;
    characterId: string;
    campaignId: string;
    changedByUserId: string | null;
    changedByMemberId: string | null;
    operation: CharacterRevisionOperation;
    diffs: CharacterFieldDiff[];
    reason?: string | null;
    sessionRef?: string | null;
    createdAt: Date;
    metadata?: Record<string, unknown>;
  }
): Promise<{ batchId: string; recordedCount: number; changedFields: string[] }> {
  const batchId = params.batchId ?? randomUUID();
  if (params.diffs.length === 0) {
    return { batchId, recordedCount: 0, changedFields: [] };
  }

  const reason = normalizeOptionalText(params.reason);
  const sessionRef = normalizeOptionalText(params.sessionRef);
  const changedFields = params.diffs.map((d) => d.fieldPath);

  const anchorPayload: RevisionOperationAnchor = {
    batchId,
    operation: params.operation,
    changedFields,
    ...(params.metadata ?? {}),
  };

  const rows: Array<typeof characterRevisions.$inferInsert> = [
    ...params.diffs.map((diff) => ({
      characterId: params.characterId,
      campaignId: params.campaignId,
      changedByUserId: params.changedByUserId,
      changedByMemberId: params.changedByMemberId,
      fieldPath: diff.fieldPath,
      previousValue: cloneJson(diff.previousValue),
      newValue: cloneJson(diff.newValue),
      reason,
      sessionRef,
      createdAt: params.createdAt,
    })),
    {
      characterId: params.characterId,
      campaignId: params.campaignId,
      changedByUserId: params.changedByUserId,
      changedByMemberId: params.changedByMemberId,
      fieldPath: REVISION_OPERATION_PATH,
      previousValue: null,
      newValue: cloneJson(anchorPayload),
      reason,
      sessionRef,
      createdAt: params.createdAt,
    },
  ];

  await tx.insert(characterRevisions).values(rows);

  return {
    batchId,
    recordedCount: params.diffs.length,
    changedFields,
  };
}

/**
 * Groups raw `character_revisions` rows into chronologically ordered operation batches.
 * Reuses the `$operation` anchor when present (falling back to `createdAt` timestamp grouping).
 */
export function groupCharacterRevisionBatches(
  rows: ReadonlyArray<typeof characterRevisions.$inferSelect>
): GroupedCharacterRevisionBatch[] {
  const byTime = new Map<string, Array<typeof characterRevisions.$inferSelect>>();
  for (const row of rows) {
    const key = `${row.characterId}:${row.createdAt.getTime()}`;
    const list = byTime.get(key);
    if (list) {
      list.push(row);
    } else {
      byTime.set(key, [row]);
    }
  }

  const batches: GroupedCharacterRevisionBatch[] = [];
  for (const [, groupRows] of byTime.entries()) {
    const anchorRow = groupRows.find((r) => r.fieldPath === REVISION_OPERATION_PATH);
    const diffRows = groupRows.filter((r) => r.fieldPath !== REVISION_OPERATION_PATH);
    const sample = anchorRow ?? groupRows[0];
    const anchorData =
      anchorRow && isPlainObject(anchorRow.newValue)
        ? (anchorRow.newValue as Record<string, unknown>)
        : {};

    const batchId =
      typeof anchorData.batchId === 'string' && anchorData.batchId.trim() !== ''
        ? anchorData.batchId
        : `ts-${sample.createdAt.getTime()}`;
    const operation =
      typeof anchorData.operation === 'string'
        ? (anchorData.operation as CharacterRevisionOperation)
        : 'character.updated';

    const metadata: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(anchorData)) {
      if (k === 'batchId' || k === 'operation' || k === 'changedFields') continue;
      metadata[k] = cloneJson(v);
    }

    const diffs: CharacterFieldDiff[] = diffRows.map((r) => ({
      fieldPath: r.fieldPath,
      previousValue: cloneJson(r.previousValue),
      newValue: cloneJson(r.newValue),
    }));

    batches.push({
      batchId,
      operation,
      createdAt: sample.createdAt,
      changedByUserId: sample.changedByUserId,
      changedByMemberId: sample.changedByMemberId,
      reason: sample.reason,
      sessionRef: sample.sessionRef,
      changedFields: diffs.map((d) => d.fieldPath),
      metadata,
      diffs,
    });
  }

  batches.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return batches;
}

function applyRevisionFieldValue(
  state: CharacterRevisionStateSnapshot,
  fieldPath: string,
  value: unknown
): void {
  if (fieldPath === 'name') {
    if (typeof value === 'string') {
      state.name = value;
    }
    return;
  }
  if (fieldPath === 'memberId') {
    state.memberId = typeof value === 'string' ? value : null;
    return;
  }
  if (fieldPath === 'fieldPermissions') {
    if (isPlainObject(value)) {
      state.fieldPermissions = cloneJson(value) as NormalizedCharacterFieldPermissions;
    }
    return;
  }
  if (fieldPath === 'gmNotes') {
    state.gmNotes = typeof value === 'string' ? value : '';
    return;
  }
  if (fieldPath === 'sheetData') {
    if (isPlainObject(value)) {
      state.sheetData = cloneJson(value) as Dnd5e2014SheetData;
    }
    return;
  }
  if (fieldPath.startsWith('customFields.')) {
    const key = fieldPath.slice('customFields.'.length);
    if (!key) return;
    if (value === null || value === undefined) {
      delete state.customFields[key];
    } else {
      state.customFields[key] = cloneJson(value);
    }
    return;
  }

  const sheet = state.sheetData as Record<string, unknown>;
  const dotIdx = fieldPath.indexOf('.');
  if (dotIdx === -1) {
    sheet[fieldPath] = cloneJson(value);
    return;
  }

  const section = fieldPath.slice(0, dotIdx);
  const subKey = fieldPath.slice(dotIdx + 1);
  if (!isPlainObject(sheet[section])) {
    sheet[section] = {};
  }
  (sheet[section] as Record<string, unknown>)[subKey] = cloneJson(value);
}

/**
 * Pure deterministic state reconstruction helper for Phase 4A tests and Phase 4B restore.
 * - When `currentState` is supplied, walks backward from the latest batch applying `previousValue`.
 * - When `currentState` is omitted, walks forward from an initial creation/copy batch applying `newValue`.
 */
export function reconstructCharacterStateFromRevisions(params: {
  currentState?: CharacterRevisionStateSnapshot;
  rows: ReadonlyArray<typeof characterRevisions.$inferSelect>;
  targetBatchId: string;
  position?: 'after' | 'before';
}): CharacterRevisionStateSnapshot {
  const batches = groupCharacterRevisionBatches(params.rows);
  const targetIdx = batches.findIndex((b) => b.batchId === params.targetBatchId);
  if (targetIdx === -1) {
    throw new Error(`Revision batch not found: ${params.targetBatchId}`);
  }
  const position = params.position ?? 'after';

  if (params.currentState) {
    const state = cloneJson(params.currentState);
    const stopExclusive = position === 'after' ? targetIdx : targetIdx - 1;
    for (let i = batches.length - 1; i > stopExclusive; i--) {
      for (const diff of batches[i].diffs) {
        applyRevisionFieldValue(state, diff.fieldPath, diff.previousValue);
      }
    }
    return state;
  }

  const first = batches[0];
  if (
    first.operation !== 'character.base_created' &&
    first.operation !== 'character.copied_from_campaign'
  ) {
    throw new Error('Forward reconstruction requires an initial creation or copy revision batch.');
  }

  const state: CharacterRevisionStateSnapshot = {
    name: '',
    memberId: null,
    sheetData: {} as Dnd5e2014SheetData,
    customFields: {},
    fieldPermissions: {
      playerEditableFields: [],
      gmOnlyFields: [],
      authorizedOverrideFields: [],
    },
    gmNotes: '',
  };

  const endInclusive = position === 'after' ? targetIdx : targetIdx - 1;
  for (let i = 0; i <= endInclusive; i++) {
    for (const diff of batches[i].diffs) {
      applyRevisionFieldValue(state, diff.fieldPath, diff.newValue);
    }
  }
  return state;
}
