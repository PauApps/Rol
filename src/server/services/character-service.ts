import { randomInt, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { campaignMembers, characterRevisions, characters, users } from '@/db/schema';
import type { AppDatabase } from '@/db/types';
import { normalizeCampaignCreationConfig } from '@/domain/campaigns/creation-config';
import { badRequest, conflict, forbidden, notFound } from '@/domain/errors';
import {
  DEFAULT_PLAYER_EDITABLE_FIELDS,
  PROTECTED_OFFICIAL_CALCULATION_PATHS,
  buildEmptySheetFromPatch,
  buildLongRestPatch,
  buildSelectiveCharacterCopyPatch,
  buildShortRestPatch,
  calculateTotalLevel,
  canPlayerEditCustomField,
  computeDnd5e2014Sheet,
  dnd5e2014SheetPatchSchema,
  dnd5e2014SheetSchema,
  evaluateLevelUpEligibility,
  evaluatePlayerFieldAccess,
  executeVirtualDiceRoll,
  extractProtectedPathsFromCreationPatch,
  extractTouchedPathsFromSheetPatch,
  isStructuredCustomField,
  mergeDnd5e2014SheetPatch,
  normalizeDnd5e2014Sheet,
  normalizeFieldPermissions,
  resolvePlayerPermissionsForMethod,
  sanitizeCustomFieldsForViewer,
  validateCharacterAgainstCampaignConfig,
  validateCustomFieldKey,
  validateCustomFieldValueForType,
  validateMulticlassPrerequisites,
  type CharacterFieldPermissions,
  type CharacterRestRequestInput,
  type CopyCharacterRequestInput,
  type CustomFieldCreateInput,
  type CustomFieldUpdateInput,
  type Dnd5e2014SheetData,
  type Dnd5e2014SheetPatchInput,
  type Dnd5e2014SheetPatchOutput,
  type NormalizedCharacterFieldPermissions,
  type RestoreCharacterRevisionRequestInput,
  type StructuredCustomFieldEntry,
  type VirtualDiceRollRequestInput,
} from '@/domain/systems/dnd5e-2014';
import { getGameSystem } from '@/domain/systems/registry';
import { assertCampaignAccess, type CampaignAccessResult } from '../auth/policies';
import type { AuthContext } from '../auth/session';
import { claimAbilityRollInTx } from './ability-roll-service';
import { recordAuditLog } from './audit-service';
import {
  buildInitialCharacterDiffs,
  computeCharacterStateDiffs,
  formatRevisionFieldLabelCa,
  formatRevisionOperationLabelCa,
  groupCharacterRevisionBatches,
  reconstructCharacterStateFromRevisions,
  recordCharacterRevisionBatch,
  type CharacterRevisionOperation,
  type CharacterRevisionStateSnapshot,
} from './character-revision-service';
import { ensureRegisteredCampaignMembership } from './player-invitation-service';

function resolveCampaignActorIds(
  ctx: AuthContext | null,
  access: CampaignAccessResult
): { userId: string | null; memberId: string | null } {
  if (!ctx) return { userId: null, memberId: null };
  if (ctx.kind === 'guest') {
    return { userId: null, memberId: access.member?.id ?? ctx.member.id };
  }
  return {
    userId: ctx.user.id,
    memberId: access.accessRole === 'gm' ? null : (access.member?.id ?? null),
  };
}

export {
  DEFAULT_PLAYER_EDITABLE_FIELDS,
  PROTECTED_OFFICIAL_CALCULATION_PATHS,
  normalizeFieldPermissions,
  type CharacterFieldPermissions,
  type NormalizedCharacterFieldPermissions,
};

export const SUPPORTED_BASE_SHEET_FIELD_PATHS = [
  'generalInfo.appearanceNotes',
  'background.backstory',
] as const;

export type SupportedBaseSheetFieldPath = (typeof SUPPORTED_BASE_SHEET_FIELD_PATHS)[number];

export interface CreateCharacterInput {
  name: string;
  memberId?: string | null;
  overrideLimit?: boolean;
  sheetData?: Dnd5e2014SheetPatchInput;
  customFields?: Record<string, unknown>;
  gmNotes?: string;
  fieldPermissions?: CharacterFieldPermissions;
  reason?: string;
  sessionRef?: string;
}

export interface UpdateCharacterBaseInput {
  name?: string;
  sheetFields?: Partial<Record<SupportedBaseSheetFieldPath, string>>;
  sheetPatch?: Dnd5e2014SheetPatchInput;
  customFields?: Record<string, unknown>;
  gmNotes?: string;
  fieldPermissions?: CharacterFieldPermissions;
  memberId?: string | null;
  expectedCurrentLevel?: number;
  expectedUpdatedAt?: string;
  reason?: string;
  sessionRef?: string;
}

function cloneJsonObject<T extends Record<string, unknown>>(obj: T): T {
  return JSON.parse(JSON.stringify(obj ?? {})) as T;
}

/**
 * Compares a DB `updated_at` timestamp (JS Date, millisecond precision) against the
 * client-supplied `expectedUpdatedAt` ISO string. Rejects malformed timestamps cleanly.
 */
function matchesExpectedUpdatedAt(dbDate: Date, expectedIso: string): boolean {
  const expectedMs = Date.parse(expectedIso);
  if (!Number.isFinite(expectedMs)) {
    throw badRequest(
      'INVALID_EXPECTED_UPDATED_AT',
      'El marcador temporal del personatge no és vàlid.'
    );
  }
  return dbDate.getTime() === expectedMs;
}

/**
 * Compares PostgreSQL `characters.updated_at` against a JS `Date` truncated to
 * milliseconds. PostgreSQL `DEFAULT now()` stores microsecond precision (e.g. `.123456Z`),
 * whereas `node-pg` / JS `Date` truncates sub-millisecond digits (`.123Z`). Using
 * `date_trunc('milliseconds', ...)` avoids false-positive `409` conflicts while keeping
 * full optimistic-concurrency protection (every write advances `updated_at` by >= 1 ms).
 */
function matchesCurrentUpdatedAtSql(existingUpdatedAt: Date) {
  const existingIso = existingUpdatedAt.toISOString();
  return sql`date_trunc('milliseconds', ${characters.updatedAt}) = date_trunc('milliseconds', ${existingIso}::timestamptz)`;
}

function deleteNestedDottedPath(target: Record<string, unknown>, dottedPath: string): void {
  const segments = dottedPath.split('.').filter(Boolean);
  if (segments.length === 0) return;

  let current: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const next = current[segments[i]];
    if (!next || typeof next !== 'object' || Array.isArray(next)) {
      return;
    }
    current = next as Record<string, unknown>;
  }
  delete current[segments[segments.length - 1]];
}

export function stripGmOnlyFields(
  sheetData: Record<string, unknown>,
  customFields: Record<string, unknown>,
  gmOnlyFields: string[]
): {
  sheetData: Record<string, unknown>;
  customFields: Record<string, unknown>;
} {
  const clonedSheet = cloneJsonObject(sheetData);
  const clonedCustom = cloneJsonObject(customFields);

  for (const fieldPath of gmOnlyFields) {
    if (fieldPath === 'customFields') {
      for (const key of Object.keys(clonedCustom)) {
        delete clonedCustom[key];
      }
      continue;
    }
    if (fieldPath.startsWith('customFields.')) {
      deleteNestedDottedPath(clonedCustom, fieldPath.slice('customFields.'.length));
      continue;
    }
    deleteNestedDottedPath(clonedSheet, fieldPath);
  }

  return {
    sheetData: clonedSheet,
    customFields: clonedCustom,
  };
}

function sanitizeCustomFieldsPatch(raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (!raw) return result;
  for (const [key, value] of Object.entries(raw)) {
    const cleanKey = key.trim();
    if (!cleanKey || value === null || value === undefined) continue;
    result[cleanKey] = value;
  }
  return result;
}

function assertPlayerPreparedSpellLimits(sheet: Dnd5e2014SheetData, isGm: boolean): void {
  if (isGm) return;
  const snapshot = computeDnd5e2014Sheet(sheet);
  const exceededSource = snapshot.spellcasting?.sources.find(
    (src) => src.exceedsPreparedLimit
  );
  if (exceededSource) {
    throw badRequest(
      'SPELL_PREPARED_LIMIT_EXCEEDED',
      `Has preparat ${exceededSource.preparedCount} conjurs de ${exceededSource.classLabelCa}, però el màxim oficial actual és ${exceededSource.preparedLimit}.`
    );
  }
}

/**
 * Lists ALL characters belonging to the campaign.
 * - Both GM and active players/guests of the campaign can inspect the party's characters.
 * - Strict campaign isolation applies via `assertCampaignAccess`.
 * - GM-private notes and GM-only permission configuration are omitted for non-GM actors.
 */
