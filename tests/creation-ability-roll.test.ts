import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb, type TestDbHandle } from '@/db';
import { auditLogs } from '@/db/schema';
import type { CampaignCreationConfig } from '@/domain/campaigns/creation-config';
import {
  ABILITY_KEYS,
  createCharacterRequestSchema,
  matchesRolledAbilityTotals,
  roll4d6DropLowestSet,
  type AbilityKey,
} from '@/domain/systems/dnd5e-2014';
import { resolveSession, type AuthContext } from '@/server/auth/session';
import { rollCreationAbilities } from '@/server/services/ability-roll-service';
import { createCampaign, updateCampaignCharacterRules } from '@/server/services/campaign-service';
import { createCharacterBase, deleteCampaignCharacter } from '@/server/services/character-service';
import { acceptPlayerInvitation, createPlayerInvitation } from '@/server/services/player-invitation-service';
import { bootstrapAdmin, createInvitedGm } from './helpers';

function assign(totals: readonly number[]): Record<AbilityKey, number> {
  return Object.fromEntries(ABILITY_KEYS.map((k, i) => [k, totals[i]])) as Record<AbilityKey, number>;
}

/** Changes one value so it is no longer the rolled set, while staying within 3–18. */
function tamper(totals: readonly number[]): number[] {
  const next = [...totals];
  next[5] = next[5] < 18 ? next[5] + 1 : 17;
  return next;
}

