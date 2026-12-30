import { randomInt, randomUUID } from 'node:crypto';
import { and, asc, desc, eq, isNull, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { auditLogs, campaignMembers, characters } from '@/db/schema';
import type { AppDatabase } from '@/db/types';
import { normalizeCampaignCreationConfig } from '@/domain/campaigns/creation-config';
import { badRequest } from '@/domain/errors';
import {
  ABILITY_KEYS,
  calculateTotalLevel,
  computeProgression,
  getRaceEntry,
  getSubraceEntry,
  matchesRolledAbilityTotals,
  roll4d6DropLowestSet,
  type Dnd5e2014SheetData,
  type RolledAbilityResult,
} from '@/domain/systems/dnd5e-2014';
import { assertCampaignAccess, type CampaignAccessResult } from '../auth/policies';
import type { AuthContext } from '../auth/session';
import { recordAuditLog } from './audit-service';

const ABILITY_ROLL_ACTION = 'character.abilities_rolled';

interface StoredAbilityRoll {
  id: string;
  results: RolledAbilityResult[];
}

/** Serializes rolling and creation for one player, so a roll is neither duplicated nor used twice. */
async function lockMember(tx: AppDatabase, memberId: string): Promise<void> {
  await tx
    .select({ id: campaignMembers.id })
    .from(campaignMembers)
    .where(eq(campaignMembers.id, memberId))
    .for('no key update');
}

/**
 * Finds the actor's current roll: one not tied to any existing character. Deleting a character
 * frees its roll again, so a player cannot fish for better scores by deleting and recreating.
 */
async function findAvailableRoll(
  tx: AppDatabase,
  access: CampaignAccessResult
): Promise<StoredAbilityRoll | null> {
  const usage = alias(auditLogs, 'ability_roll_usage');
  const [row] = await tx
    .select({ id: auditLogs.targetId, metadata: auditLogs.metadata })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.campaignId, access.campaign.id),
        eq(auditLogs.action, ABILITY_ROLL_ACTION),
        access.member
          ? eq(auditLogs.actorMemberId, access.member.id)
          : and(
              eq(auditLogs.actorUserId, access.campaign.gmUserId),
              isNull(auditLogs.actorMemberId)
            ),
        notExists(
          tx
            .select({ one: sql`1` })
            .from(usage)
            .innerJoin(characters, sql`${characters.id}::text = ${usage.targetId}`)
            .where(
              and(
                eq(usage.campaignId, access.campaign.id),
                eq(usage.action, 'character.base_created'),
                sql`${usage.metadata}->>'abilityRollId' = ${auditLogs.targetId}`
              )
            )
        )
      )
    )
    // Players always get their oldest free roll; the GM may re-roll, so their latest one counts.
    .orderBy(access.member ? asc(auditLogs.createdAt) : desc(auditLogs.createdAt))
    .limit(1);

  if (!row?.id) return null;
  return { id: row.id, results: row.metadata.results as RolledAbilityResult[] };
}

/**
 * Rolls 6 × 4d6 (drop lowest) on the server and stores the result in the audit log.
 * A player with an unused roll gets that same roll back instead of a new one.
 */
export async function rollCreationAbilities(
  db: AppDatabase,
  ctx: AuthContext | null,
  campaignId: string
): Promise<{ results: RolledAbilityResult[]; reused: boolean }> {
  const access = await assertCampaignAccess(db, ctx, campaignId);
  const config = normalizeCampaignCreationConfig(access.campaign.creationConfig);
  if (config.abilityScoreMethod !== 'rolled_4d6_drop_lowest') {
    throw badRequest(
      'ABILITY_ROLL_NOT_ENABLED',
      'Aquesta campanya no utilitza la tirada 4d6 per generar característiques.'
    );
  }

  return db.transaction(async (tx) => {
    if (access.member) {
      await lockMember(tx, access.member.id);
      const existing = await findAvailableRoll(tx, access);
      if (existing) return { results: existing.results, reused: true };
    }

    const results = roll4d6DropLowestSet(() => randomInt(1, 7));
    await recordAuditLog(tx, {
      actorUserId: ctx?.kind === 'user' ? ctx.user.id : null,
      actorMemberId: access.member?.id ?? null,
      campaignId: access.campaign.id,
      action: ABILITY_ROLL_ACTION,
      targetType: 'ability_roll',
      targetId: randomUUID(),
      metadata: { results },
    });
    return { results, reused: false };
  });
}

/**
 * Checks a new character's scores against the actor's stored roll, inside the creation
 * transaction. Returns the roll id to record as used. Mismatches are rejected for players in
 * every freedom mode; the GM keeps their authority to deviate and only gets a warning.
 */
export async function claimAbilityRollInTx(
  tx: AppDatabase,
  access: CampaignAccessResult,
  sheet: Dnd5e2014SheetData
): Promise<{ abilityRollId: string | null; warning: string | null }> {
  const config = normalizeCampaignCreationConfig(access.campaign.creationConfig);
  if (
    config.abilityScoreMethod !== 'rolled_4d6_drop_lowest' ||
    ABILITY_KEYS.every((key) => sheet.abilities[key] === null)
  ) {
    return { abilityRollId: null, warning: null };
  }

  if (access.member) await lockMember(tx, access.member.id);
  const roll = await findAvailableRoll(tx, access);

  if (roll) {
    const race = getRaceEntry(sheet.raceAndClass.race);
    const matches = matchesRolledAbilityTotals(
      sheet.abilities,
      roll.results.map((r) => r.total),
      race,
      getSubraceEntry(race, sheet.raceAndClass.subrace),
      computeProgression(sheet, calculateTotalLevel(sheet)).unlockedAsiCount
    );
    if (matches) return { abilityRollId: roll.id, warning: null };
  }

  const message = roll
    ? 'Les característiques no corresponen a la tirada 4d6 feta al servidor.'
    : 'Cal fer la tirada 4d6 al servidor abans d’assignar les característiques.';
  if (access.accessRole === 'gm') return { abilityRollId: null, warning: message };
  throw badRequest(roll ? 'ABILITY_ROLL_MISMATCH' : 'ABILITY_ROLL_REQUIRED', message);
}