export async function listCampaignCharacters(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);

  const rows = await db
    .select({
      id: characters.id,
      campaignId: characters.campaignId,
      memberId: characters.memberId,
      ownerDisplayName: campaignMembers.displayName,
      systemId: characters.systemId,
      name: characters.name,
      schemaVersion: characters.schemaVersion,
      gmNotes: characters.gmNotes,
      fieldPermissions: characters.fieldPermissions,
      createdAt: characters.createdAt,
      updatedAt: characters.updatedAt,
    })
    .from(characters)
    .leftJoin(campaignMembers, eq(characters.memberId, campaignMembers.id))
    .where(eq(characters.campaignId, access.campaign.id))
    .orderBy(desc(characters.createdAt));

  if (access.accessRole === 'gm') {
    return rows.map((row) => ({
      id: row.id,
      campaignId: row.campaignId,
      memberId: row.memberId,
      ownerDisplayName: row.ownerDisplayName ?? null,
      systemId: row.systemId,
      name: row.name,
      schemaVersion: row.schemaVersion,
      isMine: false,
      canEdit: true,
      gmNotes: row.gmNotes,
      fieldPermissions: normalizeFieldPermissions(row.fieldPermissions),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));
  }

  const myMemberId = access.member!.id;
  return rows.map((row) => {
    const isMine = row.memberId === myMemberId;
    return {
      id: row.id,
      campaignId: row.campaignId,
      memberId: row.memberId,
      ownerDisplayName: row.ownerDisplayName ?? null,
      systemId: row.systemId,
      name: row.name,
      schemaVersion: row.schemaVersion,
      isMine,
      canEdit: isMine,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
}

export async function getCampaignCharacter(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  characterId: string
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);

  const [row] = await db
    .select({
      id: characters.id,
      campaignId: characters.campaignId,
      memberId: characters.memberId,
      ownerDisplayName: campaignMembers.displayName,
      systemId: characters.systemId,
      name: characters.name,
      schemaVersion: characters.schemaVersion,
      sheetData: characters.sheetData,
      customFields: characters.customFields,
      fieldPermissions: characters.fieldPermissions,
      gmNotes: characters.gmNotes,
      createdAt: characters.createdAt,
      updatedAt: characters.updatedAt,
    })
    .from(characters)
    .leftJoin(campaignMembers, eq(characters.memberId, campaignMembers.id))
    .where(and(eq(characters.id, characterId), eq(characters.campaignId, access.campaign.id)))
    .limit(1);

  if (!row) {
    throw notFound('CHARACTER_NOT_FOUND', 'Personatge no trobat dins d’aquesta campanya.');
  }

  const perms = normalizeFieldPermissions(row.fieldPermissions);
  // Normalize both v1 and v2 stored sheets safely without dropping user data
  const normalizedSheet = normalizeDnd5e2014Sheet(row.sheetData, row.name);

  if (access.accessRole === 'gm') {
    return {
      id: row.id,
      campaignId: row.campaignId,
      memberId: row.memberId,
      ownerDisplayName: row.ownerDisplayName ?? null,
      systemId: row.systemId,
      name: row.name,
      schemaVersion: row.schemaVersion,
      sheetData: normalizedSheet,
      computed: computeDnd5e2014Sheet(normalizedSheet),
      customFields: cloneJsonObject(row.customFields),
      gmNotes: row.gmNotes,
      fieldPermissions: perms,
      isMine: false,
      canEdit: true,
      editableFields: ['*'],
      authorizedOverrideFields: [...PROTECTED_OFFICIAL_CALCULATION_PATHS],
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  const sanitizedSheet = stripGmOnlyFields(normalizedSheet, {}, perms.gmOnlyFields).sheetData;
  const sanitizedCustomFields = sanitizeCustomFieldsForViewer(row.customFields, perms, false);
  // Compute derived snapshot strictly over non-GM visible data
  const safeSheetForComputation = normalizeDnd5e2014Sheet(sanitizedSheet, row.name);
  const isMine = row.memberId === access.member!.id;
  const playerPerms = resolvePlayerPermissionsForMethod(
    perms,
    normalizeCampaignCreationConfig(access.campaign.creationConfig).abilityScoreMethod
  );

  return {
    id: row.id,
    campaignId: row.campaignId,
    memberId: row.memberId,
    ownerDisplayName: row.ownerDisplayName ?? null,
    systemId: row.systemId,
    name: row.name,
    schemaVersion: row.schemaVersion,
    sheetData: sanitizedSheet,
    computed: computeDnd5e2014Sheet(safeSheetForComputation),
    customFields: sanitizedCustomFields,
    isMine,
    canEdit: isMine,
    editableFields: isMine ? playerPerms.playerEditableFields : [],
    authorizedOverrideFields: isMine ? perms.authorizedOverrideFields : [],
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

interface PreparedCharacterBaseWrite {
  name: string;
  systemDef: NonNullable<ReturnType<typeof getGameSystem>>;
  validatedSheet: Dnd5e2014SheetData;
  normalizedPermissions: NormalizedCharacterFieldPermissions;
  cleanCustomFields: Record<string, unknown>;
  gmNotes: string;
  startingLevel: number;
  warnings: string[];
}

function prepareCharacterBaseWrite(
  access: CampaignAccessResult,
  input: CreateCharacterInput
): PreparedCharacterBaseWrite {
  const name = input.name.trim();

  if (name.length < 1 || name.length > 100) {
    throw badRequest(
      'INVALID_CHARACTER_NAME',
      'El nom del personatge és obligatori (màxim 100 caràcters).'
    );
  }

  const systemDef = getGameSystem(access.campaign.systemId);
  if (!systemDef) {
    throw badRequest('SYSTEM_NOT_REGISTERED', 'Sistema de rol no registrat al domini.');
  }

  const isGm = access.accessRole === 'gm';

  if (!isGm) {
    if (input.gmNotes !== undefined || input.fieldPermissions !== undefined) {
      throw forbidden(
        'GM_ONLY_FIELD_FORBIDDEN',
        'Només el Director de Joc pot establir notes privades o permisos de camps.'
      );
    }
    if (input.customFields && Object.keys(input.customFields).length > 0) {
      throw forbidden(
        'FIELD_EDIT_NOT_AUTHORIZED',
        'No tens permís del GM per definir camps personalitzats.'
      );
    }
  }

  let parsedInitialPatch: Dnd5e2014SheetPatchOutput | undefined;
  if (input.sheetData !== undefined) {
    const patchCheck = dnd5e2014SheetPatchSchema.safeParse(input.sheetData);
    if (!patchCheck.success) {
      throw badRequest(
        'INVALID_CHARACTER_SHEET',
        patchCheck.error.issues[0]?.message ?? 'Les dades inicials de la fitxa no són vàlides.',
        patchCheck.error.issues
      );
    }
    parsedInitialPatch = patchCheck.data;

    if (
      parsedInitialPatch.generalInfo?.name !== undefined &&
      parsedInitialPatch.generalInfo.name !== name
    ) {
      throw badRequest(
        'INVALID_CHARACTER_NAME',
        'El nom del personatge i `generalInfo.name` han de coincidir.'
      );
    }

    if (!isGm) {
      const protectedPaths = extractProtectedPathsFromCreationPatch(parsedInitialPatch);
      if (protectedPaths.length > 0) {
        throw forbidden(
          'OFFICIAL_CALCULATION_PROTECTED',
          `El camp "${protectedPaths[0]}" protegeix càlculs oficials de D&D 5e (2014) i requereix autorització del GM.`
        );
      }
    }
  }

  const creationConfig = normalizeCampaignCreationConfig(access.campaign.creationConfig);
  const candidateSheet = buildEmptySheetFromPatch(
    name,
    creationConfig.startingLevel,
    parsedInitialPatch
  );

  const sheetCheck = dnd5e2014SheetSchema.safeParse(candidateSheet);
  if (!sheetCheck.success) {
    throw badRequest(
      'INVALID_CHARACTER_SHEET',
      sheetCheck.error.issues[0]?.message ?? 'La fitxa resultant no compleix l’esquema v2.',
      sheetCheck.error.issues
    );
  }
  const validatedSheet = sheetCheck.data as Dnd5e2014SheetData;

  const creationValidation = validateCharacterAgainstCampaignConfig(
    validatedSheet,
    creationConfig,
    {
      isGm,
      isCreation: true,
    }
  );
  if (!creationValidation.valid) {
    throw badRequest(
      'CREATION_RESTRICTION_VIOLATION',
      creationValidation.violations[0] ?? 'La creació no compleix les regles de la campanya.',
      { violations: creationValidation.violations }
    );
  }
  if (parsedInitialPatch?.spells !== undefined) {
    assertPlayerPreparedSpellLimits(validatedSheet, isGm);
  }

  return {
    name,
    systemDef,
    validatedSheet,
    normalizedPermissions: normalizeFieldPermissions(isGm ? input.fieldPermissions : undefined),
    cleanCustomFields: isGm ? sanitizeCustomFieldsPatch(input.customFields) : {},
    gmNotes: isGm ? (input.gmNotes ?? '') : '',
    startingLevel: creationConfig.startingLevel,
    warnings: creationValidation.warnings,
  };
}

async function insertPreparedCharacterInTx(
  tx: AppDatabase,
  access: CampaignAccessResult,
  ctx: AuthContext | null,
  prepared: PreparedCharacterBaseWrite,
  resolvedMemberId: string | null,
  allowOverride: boolean,
  revisionOptions?: {
    operation?: Extract<
      CharacterRevisionOperation,
      'character.base_created' | 'character.copied_from_campaign'
    >;
    reason?: string | null;
    sessionRef?: string | null;
    metadata?: Record<string, unknown>;
    abilityRollId?: string | null;
  }
) {
  // Server-side enforcement of per-player character limit
  if (resolvedMemberId !== null && access.campaign.maxCharactersPerPlayer !== null) {
    const [{ count }] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(characters)
      .where(
        and(
          eq(characters.campaignId, access.campaign.id),
          eq(characters.memberId, resolvedMemberId)
        )
      );

    if (count >= access.campaign.maxCharactersPerPlayer && !allowOverride) {
      throw forbidden(
        'CHARACTER_LIMIT_REACHED',
        `S’ha assolit el límit màxim de ${access.campaign.maxCharactersPerPlayer} personatges per jugador en aquesta campanya.`
      );
    }
  }

  const actor = resolveCampaignActorIds(ctx, access);
  const now = new Date();
  const [inserted] = await tx
    .insert(characters)
    .values({
      campaignId: access.campaign.id,
      memberId: resolvedMemberId,
      systemId: prepared.systemDef.id,
      name: prepared.name,
      schemaVersion: prepared.systemDef.schemaVersion,
      sheetData: prepared.validatedSheet,
      customFields: prepared.cleanCustomFields,
      fieldPermissions: prepared.normalizedPermissions,
      gmNotes: prepared.gmNotes,
      createdByUserId: actor.userId,
      createdAt: now,
      updatedAt: now,
    })
    .returning();

  const initialDiffs = buildInitialCharacterDiffs({
    name: inserted.name,
    memberId: inserted.memberId,
    sheetData: prepared.validatedSheet,
    customFields: prepared.cleanCustomFields,
    fieldPermissions: prepared.normalizedPermissions,
    gmNotes: prepared.gmNotes,
  });

  const revisionBatch = await recordCharacterRevisionBatch(tx, {
    characterId: inserted.id,
    campaignId: access.campaign.id,
    changedByUserId: actor.userId,
    changedByMemberId: actor.memberId,
    operation: revisionOptions?.operation ?? 'character.base_created',
    diffs: initialDiffs,
    reason: revisionOptions?.reason,
    sessionRef: revisionOptions?.sessionRef,
    createdAt: now,
    metadata: revisionOptions?.metadata,
  });

  await recordAuditLog(tx, {
    actorUserId: actor.userId,
    actorMemberId: actor.memberId,
    campaignId: access.campaign.id,
    action: 'character.base_created',
    targetType: 'character',
    targetId: inserted.id,
    metadata: {
      name: inserted.name,
      systemId: inserted.systemId,
      schemaVersion: inserted.schemaVersion,
      startingLevel: prepared.startingLevel,
      memberId: resolvedMemberId,
      batchId: revisionBatch.batchId,
      ...(revisionOptions?.abilityRollId ? { abilityRollId: revisionOptions.abilityRollId } : {}),
    },
  });

  return inserted;
}

function formatCreatedCharacterResponse(
  created: typeof characters.$inferSelect,
  prepared: PreparedCharacterBaseWrite,
  isGm: boolean
) {
  const computed = computeDnd5e2014Sheet(prepared.validatedSheet);

  if (isGm) {
    return {
      ...created,
      sheetData: prepared.validatedSheet,
      fieldPermissions: prepared.normalizedPermissions,
      computed,
      warnings: prepared.warnings,
    };
  }

  return {
    id: created.id,
    campaignId: created.campaignId,
    memberId: created.memberId,
    systemId: created.systemId,
    name: created.name,
    schemaVersion: created.schemaVersion,
    sheetData: prepared.validatedSheet,
    computed,
    customFields: created.customFields,
    warnings: prepared.warnings,
    createdAt: created.createdAt,
    updatedAt: created.updatedAt,
  };
}

export async function createCharacterBase(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  input: CreateCharacterInput
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);
  const isGm = access.accessRole === 'gm';
  const allowOverride = isGm && input.overrideLimit === true;
  const prepared = prepareCharacterBaseWrite(access, input);

  const created = await db.transaction(async (tx) => {
    let resolvedMemberId: string | null = null;

    if (isGm) {
      if (input.memberId) {
        const [member] = await tx
          .select({ id: campaignMembers.id })
          .from(campaignMembers)
          .where(
            and(
              eq(campaignMembers.id, input.memberId),
              eq(campaignMembers.campaignId, access.campaign.id),
              eq(campaignMembers.status, 'active')
            )
          )
          .limit(1);

        if (!member) {
          throw badRequest('INVALID_MEMBER', 'El jugador indicat no pertany a aquesta campanya.');
        }
        resolvedMemberId = member.id;
      }
    } else {
      if (input.memberId && input.memberId !== access.member!.id) {
        throw forbidden(
          'CHARACTER_OWNER_FORBIDDEN',
          'No pots crear personatges assignats a un altre jugador.'
        );
      }
      resolvedMemberId = access.member!.id;
    }

    const abilityRoll = await claimAbilityRollInTx(tx, access, prepared.validatedSheet);
    if (abilityRoll.warning) prepared.warnings.push(abilityRoll.warning);

    return insertPreparedCharacterInTx(tx, access, ctx, prepared, resolvedMemberId, allowOverride, {
      operation: 'character.base_created',
      reason: input.reason,
      sessionRef: input.sessionRef,
      abilityRollId: abilityRoll.abilityRollId,
    });
  });

  return formatCreatedCharacterResponse(created, prepared, isGm);
}

export async function updateCharacterBase(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  characterId: string,
  patch: UpdateCharacterBaseInput
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);

  const systemDef = getGameSystem(access.campaign.systemId);
  if (!systemDef) {
    throw badRequest('SYSTEM_NOT_REGISTERED', 'Sistema de rol no registrat al domini.');
  }

  let parsedSheetPatch: Dnd5e2014SheetPatchOutput | undefined;
  if (patch.sheetPatch !== undefined) {
    const patchCheck = dnd5e2014SheetPatchSchema.safeParse(patch.sheetPatch);
    if (!patchCheck.success) {
      throw badRequest(
        'INVALID_CHARACTER_SHEET',
        patchCheck.error.issues[0]?.message ?? 'Les dades d’actualització de la fitxa no són vàlides.',
        patchCheck.error.issues
      );
    }
    parsedSheetPatch = patchCheck.data;
  }

  if (
    patch.name !== undefined &&
    parsedSheetPatch?.generalInfo?.name !== undefined &&
    patch.name.trim() !== parsedSheetPatch.generalInfo.name.trim()
  ) {
    throw badRequest(
      'INVALID_CHARACTER_NAME',
      'El nom del personatge i `generalInfo.name` no coincideixen.'
    );
  }

  const isGm = access.accessRole === 'gm';
  const creationConfig = normalizeCampaignCreationConfig(access.campaign.creationConfig);

  const txResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(characters)
      .where(and(eq(characters.id, characterId), eq(characters.campaignId, access.campaign.id)))
      .for('update')
      .limit(1);

    if (!existing) {
      throw notFound('CHARACTER_NOT_FOUND', 'Personatge no trobat dins d’aquesta campanya.');
    }

    const perms = normalizeFieldPermissions(existing.fieldPermissions);
    const existingNormalized = normalizeDnd5e2014Sheet(existing.sheetData, existing.name);
    const currentTotalLevel = calculateTotalLevel(existingNormalized);

    if (
      patch.expectedUpdatedAt !== undefined &&
      !matchesExpectedUpdatedAt(existing.updatedAt, patch.expectedUpdatedAt)
    ) {
      throw conflict(
        'STALE_LEVEL_UP_STATE',
        'Les dades del personatge han canviat des de l’última càrrega. Recarrega la fitxa abans de continuar.'
      );
    }

    if (
      patch.expectedCurrentLevel !== undefined &&
      patch.expectedCurrentLevel !== currentTotalLevel
    ) {
      throw conflict(
        'STALE_LEVEL_UP_STATE',
        `L’estat del personatge ha canviat (nivell actual ${currentTotalLevel}, esperat ${patch.expectedCurrentLevel}). Recarrega la fitxa abans de continuar.`
      );
    }

    const sheetPatchTouched = parsedSheetPatch
      ? extractTouchedPathsFromSheetPatch(parsedSheetPatch, existingNormalized, perms)
      : [];

    if (!isGm) {
      if (existing.memberId !== access.member!.id) {
        throw forbidden(
          'CHARACTER_EDIT_FORBIDDEN',
          'Només pots modificar el teu propi personatge.'
        );
      }

      if (
        patch.gmNotes !== undefined ||
        patch.fieldPermissions !== undefined ||
        patch.memberId !== undefined
      ) {
        throw forbidden(
          'GM_ONLY_FIELD_FORBIDDEN',
          'Només el Director de Joc pot modificar les notes privades, permisos o titularitat.'
        );
      }

      if (patch.name !== undefined) {
        const nameDecision = evaluatePlayerFieldAccess('name', perms);
        if (!nameDecision.allowed) {
          throw forbidden(
            'FIELD_EDIT_NOT_AUTHORIZED',
            'El Director de Joc no autoritza modificar el nom del personatge.'
          );
        }
      }

      if (patch.sheetFields) {
        for (const [fieldPath, value] of Object.entries(patch.sheetFields)) {
          if (value === undefined) continue;
          const decision = evaluatePlayerFieldAccess(fieldPath, perms);
          if (!decision.allowed) {
            throw forbidden(
              decision.reason === 'OFFICIAL_CALCULATION_PROTECTED'
                ? 'OFFICIAL_CALCULATION_PROTECTED'
                : 'FIELD_EDIT_NOT_AUTHORIZED',
              `No tens permís del GM per modificar el camp "${fieldPath}".`
            );
          }
        }
      }

      const playerPerms = resolvePlayerPermissionsForMethod(
        perms,
        creationConfig.abilityScoreMethod
      );
      for (const touchedPath of sheetPatchTouched) {
        const decision = evaluatePlayerFieldAccess(touchedPath, playerPerms);
        if (!decision.allowed) {
          if (decision.reason === 'OFFICIAL_CALCULATION_PROTECTED') {
            throw forbidden(
              'OFFICIAL_CALCULATION_PROTECTED',
              `El camp "${touchedPath}" protegeix càlculs oficials de D&D 5e (2014) i requereix autorització explícita del GM.`
            );
          }
          throw forbidden(
            'FIELD_EDIT_NOT_AUTHORIZED',
            `No tens permís del GM per modificar el camp "${touchedPath}".`
          );
        }
      }

      if (patch.customFields) {
        for (const customKey of Object.keys(patch.customFields)) {
          const cleanKey = customKey.trim();
          if (!cleanKey) continue;
          if (!canPlayerEditCustomField(cleanKey, existing.customFields[cleanKey], perms)) {
            throw forbidden(
              'FIELD_EDIT_NOT_AUTHORIZED',
              `No tens permís del GM per modificar el camp personalitzat "${cleanKey}".`
            );
          }
        }
      }
    }

    const changedFields: string[] = [];
    let nextName = existing.name;
    let nextSheetData: Dnd5e2014SheetData = existingNormalized;
    const nextCustomFields = cloneJsonObject(existing.customFields);
    let nextGmNotes = existing.gmNotes;
    let nextFieldPermissions: NormalizedCharacterFieldPermissions = perms;
    let nextMemberId = existing.memberId;

    if (parsedSheetPatch) {
      nextSheetData = mergeDnd5e2014SheetPatch(nextSheetData, parsedSheetPatch);
      if (parsedSheetPatch.generalInfo?.name !== undefined) {
        nextName = parsedSheetPatch.generalInfo.name;
      }
      changedFields.push(...sheetPatchTouched);
    }

    if (patch.name !== undefined) {
      const trimmed = patch.name.trim();
      if (trimmed.length < 1 || trimmed.length > 100) {
        throw badRequest(
          'INVALID_CHARACTER_NAME',
          'El nom del personatge no pot quedar buit (màxim 100 caràcters).'
        );
      }
      nextName = trimmed;
      nextSheetData.generalInfo.name = nextName;
      if (!changedFields.includes('name')) {
        changedFields.push('name');
      }
    }

    if (patch.sheetFields) {
      if (patch.sheetFields['generalInfo.appearanceNotes'] !== undefined) {
        nextSheetData.generalInfo.appearanceNotes =
          patch.sheetFields['generalInfo.appearanceNotes'].trim();
        changedFields.push('generalInfo.appearanceNotes');
      }
      if (patch.sheetFields['background.backstory'] !== undefined) {
        nextSheetData.background.backstory = patch.sheetFields['background.backstory'].trim();
        changedFields.push('background.backstory');
      }
    }

    const sheetCheck = dnd5e2014SheetSchema.safeParse(nextSheetData);
    if (!sheetCheck.success) {
      throw badRequest(
        'INVALID_CHARACTER_SHEET',
        sheetCheck.error.issues[0]?.message ?? 'La fitxa resultant no compleix l’esquema v2.',
        sheetCheck.error.issues
      );
    }
    const validatedSheet = sheetCheck.data as Dnd5e2014SheetData;

    const nextTotalLevel = calculateTotalLevel(validatedSheet);
    if (nextTotalLevel > currentTotalLevel) {
      if (
        parsedSheetPatch?.progression?.experiencePoints !== undefined &&
        parsedSheetPatch.progression.experiencePoints !==
          existingNormalized.progression.experiencePoints
      ) {
        throw badRequest(
          'LEVEL_UP_XP_MUTATION_FORBIDDEN',
          'Els punts d’experiència no es poden modificar ni consumir dins la mateixa operació de pujada de nivell.'
        );
      }

      const levelEligibility = evaluateLevelUpEligibility(existingNormalized, {
        targetLevel: nextTotalLevel,
        expectedCurrentLevel: patch.expectedCurrentLevel,
      });
      if (!levelEligibility.allowed) {
        if (levelEligibility.code === 'STALE_LEVEL_UP_STATE') {
          throw conflict(levelEligibility.code, levelEligibility.reason!);
        }
        throw badRequest(
          levelEligibility.code ?? 'LEVEL_UP_NOT_ALLOWED',
          levelEligibility.reason!,
          {
            currentLevel: levelEligibility.currentLevel,
            currentXp: levelEligibility.currentXp,
            requiredXpForNextLevel: levelEligibility.requiredXpForNextLevel,
            xpMissing: levelEligibility.xpMissing,
          }
        );
      }
    }

    const allTouchedForCreation = [
      ...(patch.name !== undefined ? ['name'] : []),
      ...(patch.sheetFields ? Object.keys(patch.sheetFields) : []),
      ...sheetPatchTouched,
    ];
    const creationValidation = validateCharacterAgainstCampaignConfig(
      validatedSheet,
      creationConfig,
      {
        isGm,
        isCreation: false,
        touchedPaths: allTouchedForCreation,
      }
    );
    if (!creationValidation.valid) {
      throw badRequest(
        'CREATION_RESTRICTION_VIOLATION',
        creationValidation.violations[0] ?? 'Els canvis incompleixen les regles de la campanya.',
        { violations: creationValidation.violations }
      );
    }
    const extraWarnings: string[] = [...creationValidation.warnings];
    if (
      parsedSheetPatch?.raceAndClass?.classes !== undefined &&
      validatedSheet.raceAndClass.classes.length >= 2
    ) {
      const mcCheck = validateMulticlassPrerequisites(
        validatedSheet.raceAndClass.classes,
        validatedSheet.abilities
      );
      if (!mcCheck.eligible) {
        if (!isGm) {
          throw badRequest(
            'MULTICLASS_PREREQUISITES_NOT_MET',
            mcCheck.unmetRequirements[0] ??
              'No compleixes els requisits oficials de multiclasse de D&D 5e (2014).',
            { unmetRequirements: mcCheck.unmetRequirements }
          );
        }
        extraWarnings.push(...mcCheck.unmetRequirements);
      }
    }
    if (parsedSheetPatch?.spells !== undefined) {
      assertPlayerPreparedSpellLimits(validatedSheet, isGm);
    }

    if (patch.customFields) {
      for (const [key, value] of Object.entries(patch.customFields)) {
        const cleanKey = key.trim();
        if (!cleanKey) continue;
        const existingEntry = nextCustomFields[cleanKey];
        if (value === null || value === undefined) {
          if (isStructuredCustomField(existingEntry)) {
            nextCustomFields[cleanKey] = {
              ...existingEntry,
              value: validateCustomFieldValueForType(existingEntry.type, null),
            };
          } else {
            delete nextCustomFields[cleanKey];
          }
        } else if (isStructuredCustomField(existingEntry)) {
          nextCustomFields[cleanKey] = {
            ...existingEntry,
            value: validateCustomFieldValueForType(existingEntry.type, value),
          };
        } else {
          nextCustomFields[cleanKey] = value;
        }
        changedFields.push(`customFields.${cleanKey}`);
      }
    }

    if (isGm) {
      if (patch.gmNotes !== undefined) {
        nextGmNotes = patch.gmNotes;
        changedFields.push('gmNotes');
      }
      if (patch.fieldPermissions !== undefined) {
        nextFieldPermissions = normalizeFieldPermissions({
          playerEditableFields:
            patch.fieldPermissions.playerEditableFields !== undefined
              ? patch.fieldPermissions.playerEditableFields
              : perms.playerEditableFields,
          gmOnlyFields:
            patch.fieldPermissions.gmOnlyFields !== undefined
              ? patch.fieldPermissions.gmOnlyFields
              : perms.gmOnlyFields,
          authorizedOverrideFields:
            patch.fieldPermissions.authorizedOverrideFields !== undefined
              ? patch.fieldPermissions.authorizedOverrideFields
              : perms.authorizedOverrideFields,
        });
        changedFields.push('fieldPermissions');
      }
      if (patch.memberId !== undefined) {
        if (patch.memberId === null) {
          nextMemberId = null;
        } else {
          const [member] = await tx
            .select({ id: campaignMembers.id })
            .from(campaignMembers)
            .where(
              and(
                eq(campaignMembers.id, patch.memberId),
                eq(campaignMembers.campaignId, access.campaign.id),
                eq(campaignMembers.status, 'active')
              )
            )
            .limit(1);

          if (!member) {
            throw badRequest('INVALID_MEMBER', 'El jugador indicat no pertany a aquesta campanya.');
          }
          nextMemberId = member.id;
        }
        changedFields.push('memberId');
      }
    }

    const nextUpdatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
    const updatedRows = await tx
      .update(characters)
      .set({
        name: nextName,
        schemaVersion: systemDef.schemaVersion,
        sheetData: validatedSheet,
        customFields: nextCustomFields,
        gmNotes: nextGmNotes,
        fieldPermissions: nextFieldPermissions,
        memberId: nextMemberId,
        updatedAt: nextUpdatedAt,
      })
      .where(
        and(
          eq(characters.id, existing.id),
          eq(characters.campaignId, access.campaign.id),
          matchesCurrentUpdatedAtSql(existing.updatedAt)
        )
      )
      .returning({ id: characters.id });

    if (updatedRows.length === 0) {
      throw conflict(
        'STALE_LEVEL_UP_STATE',
        'S’ha detectat una actualització concurrent sobre aquest personatge. Recarrega la fitxa abans de continuar.'
      );
    }

    const actor = resolveCampaignActorIds(ctx, access);
    const diffs = computeCharacterStateDiffs(
      {
        name: existing.name,
        memberId: existing.memberId,
        sheetData: existingNormalized,
        customFields: existing.customFields,
        fieldPermissions: perms,
        gmNotes: existing.gmNotes,
      },
      {
        name: nextName,
        memberId: nextMemberId,
        sheetData: validatedSheet,
        customFields: nextCustomFields,
        fieldPermissions: nextFieldPermissions,
        gmNotes: nextGmNotes,
      }
    );

    const isLevelUp = nextTotalLevel > currentTotalLevel;
    const isOwnerChanged = existing.memberId !== nextMemberId;
    const onlyOwnerChanged = isOwnerChanged && diffs.every((d) => d.fieldPath === 'memberId');
    const primaryOperation: CharacterRevisionOperation = isLevelUp
      ? 'character.leveled_up'
      : onlyOwnerChanged
        ? 'character.owner_changed'
        : 'character.updated';

    const revisionBatch = await recordCharacterRevisionBatch(tx, {
      characterId: existing.id,
      campaignId: access.campaign.id,
      changedByUserId: actor.userId,
      changedByMemberId: actor.memberId,
      operation: primaryOperation,
      diffs,
      reason: patch.reason,
      sessionRef: patch.sessionRef,
      createdAt: nextUpdatedAt,
      metadata: isLevelUp
        ? { previousLevel: currentTotalLevel, newLevel: nextTotalLevel }
        : undefined,
    });

    const actualChangedFields =
      diffs.length > 0 ? revisionBatch.changedFields : Array.from(new Set(changedFields));

    if (isOwnerChanged) {
      await recordAuditLog(tx, {
        actorUserId: actor.userId,
        actorMemberId: actor.memberId,
        campaignId: access.campaign.id,
        action: 'character.owner_changed',
        targetType: 'character',
        targetId: existing.id,
        metadata: {
          batchId: revisionBatch.batchId,
          previousMemberId: existing.memberId,
          newMemberId: nextMemberId,
        },
      });
    }

    if (isLevelUp) {
      await recordAuditLog(tx, {
        actorUserId: actor.userId,
        actorMemberId: actor.memberId,
        campaignId: access.campaign.id,
        action: 'character.leveled_up',
        targetType: 'character',
        targetId: existing.id,
        metadata: {
          batchId: revisionBatch.batchId,
          previousLevel: currentTotalLevel,
          newLevel: nextTotalLevel,
          changedFields: actualChangedFields,
        },
      });
    }

    if (!isLevelUp && (!isOwnerChanged || !onlyOwnerChanged)) {
      await recordAuditLog(tx, {
        actorUserId: actor.userId,
        actorMemberId: actor.memberId,
        campaignId: access.campaign.id,
        action: 'character.updated',
        targetType: 'character',
        targetId: existing.id,
        metadata: {
          batchId: revisionBatch.batchId,
          changedFields: actualChangedFields,
        },
      });
    }

    return {
      existingId: existing.id,
      changedFields: actualChangedFields,
      extraWarnings,
    };
  });

  const updatedCharacter = await getCampaignCharacter(db, ctx, campaignId, txResult.existingId);
  return {
    ...updatedCharacter,
    warnings: txResult.extraWarnings,
  };
}

/**
 * Permanently deletes a character from a campaign.
 * - Allowed for the campaign GM or the active owner member (`existing.memberId === access.member?.id`).
 * - Enforces explicit server-side double confirmation by matching `confirmName` with `existing.name`.
 */
export async function deleteCampaignCharacter(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  characterId: string,
  confirmName: string
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);

  const [existing] = await db
    .select({
      id: characters.id,
      name: characters.name,
      memberId: characters.memberId,
    })
    .from(characters)
    .where(and(eq(characters.id, characterId), eq(characters.campaignId, access.campaign.id)))
    .limit(1);

  if (!existing) {
    throw notFound('CHARACTER_NOT_FOUND', 'Personatge no trobat dins d’aquesta campanya.');
  }

  const isGm = access.accessRole === 'gm';
  const isOwner = existing.memberId !== null && existing.memberId === access.member?.id;
  if (!isGm && !isOwner) {
    throw forbidden(
      'CHARACTER_DELETE_FORBIDDEN',
      'Només el Director de Joc o el propietari del personatge el poden eliminar.'
    );
  }

  if (confirmName.trim() !== existing.name.trim()) {
    throw badRequest(
      'INVALID_DELETE_CONFIRMATION',
      'Cal escriure el nom exacte del personatge per confirmar-ne l’eliminació definitiva.'
    );
  }

  const actor = resolveCampaignActorIds(ctx, access);
  await db.transaction(async (tx) => {
    await tx
      .delete(characters)
      .where(and(eq(characters.id, existing.id), eq(characters.campaignId, access.campaign.id)));

    await recordAuditLog(tx, {
      actorUserId: actor.userId,
      actorMemberId: actor.memberId,
      campaignId: access.campaign.id,
      action: 'character.deleted',
      targetType: 'character',
      targetId: existing.id,
      metadata: { name: existing.name, memberId: existing.memberId },
    });
  });

  return {
    deleted: true as const,
    id: existing.id,
    name: existing.name,
  };
}

function serverSecureRng(): number {
  return randomInt(0, 1_000_000) / 1_000_000;
}

/**
 * Applies a D&D 5e (2014) Short or Long Rest strictly on the server inside a row-locked
 * transaction (`SELECT ... FOR UPDATE`) with optimistic concurrency (`expectedUpdatedAt`).
 */
export async function applyCharacterRest(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  characterId: string,
  input: CharacterRestRequestInput
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);
  const isGm = access.accessRole === 'gm';

  const txResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(characters)
      .where(and(eq(characters.id, characterId), eq(characters.campaignId, access.campaign.id)))
      .for('update')
      .limit(1);

    if (!existing) {
      throw notFound('CHARACTER_NOT_FOUND', 'Personatge no trobat dins d’aquesta campanya.');
    }

    if (!isGm && existing.memberId !== access.member!.id) {
      throw forbidden(
        'CHARACTER_EDIT_FORBIDDEN',
        'Només pots aplicar descansos al teu propi personatge.'
      );
    }

    if (
      input.expectedUpdatedAt !== undefined &&
      !matchesExpectedUpdatedAt(existing.updatedAt, input.expectedUpdatedAt)
    ) {
      throw conflict(
        'STALE_REST_STATE',
        'Les dades del personatge han canviat des de l’última càrrega. Recarrega la fitxa abans de fer el descans.'
      );
    }

    const perms = normalizeFieldPermissions(existing.fieldPermissions);
    const existingNormalized = normalizeDnd5e2014Sheet(existing.sheetData, existing.name);

    const restResult =
      input.restType === 'short'
        ? buildShortRestPatch(existingNormalized, {
            hitDiceToSpend: input.hitDiceToSpend,
            rng: serverSecureRng,
            permissions: perms,
            isGm,
          })
        : buildLongRestPatch(existingNormalized, {
            includeDawnResources: input.includeDawnResources,
            hitDiceToRecover: input.hitDiceToRecover,
            permissions: perms,
            isGm,
          });

    const parsedPatch = dnd5e2014SheetPatchSchema.safeParse(restResult.patch);
    if (!parsedPatch.success) {
      throw badRequest(
        'INVALID_REST_PATCH',
        parsedPatch.error.issues[0]?.message ?? 'El descans ha generat un estat no vàlid.'
      );
    }

    const mergedSheet = mergeDnd5e2014SheetPatch(existingNormalized, parsedPatch.data);
    const sheetCheck = dnd5e2014SheetSchema.safeParse(mergedSheet);
    if (!sheetCheck.success) {
      throw badRequest(
        'INVALID_CHARACTER_SHEET',
        sheetCheck.error.issues[0]?.message ?? 'La fitxa resultant del descans no és vàlida.'
      );
    }

    const nextUpdatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
    const updatedRows = await tx
      .update(characters)
      .set({
        sheetData: sheetCheck.data as Dnd5e2014SheetData,
        updatedAt: nextUpdatedAt,
      })
      .where(
        and(
          eq(characters.id, existing.id),
          eq(characters.campaignId, access.campaign.id),
          matchesCurrentUpdatedAtSql(existing.updatedAt)
        )
      )
      .returning({ id: characters.id });

    if (updatedRows.length === 0) {
      throw conflict(
        'STALE_REST_STATE',
        'S’ha detectat una actualització concurrent sobre aquest personatge. Torna a intentar el descans.'
      );
    }

    const validatedSheet = sheetCheck.data as Dnd5e2014SheetData;
    const actor = resolveCampaignActorIds(ctx, access);
    const restAction = input.restType === 'short' ? 'character.short_rest' : 'character.long_rest';
    const diffs = computeCharacterStateDiffs(
      {
        name: existing.name,
        memberId: existing.memberId,
        sheetData: existingNormalized,
        customFields: existing.customFields,
        fieldPermissions: perms,
        gmNotes: existing.gmNotes,
      },
      {
        name: existing.name,
        memberId: existing.memberId,
        sheetData: validatedSheet,
        customFields: existing.customFields,
        fieldPermissions: perms,
        gmNotes: existing.gmNotes,
      }
    );

    const revisionBatch = await recordCharacterRevisionBatch(tx, {
      characterId: existing.id,
      campaignId: access.campaign.id,
      changedByUserId: actor.userId,
      changedByMemberId: actor.memberId,
      operation: restAction,
      diffs,
      reason: input.reason,
      sessionRef: input.sessionRef,
      createdAt: nextUpdatedAt,
      metadata: { restType: input.restType },
    });

    await recordAuditLog(tx, {
      actorUserId: actor.userId,
      actorMemberId: actor.memberId,
      campaignId: access.campaign.id,
      action: restAction,
      targetType: 'character',
      targetId: existing.id,
      metadata: {
        restType: input.restType,
        batchId: revisionBatch.batchId,
        summary: restResult.summary,
      },
    });

    return {
      existingId: existing.id,
      summary: restResult.summary,
    };
  });

  const character = await getCampaignCharacter(db, ctx, campaignId, txResult.existingId);
  return {
    character,
    restType: input.restType,
    summary: txResult.summary,
  };
}