describe('Tirada 4d6 de creació al servidor', () => {
  let handle: TestDbHandle;
  let gmCtx: AuthContext;

  beforeAll(async () => {
    handle = await createTestDb();
    const admin = await bootstrapAdmin(handle.db);
    gmCtx = (await createInvitedGm(handle.db, admin.ctx, 'gm.4d6@rol.test', 'GM 4d6')).ctx;
  });
  afterAll(() => handle.close());

  async function setup(
    config: Partial<CampaignCreationConfig> = {},
    maxCharactersPerPlayer: number | null = null
  ) {
    const { db } = handle;
    const camp = await createCampaign(db, gmCtx, { name: 'Campanya 4d6', systemId: 'dnd5e-2014' });
    await updateCampaignCharacterRules(db, gmCtx, camp.id, {
      creationConfig: { freedomMode: 'strict', abilityScoreMethod: 'rolled_4d6_drop_lowest', ...config },
      maxCharactersPerPlayer,
    });
    const join = async (alias: string) => {
      const inv = await createPlayerInvitation(db, gmCtx, camp.id);
      const acc = await acceptPlayerInvitation(db, inv.rawToken, { mode: 'guest', displayName: alias });
      return (await resolveSession(db, acc.rawToken))!;
    };
    return { db, campId: camp.id, player: await join('Ona'), join };
  }

  const totalsOf = (roll: { results: { total: number }[] }) => roll.results.map((r) => r.total);

  it('descarta el dau més baix i suma els altres tres', () => {
    const seq = [6, 1, 5, 4, ...Array(20).fill(2)];
    const [first, second] = roll4d6DropLowestSet(() => seq.shift()!);
    expect(first).toEqual({ total: 15, dice: [6, 1, 5, 4], dropped: 1 });
    expect(second).toEqual({ total: 6, dice: [2, 2, 2, 2], dropped: 2 });
  });

  it('només admet millores de nivell sobre els valors tirats', () => {
    const pool = [15, 14, 13, 12, 10, 8];
    const raised = assign([17, 14, 13, 12, 10, 8]);
    expect(matchesRolledAbilityTotals(raised, pool, undefined, undefined, 0)).toBe(false);
    expect(matchesRolledAbilityTotals(raised, pool, undefined, undefined, 1)).toBe(true);
  });

  it('genera i desa la tirada, i no en dona cap de nova mentre no s’hagi fet servir', async () => {
    const { db, campId, player, join } = await setup();
    const rolls = await Promise.all([1, 2, 3].map(() => rollCreationAbilities(db, player, campId)));
    expect(rolls.filter((r) => !r.reused)).toHaveLength(1);
    expect(rolls[1].results).toEqual(rolls[0].results);
    expect(rolls[2].results).toEqual(rolls[0].results);
    for (const r of rolls[0].results) {
      expect(r.dice.every((d) => Number.isInteger(d) && d >= 1 && d <= 6)).toBe(true);
      expect(r.dropped).toBe(Math.min(...r.dice));
      expect(r.total).toBe(r.dice.reduce((a, b) => a + b, 0) - r.dropped);
    }
    expect((await rollCreationAbilities(db, await join('Pau'), campId)).reused).toBe(false);
    const stored = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.campaignId, campId), eq(auditLogs.action, 'character.abilities_rolled')));
    expect(stored).toHaveLength(2);
  });

  it('accepta qualsevol assignació de la tirada, amb bonificadors racials', async () => {
    const { db, campId, player } = await setup();
    const totals = totalsOf(await rollCreationAbilities(db, player, campId)).reverse();
    const abilities = assign(totals);
    abilities.dex += 2; // Elf
    abilities.wis += 1; // Elf del Bosc
    const created = await createCharacterBase(db, player, campId, {
      name: 'Elfa',
      sheetData: { raceAndClass: { race: 'Elf', subrace: 'wood-elf' }, abilities },
    });
    expect(created.sheetData.abilities).toEqual(abilities);
  });

  it.each(['strict', 'guided', 'free'] as const)(
    'rebutja resultats absents o manipulats en mode %s',
    async (freedomMode) => {
      const { db, campId, player, join } = await setup({ freedomMode });
      const create = (ctx: AuthContext, totals: number[]) =>
        createCharacterBase(db, ctx, campId, { name: 'X', sheetData: { abilities: assign(totals) } });

      await expect(create(player, Array(6).fill(18))).rejects.toMatchObject({
        code: 'ABILITY_ROLL_REQUIRED',
      });
      const totals = totalsOf(await rollCreationAbilities(db, player, campId));
      await expect(create(player, tamper(totals))).rejects.toMatchObject({
        code: 'ABILITY_ROLL_MISMATCH',
      });
      // La tirada d'un altre jugador no serveix
      await expect(create(await join('Altri'), totals)).rejects.toMatchObject({
        code: 'ABILITY_ROLL_REQUIRED',
      });
      // Un intent rebutjat no gasta la tirada
      await expect(create(player, totals)).resolves.toBeDefined();
    }
  );

  it('no deixa enviar resultats de daus des del client', () => {
    const results = Array(6).fill({ total: 18, dice: [6, 6, 6, 6], dropped: 6 });
    expect(createCharacterRequestSchema.safeParse({ name: 'X', results }).success).toBe(false);
    expect(createCharacterRequestSchema.safeParse({ name: 'X', abilityRollId: 'x' }).success).toBe(false);
  });

  it('una tirada serveix per a un sol personatge, i eliminar-lo no en dona una de nova', async () => {
    const { db, campId, player } = await setup();
    const roll = await rollCreationAbilities(db, player, campId);
    const input = (name: string) => ({ name, sheetData: { abilities: assign(totalsOf(roll)) } });

    const attempts = await Promise.allSettled([
      createCharacterBase(db, player, campId, input('A')),
      createCharacterBase(db, player, campId, input('B')),
    ]);
    const ok = attempts.filter((a) => a.status === 'fulfilled');
    expect(ok).toHaveLength(1);
    expect(attempts.find((a) => a.status === 'rejected')).toMatchObject({
      reason: { code: 'ABILITY_ROLL_REQUIRED' },
    });

    const created = ok[0].value;
    await deleteCampaignCharacter(db, player, campId, created.id, created.name);
    const again = await rollCreationAbilities(db, player, campId);
    expect(again).toEqual({ results: roll.results, reused: true });

    await createCharacterBase(db, player, campId, input('C'));
    expect((await rollCreationAbilities(db, player, campId)).reused).toBe(false);
  });

  it('només permet tirar als membres i amb el mètode 4d6 actiu', async () => {
    const rolled = await setup();
    const pointBuy = await setup({ abilityScoreMethod: 'point_buy' });
    await expect(
      rollCreationAbilities(pointBuy.db, pointBuy.player, pointBuy.campId)
    ).rejects.toMatchObject({ code: 'ABILITY_ROLL_NOT_ENABLED' });
    await expect(
      rollCreationAbilities(rolled.db, pointBuy.player, rolled.campId)
    ).rejects.toMatchObject({ status: 403 });
    await expect(rollCreationAbilities(rolled.db, null, rolled.campId)).rejects.toMatchObject({
      status: 401,
    });
  });

  it('el GM pot tornar a tirar i desviar-se’n amb un avís', async () => {
    const { db, campId } = await setup();
    await rollCreationAbilities(db, gmCtx, campId);
    const second = await rollCreationAbilities(db, gmCtx, campId);
    expect(second.reused).toBe(false);
    const totals = totalsOf(second);
    const deviated = await createCharacterBase(db, gmCtx, campId, {
      name: 'PNJ',
      sheetData: { abilities: assign(tamper(totals)) },
    });
    expect(deviated.warnings.join()).toContain('tirada 4d6');
    const exact = await createCharacterBase(db, gmCtx, campId, {
      name: 'PNJ 2',
      sheetData: { abilities: assign(totals) },
    });
    expect(exact.warnings.join()).not.toContain('tirada 4d6');
  });
});