/**
 * Executes a cryptographically random virtual dice roll strictly on the server.
 * - Requires `campaign.virtualDiceEnabled === true`.
 * - Never trusts client-provided dice results.
 * - Never modifies character sheet data.
 */
export async function rollCharacterVirtualDice(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  characterId: string,
  input: VirtualDiceRollRequestInput
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);

  const [existing] = await db
    .select({ id: characters.id, name: characters.name })
    .from(characters)
    .where(and(eq(characters.id, characterId), eq(characters.campaignId, access.campaign.id)))
    .limit(1);

  if (!existing) {
    throw notFound('CHARACTER_NOT_FOUND', 'Personatge no trobat dins d’aquesta campanya.');
  }

  const result = executeVirtualDiceRoll({
    virtualDiceEnabled: access.campaign.virtualDiceEnabled,
    dieSides: input.dieSides,
    count: input.count,
    modifier: input.modifier,
    mode: input.mode,
    checkType: input.checkType,
    rng: serverSecureRng,
  });

  return {
    roll: {
      id: randomUUID(),
      characterId: existing.id,
      characterName: existing.name,
      label: input.label?.trim() || null,
      timestamp: new Date().toISOString(),
      ...result,
    },
  };
}

/**
 * Creates or updates a structured custom field in `characters.custom_fields`.
 * - Only the GM may create fields or modify field definitions (`label`, `type`, `visibility`, `playerEditable`).
 * - A character owner may ONLY update the `value` of fields explicitly marked editable and visible.
 */
export async function upsertCharacterCustomField(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  characterId: string,
  mode: 'create' | 'update',
  input: CustomFieldCreateInput | CustomFieldUpdateInput
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);
  const isGm = access.accessRole === 'gm';

  const txResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(characters)
      .where(and(eq(characters.id, characterId), eq(characters.campaignId, access.campaign.id)))
      .for('update')
      .limit(1);

    if (!existing) {
      throw notFound('CHARACTER_NOT_FOUND', 'Personatge no trobat dins d’aquesta campanya.');
    }

    const perms = normalizeFieldPermissions(existing.fieldPermissions);
    const nextCustomFields = cloneJsonObject(existing.customFields);

    if (mode === 'create') {
      if (!isGm) {
        throw forbidden(
          'GM_ONLY_FIELD_FORBIDDEN',
          'Només el Director de Joc pot crear camps personalitzats.'
        );
      }
      const createInput = input as CustomFieldCreateInput;
      const key = validateCustomFieldKey(createInput.key);
      if (Object.prototype.hasOwnProperty.call(nextCustomFields, key)) {
        throw conflict(
          'CUSTOM_FIELD_ALREADY_EXISTS',
          `Ja existeix un camp personalitzat amb la clau "${key}".`
        );
      }
      const validatedValue = validateCustomFieldValueForType(createInput.type, createInput.value);
      const entry: StructuredCustomFieldEntry = {
        _rolField: 1,
        label: createInput.label.trim(),
        type: createInput.type,
        value: validatedValue,
        visibility: createInput.visibility,
        playerEditable: createInput.visibility === 'gm_only' ? false : createInput.playerEditable,
      };
      nextCustomFields[key] = entry;

      const nextUpdatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
      await tx
        .update(characters)
        .set({ customFields: nextCustomFields, updatedAt: nextUpdatedAt })
        .where(and(eq(characters.id, existing.id), eq(characters.campaignId, access.campaign.id)));

      const actor = resolveCampaignActorIds(ctx, access);
      const existingNormalized = normalizeDnd5e2014Sheet(existing.sheetData, existing.name);
      const diffs = computeCharacterStateDiffs(
        {
          name: existing.name,
          memberId: existing.memberId,
          sheetData: existingNormalized,
          customFields: existing.customFields,
          fieldPermissions: perms,
          gmNotes: existing.gmNotes,
        },
        {
          name: existing.name,
          memberId: existing.memberId,
          sheetData: existingNormalized,
          customFields: nextCustomFields,
          fieldPermissions: perms,
          gmNotes: existing.gmNotes,
        }
      );

      const revisionBatch = await recordCharacterRevisionBatch(tx, {
        characterId: existing.id,
        campaignId: access.campaign.id,
        changedByUserId: actor.userId,
        changedByMemberId: actor.memberId,
        operation: 'character.custom_field_created',
        diffs,
        reason: createInput.reason,
        sessionRef: createInput.sessionRef,
        createdAt: nextUpdatedAt,
        metadata: { key },
      });

      await recordAuditLog(tx, {
        actorUserId: actor.userId,
        actorMemberId: actor.memberId,
        campaignId: access.campaign.id,
        action: 'character.custom_field_created',
        targetType: 'character',
        targetId: existing.id,
        metadata: { key, batchId: revisionBatch.batchId },
      });

      return { existingId: existing.id, key, action: 'character.custom_field_created' as const };
    }

    // Update mode
    const updateInput = input as CustomFieldUpdateInput;
    const key = updateInput.key.trim();
    if (!Object.prototype.hasOwnProperty.call(nextCustomFields, key)) {
      throw notFound('CUSTOM_FIELD_NOT_FOUND', `No existeix cap camp personalitzat "${key}".`);
    }

    const currentEntry = nextCustomFields[key];
    const currentIsStructured = isStructuredCustomField(currentEntry);

    if (!isGm) {
      if (existing.memberId !== access.member!.id) {
        throw forbidden(
          'CHARACTER_EDIT_FORBIDDEN',
          'Només pots editar els camps personalitzats autoritzats del teu propi personatge.'
        );
      }
      if (
        updateInput.label !== undefined ||
        updateInput.type !== undefined ||
        updateInput.visibility !== undefined ||
        updateInput.playerEditable !== undefined
      ) {
        throw forbidden(
          'GM_ONLY_FIELD_FORBIDDEN',
          'Només el Director de Joc pot modificar la definició, tipus, visibilitat o permisos d’un camp personalitzat.'
        );
      }
      if (!canPlayerEditCustomField(key, currentEntry, perms)) {
        throw forbidden(
          'FIELD_EDIT_NOT_AUTHORIZED',
          `No tens permís del GM per modificar el camp personalitzat "${key}".`
        );
      }
      const effectiveType = currentIsStructured
        ? currentEntry.type
        : typeof currentEntry === 'boolean'
          ? 'boolean'
          : typeof currentEntry === 'number'
            ? 'number'
            : 'text';
      const validatedValue = validateCustomFieldValueForType(effectiveType, updateInput.value);
      if (currentIsStructured) {
        nextCustomFields[key] = { ...currentEntry, value: validatedValue };
      } else {
        nextCustomFields[key] = validatedValue;
      }
    } else if (currentIsStructured) {
      const nextType = updateInput.type ?? currentEntry.type;
      const nextVisibility = updateInput.visibility ?? currentEntry.visibility;
      const rawValue = updateInput.value !== undefined ? updateInput.value : currentEntry.value;
      const nextValue =
        updateInput.type !== undefined && updateInput.type !== currentEntry.type && updateInput.value === undefined
          ? nextType === 'boolean'
            ? false
            : null
          : validateCustomFieldValueForType(nextType, rawValue);
      nextCustomFields[key] = {
        _rolField: 1,
        label: updateInput.label !== undefined ? updateInput.label.trim() : currentEntry.label,
        type: nextType,
        value: nextValue,
        visibility: nextVisibility,
        playerEditable:
          nextVisibility === 'gm_only'
            ? false
            : updateInput.playerEditable !== undefined
              ? updateInput.playerEditable
              : currentEntry.playerEditable,
      };
    } else {
      // Promote legacy entry to structured if GM updates definition metadata
      const wantsDefinition =
        updateInput.label !== undefined ||
        updateInput.type !== undefined ||
        updateInput.visibility !== undefined ||
        updateInput.playerEditable !== undefined;
      if (wantsDefinition) {
        const inferredType =
          typeof currentEntry === 'boolean'
            ? 'boolean'
            : typeof currentEntry === 'number'
              ? 'number'
              : 'text';
        const nextType = updateInput.type ?? inferredType;
        const nextVisibility = updateInput.visibility ?? 'public';
        const rawValue = updateInput.value !== undefined ? updateInput.value : currentEntry;
        const nextValue =
          updateInput.type !== undefined && updateInput.type !== inferredType && updateInput.value === undefined
            ? nextType === 'boolean'
              ? false
              : null
            : validateCustomFieldValueForType(nextType, rawValue);
        nextCustomFields[key] = {
          _rolField: 1,
          label: updateInput.label !== undefined ? updateInput.label.trim() : key,
          type: nextType,
          value: nextValue,
          visibility: nextVisibility,
          playerEditable: nextVisibility === 'gm_only' ? false : (updateInput.playerEditable ?? false),
        };
      } else if (updateInput.value !== undefined) {
        nextCustomFields[key] = updateInput.value;
      }
    }

    const nextUpdatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
    await tx
      .update(characters)
      .set({ customFields: nextCustomFields, updatedAt: nextUpdatedAt })
      .where(and(eq(characters.id, existing.id), eq(characters.campaignId, access.campaign.id)));

    const actor = resolveCampaignActorIds(ctx, access);
    const existingNormalized = normalizeDnd5e2014Sheet(existing.sheetData, existing.name);
    const diffs = computeCharacterStateDiffs(
      {
        name: existing.name,
        memberId: existing.memberId,
        sheetData: existingNormalized,
        customFields: existing.customFields,
        fieldPermissions: perms,
        gmNotes: existing.gmNotes,
      },
      {
        name: existing.name,
        memberId: existing.memberId,
        sheetData: existingNormalized,
        customFields: nextCustomFields,
        fieldPermissions: perms,
        gmNotes: existing.gmNotes,
      }
    );

    const revisionBatch = await recordCharacterRevisionBatch(tx, {
      characterId: existing.id,
      campaignId: access.campaign.id,
      changedByUserId: actor.userId,
      changedByMemberId: actor.memberId,
      operation: 'character.custom_field_updated',
      diffs,
      reason: updateInput.reason,
      sessionRef: updateInput.sessionRef,
      createdAt: nextUpdatedAt,
      metadata: { key },
    });

    await recordAuditLog(tx, {
      actorUserId: actor.userId,
      actorMemberId: actor.memberId,
      campaignId: access.campaign.id,
      action: 'character.custom_field_updated',
      targetType: 'character',
      targetId: existing.id,
      metadata: { key, batchId: revisionBatch.batchId },
    });

    return { existingId: existing.id, key, action: 'character.custom_field_updated' as const };
  });

  return getCampaignCharacter(db, ctx, campaignId, txResult.existingId);
}

/**
 * Deletes a custom field from `characters.custom_fields`. Exclusively allowed for the GM.
 */
export async function deleteCharacterCustomField(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  characterId: string,
  rawKey: string
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);
  if (access.accessRole !== 'gm') {
    throw forbidden(
      'GM_ONLY_FIELD_FORBIDDEN',
      'Només el Director de Joc pot eliminar camps personalitzats.'
    );
  }

  const key = rawKey.trim();
  const txResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(characters)
      .where(and(eq(characters.id, characterId), eq(characters.campaignId, access.campaign.id)))
      .for('update')
      .limit(1);

    if (!existing) {
      throw notFound('CHARACTER_NOT_FOUND', 'Personatge no trobat dins d’aquesta campanya.');
    }

    const nextCustomFields = cloneJsonObject(existing.customFields);
    if (!Object.prototype.hasOwnProperty.call(nextCustomFields, key)) {
      throw notFound('CUSTOM_FIELD_NOT_FOUND', `No existeix cap camp personalitzat "${key}".`);
    }

    delete nextCustomFields[key];
    const nextUpdatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
    await tx
      .update(characters)
      .set({ customFields: nextCustomFields, updatedAt: nextUpdatedAt })
      .where(and(eq(characters.id, existing.id), eq(characters.campaignId, access.campaign.id)));

    const actor = resolveCampaignActorIds(ctx, access);
    const perms = normalizeFieldPermissions(existing.fieldPermissions);
    const existingNormalized = normalizeDnd5e2014Sheet(existing.sheetData, existing.name);
    const diffs = computeCharacterStateDiffs(
      {
        name: existing.name,
        memberId: existing.memberId,
        sheetData: existingNormalized,
        customFields: existing.customFields,
        fieldPermissions: perms,
        gmNotes: existing.gmNotes,
      },
      {
        name: existing.name,
        memberId: existing.memberId,
        sheetData: existingNormalized,
        customFields: nextCustomFields,
        fieldPermissions: perms,
        gmNotes: existing.gmNotes,
      }
    );

    const revisionBatch = await recordCharacterRevisionBatch(tx, {
      characterId: existing.id,
      campaignId: access.campaign.id,
      changedByUserId: actor.userId,
      changedByMemberId: actor.memberId,
      operation: 'character.custom_field_deleted',
      diffs,
      createdAt: nextUpdatedAt,
      metadata: { key },
    });

    await recordAuditLog(tx, {
      actorUserId: actor.userId,
      actorMemberId: actor.memberId,
      campaignId: access.campaign.id,
      action: 'character.custom_field_deleted',
      targetType: 'character',
      targetId: existing.id,
      metadata: { key, batchId: revisionBatch.batchId },
    });

    return { existingId: existing.id, key };
  });

  return getCampaignCharacter(db, ctx, campaignId, txResult.existingId);
}

export type CopyOwnerAssignmentStatus =
  | 'assigned_new_member'
  | 'assigned_reactivated_member'
  | 'assigned_existing_member'
  | 'assigned_self'
  | 'owner_is_target_gm'
  | 'unassigned_no_owner';

export interface CopyOwnerAssignment {
  status: CopyOwnerAssignmentStatus;
  userId: string | null;
  memberId: string | null;
  displayName: string | null;
}

/**
 * Selectively copies safe base configuration of a character into another authorized campaign
 * of the same game system. Always validates destination `creationConfig` and player limits.
 *
 * When executed by the destination campaign GM on a character owned by an active registered
 * user account, automatically ensures the owner's player membership in the destination campaign
 * and assigns the copied character to them within the SAME database transaction.
 */
export async function copyCharacterToCampaign(
  db: AppDatabase,
  ctx: AuthContext | null,
  sourceCampaignId: string,
  sourceCharacterId: string,
  input: CopyCharacterRequestInput
) {
  const sourceAccess = await assertCampaignAccess(db, ctx, sourceCampaignId);
  const targetAccess = await assertCampaignAccess(db, ctx, input.targetCampaignId);

  if (sourceAccess.campaign.systemId !== targetAccess.campaign.systemId) {
    throw badRequest(
      'INCOMPATIBLE_SYSTEM',
      'Només es pot copiar configuració entre campanyes del mateix sistema de joc.'
    );
  }

  const sourceChar = await getCampaignCharacter(db, ctx, sourceCampaignId, sourceCharacterId);
  if (sourceAccess.accessRole !== 'gm' && !sourceChar.isMine) {
    throw forbidden(
      'CHARACTER_COPY_FORBIDDEN',
      'Només pots copiar el teu propi personatge (o qualsevol si ets el Director de Joc).'
    );
  }

  if (!sourceChar.isMine && targetAccess.accessRole !== 'gm') {
    throw forbidden(
      'TARGET_CAMPAIGN_GM_REQUIRED',
      'Només el Director de Joc autoritzat de la campanya de destinació pot copiar i incorporar aquest personatge.'
    );
  }

  const resolvedName = (
    input.targetName?.trim() || (input.sections.identity ? sourceChar.name : '')
  ).trim();
  if (resolvedName.length < 1 || resolvedName.length > 100) {
    throw badRequest(
      'INVALID_CHARACTER_NAME',
      'Cal indicar un nom vàlid per al personatge a la campanya de destinació.'
    );
  }

  const targetCreationConfig = normalizeCampaignCreationConfig(
    targetAccess.campaign.creationConfig
  );
  const safeSourceSheet = normalizeDnd5e2014Sheet(sourceChar.sheetData, sourceChar.name);
  const copyPatch = buildSelectiveCharacterCopyPatch(
    safeSourceSheet,
    targetCreationConfig.startingLevel,
    input.sections,
    resolvedName
  );

  const isTargetGm = targetAccess.accessRole === 'gm';
  const allowOverride = isTargetGm && input.overrideLimit === true;
  const prepared = prepareCharacterBaseWrite(targetAccess, {
    name: resolvedName,
    sheetData: copyPatch,
    overrideLimit: allowOverride,
  });

  const copiedSections = Object.entries(input.sections)
    .filter(([, enabled]) => enabled)
    .map(([key]) => key);

  const txResult = await db.transaction(async (tx) => {
    const [sourceRow] = await tx
      .select({
        id: characters.id,
        memberId: characters.memberId,
      })
      .from(characters)
      .where(
        and(
          eq(characters.id, sourceCharacterId),
          eq(characters.campaignId, sourceAccess.campaign.id)
        )
      )
      .for('share')
      .limit(1);

    if (!sourceRow) {
      throw notFound('CHARACTER_NOT_FOUND', 'Personatge original no trobat dins la campanya d’origen.');
    }

    let resolvedTargetMemberId: string | null = null;
    let ownerAssignment: CopyOwnerAssignment;

    if (isTargetGm) {
      if (sourceRow.memberId === null) {
        resolvedTargetMemberId = null;
        ownerAssignment = {
          status: 'unassigned_no_owner',
          userId: null,
          memberId: null,
          displayName: null,
        };
      } else {
        const [ownerRow] = await tx
          .select({
            memberId: campaignMembers.id,
            userId: campaignMembers.userId,
            memberType: campaignMembers.memberType,
            userIdRef: users.id,
            userStatus: users.status,
            userRole: users.role,
            userDisplayName: users.displayName,
          })
          .from(campaignMembers)
          .leftJoin(users, eq(campaignMembers.userId, users.id))
          .where(
            and(
              eq(campaignMembers.id, sourceRow.memberId),
              eq(campaignMembers.campaignId, sourceAccess.campaign.id)
            )
          )
          .limit(1);

        if (!ownerRow || ownerRow.userId === null || ownerRow.memberType !== 'registered') {
          throw badRequest(
            'OWNER_ACCOUNT_REQUIRED',
            'El propietari del personatge original no disposa d’un compte d’usuari registrat identificable. Cal vincular l’accés de convidat a un compte abans de copiar-lo a una altra campanya.'
          );
        }

        if (
          !ownerRow.userIdRef ||
          ownerRow.userStatus !== 'active' ||
          ownerRow.userRole === 'admin'
        ) {
          throw forbidden(
            'OWNER_ACCOUNT_INVALID',
            'El compte d’usuari propietari del personatge original no és vàlid o no està actiu per incorporar-lo com a jugador.'
          );
        }

        if (ownerRow.userId === targetAccess.campaign.gmUserId) {
          resolvedTargetMemberId = null;
          ownerAssignment = {
            status: 'owner_is_target_gm',
            userId: ownerRow.userId,
            memberId: null,
            displayName: ownerRow.userDisplayName ?? null,
          };
        } else {
          const membership = await ensureRegisteredCampaignMembership(tx, {
            campaignId: targetAccess.campaign.id,
            user: {
              id: ownerRow.userId,
              displayName: ownerRow.userDisplayName!,
            },
          });

          if (membership.outcome !== 'existing') {
            await recordAuditLog(tx, {
              actorUserId: ctx?.kind === 'user' ? ctx.user.id : null,
              campaignId: targetAccess.campaign.id,
              action: 'campaign_member.auto_joined_from_copy',
              targetType: 'campaign_member',
              targetId: membership.member.id,
              metadata: {
                outcome: membership.outcome,
                ownerUserId: ownerRow.userId,
                sourceCampaignId,
                sourceCharacterId,
              },
            });
          }

          resolvedTargetMemberId = membership.member.id;
          ownerAssignment = {
            status:
              membership.outcome === 'created'
                ? 'assigned_new_member'
                : membership.outcome === 'reactivated'
                  ? 'assigned_reactivated_member'
                  : 'assigned_existing_member',
            userId: ownerRow.userId,
            memberId: membership.member.id,
            displayName: membership.member.displayName,
          };
        }
      }
    } else {
      resolvedTargetMemberId = targetAccess.member!.id;
      ownerAssignment = {
        status: 'assigned_self',
        userId: ctx?.kind === 'user' ? ctx.user.id : null,
        memberId: targetAccess.member!.id,
        displayName: targetAccess.member!.displayName,
      };
    }

    const targetActor = resolveCampaignActorIds(ctx, targetAccess);
    const inserted = await insertPreparedCharacterInTx(
      tx,
      targetAccess,
      ctx,
      prepared,
      resolvedTargetMemberId,
      allowOverride,
      {
        operation: 'character.copied_from_campaign',
        reason: input.reason,
        sessionRef: input.sessionRef,
        metadata: {
          sourceCampaignId,
          sourceCharacterId,
          copiedSections,
        },
      }
    );

    await recordAuditLog(tx, {
      actorUserId: targetActor.userId,
      actorMemberId: targetActor.memberId,
      campaignId: input.targetCampaignId,
      action: 'character.copied_from_campaign',
      targetType: 'character',
      targetId: inserted.id,
      metadata: {
        sourceCampaignId,
        sourceCharacterId,
        ownerAssignmentStatus: ownerAssignment.status,
        assignedMemberId: resolvedTargetMemberId,
        copiedSections,
      },
    });

    return { inserted, ownerAssignment };
  });

  const character = formatCreatedCharacterResponse(txResult.inserted, prepared, isTargetGm);

  return {
    character,
    sourceCampaignId,
    sourceCharacterId,
    targetCampaignId: input.targetCampaignId,
    ownerAssignment: txResult.ownerAssignment,
  };
}

export interface CharacterRevisionHistoryAuthor {
  userId: string | null;
  memberId: string | null;
  displayName: string;
  isGm: boolean;
}

export interface CharacterRevisionHistoryDiffItem {
  fieldPath: string;
  fieldLabelCa: string;
  previousValue: unknown;
  newValue: unknown;
}

export interface CharacterRevisionHistoryBatchItem {
  batchId: string;
  versionNumber: number;
  isLatest: boolean;
  operation: CharacterRevisionOperation;
  operationLabelCa: string;
  createdAt: Date;
  author: CharacterRevisionHistoryAuthor;
  reason: string | null;
  sessionRef: string | null;
  changedFields: string[];
  changedFieldLabelsCa: string[];
  metadata: Record<string, unknown>;
  canRestoreBefore: boolean;
  diffs: CharacterRevisionHistoryDiffItem[];
}

/**
 * Returns the grouped revision history of a character strictly for the campaign GM.
 * Players, guests, and unauthorized GMs always receive 403 Forbidden.
 */
export async function listCharacterRevisionHistory(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  characterId: string
): Promise<{
  characterId: string;
  characterName: string;
  currentUpdatedAt: Date;
  totalBatches: number;
  batches: CharacterRevisionHistoryBatchItem[];
}> {
  const access = await assertCampaignAccess(db, ctx, campaignId);
  if (access.accessRole !== 'gm') {
    throw forbidden(
      'GM_ONLY_HISTORY_FORBIDDEN',
      'Només el Director de Joc pot consultar l’historial de revisions d’un personatge.'
    );
  }

  const [existing] = await db
    .select({
      id: characters.id,
      name: characters.name,
      updatedAt: characters.updatedAt,
    })
    .from(characters)
    .where(and(eq(characters.id, characterId), eq(characters.campaignId, access.campaign.id)))
    .limit(1);

  if (!existing) {
    throw notFound('CHARACTER_NOT_FOUND', 'Personatge no trobat dins d’aquesta campanya.');
  }

  const rawRows = await db
    .select()
    .from(characterRevisions)
    .where(
      and(
        eq(characterRevisions.characterId, existing.id),
        eq(characterRevisions.campaignId, access.campaign.id)
      )
    )
    .orderBy(asc(characterRevisions.createdAt));

  const grouped = groupCharacterRevisionBatches(rawRows);
  const userIds = Array.from(
    new Set(grouped.map((b) => b.changedByUserId).filter((v): v is string => Boolean(v)))
  );
  const memberIds = Array.from(
    new Set(grouped.map((b) => b.changedByMemberId).filter((v): v is string => Boolean(v)))
  );

  const userNameMap = new Map<string, string>();
  if (userIds.length > 0) {
    const userRows = await db
      .select({ id: users.id, displayName: users.displayName })
      .from(users)
      .where(inArray(users.id, userIds));
    for (const u of userRows) {
      userNameMap.set(u.id, u.displayName);
    }
  }

  const memberNameMap = new Map<string, string>();
  if (memberIds.length > 0) {
    const memberRows = await db
      .select({ id: campaignMembers.id, displayName: campaignMembers.displayName })
      .from(campaignMembers)
      .where(inArray(campaignMembers.id, memberIds));
    for (const m of memberRows) {
      memberNameMap.set(m.id, m.displayName);
    }
  }

  const totalBatches = grouped.length;
  const items: CharacterRevisionHistoryBatchItem[] = grouped.map((batch, idx) => {
    const isGmAuthor =
      batch.changedByMemberId === null &&
      batch.changedByUserId !== null &&
      batch.changedByUserId === access.campaign.gmUserId;
    const displayName =
      (batch.changedByUserId ? userNameMap.get(batch.changedByUserId) : undefined) ??
      (batch.changedByMemberId ? memberNameMap.get(batch.changedByMemberId) : undefined) ??
      (isGmAuthor ? 'Director de Joc' : 'Usuari desconegut');

    const isInitialBatch =
      batch.operation === 'character.base_created' ||
      batch.operation === 'character.copied_from_campaign';

    return {
      batchId: batch.batchId,
      versionNumber: idx + 1,
      isLatest: idx === totalBatches - 1,
      operation: batch.operation,
      operationLabelCa: formatRevisionOperationLabelCa(batch.operation),
      createdAt: batch.createdAt,
      author: {
        userId: batch.changedByUserId,
        memberId: batch.changedByMemberId,
        displayName,
        isGm: isGmAuthor,
      },
      reason: batch.reason,
      sessionRef: batch.sessionRef,
      changedFields: batch.changedFields,
      changedFieldLabelsCa: batch.changedFields.map(formatRevisionFieldLabelCa),
      metadata: batch.metadata,
      canRestoreBefore: !isInitialBatch,
      diffs: batch.diffs.map((d) => ({
        fieldPath: d.fieldPath,
        fieldLabelCa: formatRevisionFieldLabelCa(d.fieldPath),
        previousValue: d.previousValue,
        newValue: d.newValue,
      })),
    };
  });

  return {
    characterId: existing.id,
    characterName: existing.name,
    currentUpdatedAt: existing.updatedAt,
    totalBatches,
    batches: items.reverse(),
  };
}

/**
 * Non-destructively restores a character to the complete coherent state captured at a prior
 * revision batch (strictly GM-only, row-locked, Zod-validated, and logged as a new revision).
 * Prior revisions are NEVER deleted or mutated.
 */
export async function restoreCharacterRevision(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string,
  characterId: string,
  input: RestoreCharacterRevisionRequestInput
) {
  const access = await assertCampaignAccess(db, ctx, campaignId);
  if (access.accessRole !== 'gm') {
    throw forbidden(
      'GM_ONLY_RESTORE_FORBIDDEN',
      'Només el Director de Joc pot restaurar versions anteriors d’un personatge.'
    );
  }

  const creationConfig = normalizeCampaignCreationConfig(access.campaign.creationConfig);
  const systemDef = getGameSystem(access.campaign.systemId);
  if (!systemDef) {
    throw badRequest('SYSTEM_NOT_REGISTERED', 'Sistema de rol no registrat al domini.');
  }

  const txResult = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(characters)
      .where(and(eq(characters.id, characterId), eq(characters.campaignId, access.campaign.id)))
      .for('update')
      .limit(1);

    if (!existing) {
      throw notFound('CHARACTER_NOT_FOUND', 'Personatge no trobat dins d’aquesta campanya.');
    }

    if (
      input.expectedUpdatedAt !== undefined &&
      !matchesExpectedUpdatedAt(existing.updatedAt, input.expectedUpdatedAt)
    ) {
      throw conflict(
        'STALE_CHARACTER_STATE',
        'Les dades del personatge han canviat des de l’última càrrega. Recarrega la fitxa abans de restaurar una versió.'
      );
    }

    const rawRows = await tx
      .select()
      .from(characterRevisions)
      .where(
        and(
          eq(characterRevisions.characterId, existing.id),
          eq(characterRevisions.campaignId, access.campaign.id)
        )
      )
      .orderBy(asc(characterRevisions.createdAt));

    const grouped = groupCharacterRevisionBatches(rawRows);
    const targetIdx = grouped.findIndex((b) => b.batchId === input.targetBatchId);
    if (targetIdx === -1) {
      throw notFound('REVISION_NOT_FOUND', 'La revisió indicada no existeix per a aquest personatge.');
    }
    const targetBatch = grouped[targetIdx];
    const targetVersionNumber = targetIdx + 1;

    if (
      input.position === 'before' &&
      (targetBatch.operation === 'character.base_created' ||
        targetBatch.operation === 'character.copied_from_campaign')
    ) {
      throw badRequest(
        'CANNOT_RESTORE_BEFORE_CREATION',
        'No es pot restaurar l’estat anterior a la creació del personatge.'
      );
    }

    const currentPermissions = normalizeFieldPermissions(existing.fieldPermissions);
    const currentNormalizedSheet = normalizeDnd5e2014Sheet(existing.sheetData, existing.name);
    const currentSnapshot: CharacterRevisionStateSnapshot = {
      name: existing.name,
      memberId: existing.memberId,
      sheetData: currentNormalizedSheet,
      customFields: cloneJsonObject(existing.customFields),
      fieldPermissions: currentPermissions,
      gmNotes: existing.gmNotes,
    };

    const candidate = reconstructCharacterStateFromRevisions({
      currentState: currentSnapshot,
      rows: rawRows,
      targetBatchId: input.targetBatchId,
      position: input.position,
    });

    const nextName = candidate.name.trim();
    if (nextName.length < 1 || nextName.length > 100) {
      throw badRequest(
        'INVALID_CHARACTER_NAME',
        'El nom del personatge a la versió seleccionada no és vàlid.'
      );
    }

    const normalizedCandidateSheet = normalizeDnd5e2014Sheet(candidate.sheetData, nextName);
    normalizedCandidateSheet.generalInfo.name = nextName;
    const sheetCheck = dnd5e2014SheetSchema.safeParse(normalizedCandidateSheet);
    if (!sheetCheck.success) {
      throw badRequest(
        'INVALID_CHARACTER_SHEET',
        sheetCheck.error.issues[0]?.message ??
          'La fitxa reconstruïda no compleix l’esquema oficial de D&D 5e (2014).',
        sheetCheck.error.issues
      );
    }
    const validatedSheet = sheetCheck.data as Dnd5e2014SheetData;

    // Validate restored custom fields defensively
    const nextCustomFields: Record<string, unknown> = {};
    for (const [rawKey, rawVal] of Object.entries(candidate.customFields ?? {})) {
      const cleanKey = rawKey.trim();
      if (!cleanKey) continue;
      if (isStructuredCustomField(rawVal)) {
        const validatedKey = validateCustomFieldKey(cleanKey);
        const validatedValue = validateCustomFieldValueForType(rawVal.type, rawVal.value);
        nextCustomFields[validatedKey] = {
          _rolField: 1,
          label: rawVal.label.trim() || validatedKey,
          type: rawVal.type,
          value: validatedValue,
          visibility: rawVal.visibility,
          playerEditable: rawVal.visibility === 'gm_only' ? false : Boolean(rawVal.playerEditable),
        } satisfies StructuredCustomFieldEntry;
      } else if (rawVal !== null && rawVal !== undefined) {
        nextCustomFields[cleanKey] = rawVal;
      }
    }

    const nextFieldPermissions = normalizeFieldPermissions(candidate.fieldPermissions);
    const nextGmNotes = typeof candidate.gmNotes === 'string' ? candidate.gmNotes : '';

    const warnings: string[] = [];
    let nextMemberId: string | null = candidate.memberId;
    if (nextMemberId !== null) {
      const [activeMember] = await tx
        .select({ id: campaignMembers.id })
        .from(campaignMembers)
        .where(
          and(
            eq(campaignMembers.id, nextMemberId),
            eq(campaignMembers.campaignId, access.campaign.id),
            eq(campaignMembers.status, 'active')
          )
        )
        .limit(1);

      if (!activeMember) {
        let fallbackMemberId: string | null = null;
        if (existing.memberId !== null) {
          const [currentActive] = await tx
            .select({ id: campaignMembers.id })
            .from(campaignMembers)
            .where(
              and(
                eq(campaignMembers.id, existing.memberId),
                eq(campaignMembers.campaignId, access.campaign.id),
                eq(campaignMembers.status, 'active')
              )
            )
            .limit(1);
          fallbackMemberId = currentActive?.id ?? null;
        }
        nextMemberId = fallbackMemberId;
        warnings.push(
          'El propietari d’aquella versió ja no és membre actiu de la campanya; s’ha mantingut la titularitat vigent.'
        );
      }
    }

    const creationValidation = validateCharacterAgainstCampaignConfig(
      validatedSheet,
      creationConfig,
      { isGm: true, isCreation: false }
    );
    warnings.push(...creationValidation.warnings);

    if (validatedSheet.raceAndClass.classes.length >= 2) {
      const mcCheck = validateMulticlassPrerequisites(
        validatedSheet.raceAndClass.classes,
        validatedSheet.abilities
      );
      if (!mcCheck.eligible) {
        warnings.push(...mcCheck.unmetRequirements);
      }
    }

    const finalSnapshot: CharacterRevisionStateSnapshot = {
      name: nextName,
      memberId: nextMemberId,
      sheetData: validatedSheet,
      customFields: nextCustomFields,
      fieldPermissions: nextFieldPermissions,
      gmNotes: nextGmNotes,
    };

    const diffs = computeCharacterStateDiffs(currentSnapshot, finalSnapshot);
    if (diffs.length === 0) {
      throw badRequest(
        'REVISION_ALREADY_CURRENT',
        'La fitxa ja es troba exactament en l’estat d’aquesta versió.'
      );
    }

    const nextUpdatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
    const updatedRows = await tx
      .update(characters)
      .set({
        name: nextName,
        schemaVersion: systemDef.schemaVersion,
        sheetData: validatedSheet,
        customFields: nextCustomFields,
        fieldPermissions: nextFieldPermissions,
        gmNotes: nextGmNotes,
        memberId: nextMemberId,
        updatedAt: nextUpdatedAt,
      })
      .where(
        and(
          eq(characters.id, existing.id),
          eq(characters.campaignId, access.campaign.id),
          matchesCurrentUpdatedAtSql(existing.updatedAt)
        )
      )
      .returning({ id: characters.id });

    if (updatedRows.length === 0) {
      throw conflict(
        'STALE_CHARACTER_STATE',
        'S’ha detectat una actualització concurrent sobre aquest personatge. Recarrega la fitxa abans de tornar a restaurar.'
      );
    }

    const actor = resolveCampaignActorIds(ctx, access);
    const defaultReason =
      input.position === 'before'
        ? `Restauració de l’estat previ a la versió #${targetVersionNumber}`
        : `Restauració de la versió #${targetVersionNumber}`;
    const resolvedReason = input.reason?.trim() || defaultReason;

    const revisionBatch = await recordCharacterRevisionBatch(tx, {
      characterId: existing.id,
      campaignId: access.campaign.id,
      changedByUserId: actor.userId,
      changedByMemberId: actor.memberId,
      operation: 'character.revision_restored',
      diffs,
      reason: resolvedReason,
      sessionRef: input.sessionRef,
      createdAt: nextUpdatedAt,
      metadata: {
        restoredFromBatchId: targetBatch.batchId,
        restoredVersionNumber: targetVersionNumber,
        position: input.position,
      },
    });

    await recordAuditLog(tx, {
      actorUserId: actor.userId,
      actorMemberId: actor.memberId,
      campaignId: access.campaign.id,
      action: 'character.revision_restored',
      targetType: 'character',
      targetId: existing.id,
      metadata: {
        batchId: revisionBatch.batchId,
        restoredFromBatchId: targetBatch.batchId,
        restoredVersionNumber: targetVersionNumber,
        position: input.position,
        changedFields: revisionBatch.changedFields,
      },
    });

    if (existing.memberId !== nextMemberId) {
      await recordAuditLog(tx, {
        actorUserId: actor.userId,
        actorMemberId: actor.memberId,
        campaignId: access.campaign.id,
        action: 'character.owner_changed',
        targetType: 'character',
        targetId: existing.id,
        metadata: {
          batchId: revisionBatch.batchId,
          previousMemberId: existing.memberId,
          newMemberId: nextMemberId,
          reason: 'revision_restore',
        },
      });
    }

    return {
      existingId: existing.id,
      newBatchId: revisionBatch.batchId,
      restoredFromBatchId: targetBatch.batchId,
      restoredVersionNumber: targetVersionNumber,
      warnings: Array.from(new Set(warnings)),
    };
  });

  const character = await getCampaignCharacter(db, ctx, campaignId, txResult.existingId);
  return {
    character: {
      ...character,
      warnings: txResult.warnings,
    },
    newBatchId: txResult.newBatchId,
    restoredFromBatchId: txResult.restoredFromBatchId,
    restoredVersionNumber: txResult.restoredVersionNumber,
  };
}
