import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createTestDb } from '@/db';
import {
  buildSelectiveCharacterCopyPatch,
  canPlayerEditCustomField,
  characterRestRequestSchema,
  copyCharacterRequestSchema,
  createEmptyDnd5e2014Sheet,
  customFieldCreateSchema,
  executeVirtualDiceRoll,
  normalizeCustomFieldsList,
  normalizeFieldPermissions,
  sanitizeCustomFieldsForViewer,
  validateCustomFieldKey,
  validateCustomFieldValueForType,
  virtualDiceRollRequestSchema,
  type Dnd5e2014SheetData,
} from '@/domain/systems/dnd5e-2014';
import { resolveSession } from '@/server/auth/session';
import {
  createCampaign,
  updateCampaignCharacterRules,
} from '@/server/services/campaign-service';
import {
  applyCharacterRest,
  copyCharacterToCampaign,
  createCharacterBase,
  deleteCharacterCustomField,
  getCampaignCharacter,
  rollCharacterVirtualDice,
  updateCharacterBase,
  upsertCharacterCustomField,
} from '@/server/services/character-service';
import {
  acceptPlayerInvitation,
  createPlayerInvitation,
} from '@/server/services/player-invitation-service';
import { CharacterHeader } from '@/components/characters/CharacterHeader';
import { CopyCharacterModal } from '@/components/characters/CopyCharacterModal';
import { CustomFieldsCard } from '@/components/characters/CustomFieldsCard';
import { RestModal } from '@/components/characters/RestModal';
import { VirtualDiceModal } from '@/components/characters/VirtualDiceModal';
import { buildSheetAccessContext } from '@/components/characters/sheet-permissions';
import type { CharacterSheetRecord } from '@/components/characters/types';
import { bootstrapAdmin, createInvitedGm } from './helpers';

function seqRng(values: number[]): () => number {
  let idx = 0;
  return () => {
    const val = values[idx % values.length];
    idx += 1;
    return val;
  };
}

describe('Fase 3 (Increment 3C.4): Descansos, dau virtual, camps personalitzats i còpia selectiva', () => {
  it('valida el domini pur del dau virtual, camps personalitzats i còpia selectiva', () => {
    // 1. Dau virtual desactivat -> 403
    expect(() =>
      executeVirtualDiceRoll({
        virtualDiceEnabled: false,
        dieSides: 20,
        count: 1,
        modifier: 3,
      })
    ).toThrowError(/desactivat/i);

    // 2. d4, d6, d8, d10, d12 amb modificadors
    for (const sides of [4, 6, 8, 10, 12] as const) {
      const rolled = executeVirtualDiceRoll({
        virtualDiceEnabled: true,
        dieSides: sides,
        count: 2,
        modifier: 2,
        rng: seqRng([0, 0.999]),
      });
      expect(rolled.dice).toEqual([1, sides]);
      expect(rolled.total).toBe(1 + sides + 2);
      expect(rolled.isCriticalHit).toBe(false);
      expect(rolled.isCriticalMiss).toBe(false);
    }

    // 3. Avantatge/desavantatge només per a 1d20
    expect(() =>
      executeVirtualDiceRoll({
        virtualDiceEnabled: true,
        dieSides: 8,
        count: 1,
        mode: 'advantage',
      })
    ).toThrowError(/1d20/i);

    expect(() =>
      executeVirtualDiceRoll({
        virtualDiceEnabled: true,
        dieSides: 20,
        count: 2,
        mode: 'disadvantage',
      })
    ).toThrowError(/1d20/i);

    // 4. d20 avantatge, desavantatge, cancel·lació i crítics exclusius d'atac
    const advRoll = executeVirtualDiceRoll({
      virtualDiceEnabled: true,
      dieSides: 20,
      mode: 'advantage',
      checkType: 'attack',
      modifier: 5,
      rng: seqRng([0.2, 0.999]), // 5 and 20
    });
    expect(advRoll.dice).toEqual([5, 20]);
    expect(advRoll.keptDie).toBe(20);
    expect(advRoll.discardedDie).toBe(5);
    expect(advRoll.total).toBe(25);
    expect(advRoll.isNatural20).toBe(true);
    expect(advRoll.isCriticalHit).toBe(true);

    const nonAttackNat20 = executeVirtualDiceRoll({
      virtualDiceEnabled: true,
      dieSides: 20,
      checkType: 'skill',
      modifier: 4,
      rng: seqRng([0.999]), // 20
    });
    expect(nonAttackNat20.isNatural20).toBe(true);
    expect(nonAttackNat20.isCriticalHit).toBe(false);

    const disRoll = executeVirtualDiceRoll({
      virtualDiceEnabled: true,
      dieSides: 20,
      mode: 'disadvantage',
      checkType: 'attack',
      modifier: 3,
      rng: seqRng([0.0, 0.7]), // 1 and 15
    });
    expect(disRoll.keptDie).toBe(1);
    expect(disRoll.isCriticalMiss).toBe(true);

    const cancelled = executeVirtualDiceRoll({
      virtualDiceEnabled: true,
      dieSides: 20,
      mode: 'advantage',
      disadvantageSources: 1,
      rng: seqRng([0.5]), // 11
    });
    expect(cancelled.mode).toBe('normal');
    expect(cancelled.dice).toHaveLength(1);

    // 5. Validació de modificadors i esquemes Zod estrictes
    expect(() =>
      executeVirtualDiceRoll({
        virtualDiceEnabled: true,
        dieSides: 20,
        modifier: 150,
      })
    ).toThrowError(/modificador/i);

    expect(
      virtualDiceRollRequestSchema.safeParse({
        dieSides: 20,
        modifier: 5,
        forcedResult: 20,
      }).success
    ).toBe(false);

    expect(
      virtualDiceRollRequestSchema.safeParse({
        dieSides: 7,
      }).success
    ).toBe(false);

    // 6. Camps personalitzats: bloqueig de noms oficials, tipus i compatibilitat legacy
    expect(() => validateCustomFieldKey('abilities')).toThrowError(/oficial/i);
    expect(() => validateCustomFieldKey('hitPoints')).toThrowError(/oficial/i);
    expect(() => validateCustomFieldKey('_private')).toThrowError(/clau/i);
    expect(validateCustomFieldKey('honor_campanya')).toBe('honor_campanya');

    expect(validateCustomFieldValueForType('number', 42)).toBe(42);
    expect(() => validateCustomFieldValueForType('number', '42')).toThrowError(/numèric/i);
    expect(() => validateCustomFieldValueForType('boolean', 'true')).toThrowError(/booleà/i);

    const perms = normalizeFieldPermissions({
      playerEditableFields: ['customFields.legacy_ok'],
      gmOnlyFields: ['customFields.secret_legacy'],
    });
    const rawCustom: Record<string, unknown> = {
      honor: {
        _rolField: 1,
        label: 'Honor',
        type: 'number',
        value: 10,
        visibility: 'public',
        playerEditable: true,
      },
      secret_mark: {
        _rolField: 1,
        label: 'Marca secreta',
        type: 'text',
        value: 'Culte ocult',
        visibility: 'gm_only',
        playerEditable: false,
      },
      legacy_ok: 'Aliança amb el bosc',
      secret_legacy: 'No visible',
    };

    expect(canPlayerEditCustomField('honor', rawCustom.honor, perms)).toBe(true);
    expect(canPlayerEditCustomField('secret_mark', rawCustom.secret_mark, perms)).toBe(false);
    expect(canPlayerEditCustomField('legacy_ok', rawCustom.legacy_ok, perms)).toBe(true);

    const playerView = sanitizeCustomFieldsForViewer(rawCustom, perms, false);
    expect(playerView).toHaveProperty('honor');
    expect(playerView).toHaveProperty('legacy_ok');
    expect(playerView).not.toHaveProperty('secret_mark');
    expect(playerView).not.toHaveProperty('secret_legacy');

    const normalizedForGm = normalizeCustomFieldsList(rawCustom, perms, true);
    expect(normalizedForGm).toHaveLength(4);
    expect(normalizedForGm.find((i) => i.key === 'legacy_ok')?.isLegacy).toBe(true);

    // 7. Còpia selectiva pura: exclusió estricta de dades no copiables
    const source = createEmptyDnd5e2014Sheet('Lyra');
    source.generalInfo.alignment = 'Neutral bo';
    source.generalInfo.appearanceNotes = 'Capa verda.';
    source.raceAndClass.race = 'Elf';
    source.raceAndClass.subrace = 'Alt elf';
    source.raceAndClass.classes = [
      { classId: 'wizard', subclassId: 'evocation', level: 5 },
      { classId: 'fighter', level: 2 },
    ];
    source.abilities = { str: 8, dex: 16, con: 14, int: 18, wis: 12, cha: 10 };
    source.progression.experiencePoints = 23000;
    source.progression.totalLevel = 7;
    source.background.backgroundName = 'Erudit';
    source.background.backstory = 'Va estudiar a la torre.';
    source.background.sessionNotes = [
      { id: 'sn1', title: 'Sessió 1', content: 'Secret', date: '2026-01-01' },
    ];
    source.currency = { cp: 0, sp: 10, ep: 0, gp: 500, pp: 2 };
    source.inventory = [
      {
        id: 'w1',
        name: 'Bastó màgic',
        category: 'weapon',
        quantity: 1,
        weight: 4,
        equipped: true,
        armorType: null,
        baseAc: null,
        acBonus: null,
        requiresAttunement: false,
        attuned: false,
        weaponAbility: null,
        weaponAbilityOverride: null,
        weaponProficient: true,
        damage: '1d6',
        damageType: 'contundent',
        weaponRange: null,
        weaponProperties: '',
        notes: '',
      },
    ];
    source.resourceUsage = { 'wizard:arcane_recovery': 1 };

    const copyPatch = buildSelectiveCharacterCopyPatch(
      source,
      1,
      {
        identity: true,
        raceAndSubrace: true,
        initialClass: true,
        background: true,
        abilities: true,
        storyAndAppearance: true,
      },
      'Lyra (Nova campanya)'
    );

    expect(copyPatch.generalInfo?.name).toBe('Lyra (Nova campanya)');
    expect(copyPatch.raceAndClass?.race).toBe('Elf');
    expect(copyPatch.raceAndClass?.classes).toEqual([
      {
        classId: 'wizard',
        customClassName: null,
        subclassId: null, // nivell inicial 1 < subclassLevel 2
        customSubclassName: null,
        level: 1,
      },
    ]);
    expect(copyPatch.progression).toEqual({
      totalLevel: 1,
      experiencePoints: 0,
      inspiration: false,
      abilityScoreImprovements: [],
      levelHistory: [],
    });
    expect(copyPatch.inventory).toBeUndefined();
    expect(copyPatch.currency).toBeUndefined();
    expect(copyPatch.resourceUsage).toBeUndefined();
    expect(copyPatch.background?.sessionNotes).toBeUndefined();
    expect(copyPatch.spells).toBeUndefined();

    // Validació estricta dels nous esquemes Zod
    expect(
      characterRestRequestSchema.safeParse({ restType: 'short', extra: true }).success
    ).toBe(false);
    expect(
      customFieldCreateSchema.safeParse({
        key: 'reputacio',
        label: 'Reputació',
        type: 'number',
        value: 0,
      }).success
    ).toBe(true);
    expect(
      copyCharacterRequestSchema.safeParse({
        targetCampaignId: 'not-a-uuid',
        sections: {
          identity: true,
          raceAndSubrace: true,
          initialClass: true,
          background: true,
          abilities: true,
          storyAndAppearance: false,
        },
      }).success
    ).toBe(false);
  });

  it('aplica descans curt i llarg, concurrència, dau virtual, camps personalitzats i còpia selectiva en BD', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.3c4@rol.test', 'GM 3C.4');
      const otherGm = await createInvitedGm(db, admin.ctx, 'gm2.3c4@rol.test', 'GM Altre');

      const campA = await createCampaign(db, gm.ctx, {
        name: 'Campanya Origen',
        systemId: 'dnd5e-2014',
      });
      const campB = await createCampaign(db, gm.ctx, {
        name: 'Campanya Destí',
        systemId: 'dnd5e-2014',
      });
      const campRestricted = await createCampaign(db, otherGm.ctx, {
        name: 'Campanya Aliena',
        systemId: 'dnd5e-2014',
      });

      // Configura restriccions estrictes a Campanya Destí (només Nan/Humà, nivell inicial 1)
      await updateCampaignCharacterRules(db, gm.ctx, campB.id, {
        creationConfig: {
          freedomMode: 'strict',
          startingLevel: 1,
          allowedRaces: ['Humà', 'Nan'],
        },
      });

      // Convida jugador 1 a campA i campB, i jugador 2 només a campA
      const inv1A = await createPlayerInvitation(db, gm.ctx, campA.id);
      const reg1 = await acceptPlayerInvitation(db, inv1A.rawToken, {
        mode: 'register',
        email: 'p1.3c4@rol.test',
        displayName: 'Anna',
        password: 'PlayerPassword123!',
      });
      const p1Ctx = await resolveSession(db, reg1.rawToken);

      const inv1B = await createPlayerInvitation(db, gm.ctx, campB.id);
      await acceptPlayerInvitation(db, inv1B.rawToken, {
        mode: 'login',
        email: 'p1.3c4@rol.test',
        password: 'PlayerPassword123!',
      });

      const inv2A = await createPlayerInvitation(db, gm.ctx, campA.id);
      const reg2 = await acceptPlayerInvitation(db, inv2A.rawToken, {
        mode: 'register',
        email: 'p2.3c4@rol.test',
        displayName: 'Biel',
        password: 'PlayerPassword123!',
      });
      const p2Ctx = await resolveSession(db, reg2.rawToken);

      // Crea bruixot/guerrer (Pact Magic + Second Wind + daus de cop d8/d10) a nivell 4
      const created = await createCharacterBase(db, gm.ctx, campA.id, {
        name: 'Kaelen',
        memberId: reg1.memberId,
        sheetData: {
          generalInfo: { name: 'Kaelen', alignment: 'Caòtic bo', appearanceNotes: 'Cicatriu facial' },
          raceAndClass: {
            race: 'Elf',
            classes: [
              { classId: 'warlock', subclassId: 'fiend', level: 2 },
              { classId: 'fighter', level: 2 },
            ],
          },
          abilities: { str: 14, dex: 14, con: 14, int: 10, wis: 10, cha: 16 },
          hitPoints: { max: 32, current: 10, temporary: 5, hitDiceUsed: 0, hitDiceUsedByDie: {} },
          spellSlotsUsed: { pact: 2, '1': 0 },
          resourceUsage: { 'class:fighter:second_wind': 1, 'class:fighter:action_surge': 1 },
          progression: { totalLevel: 4, experiencePoints: 2700 },
          currency: { cp: 0, sp: 0, ep: 0, gp: 250, pp: 0 },
          background: {
            backgroundName: 'Soldat',
            backstory: 'Antic mercenari.',
            sessionNotes: [{ id: 's1', title: 'Batalla', content: 'Va vèncer.', date: '2026-02-01' }],
          },
        },
        gmNotes: 'Secret del GM',
      });

      // --- A. Descans curt (amb daus de cop, Màgia de Pacte, recursos short_rest i concurrència) ---
      await expect(
        applyCharacterRest(db, p2Ctx, campA.id, created.id, { restType: 'short' })
      ).rejects.toMatchObject({ status: 403 });

      const staleShort = await applyCharacterRest(db, p1Ctx, campA.id, created.id, {
        restType: 'short',
        expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
      }).catch((e) => e);
      expect(staleShort).toMatchObject({ status: 409, code: 'STALE_REST_STATE' });

      const shortRes = await applyCharacterRest(db, p1Ctx, campA.id, created.id, {
        restType: 'short',
        hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [6] }],
        expectedUpdatedAt: created.updatedAt.toISOString(),
      });
      expect(shortRes.summary).toMatchObject({
        hitDiceSpent: 1,
        hpRestored: 8, // 6 + 2 CON
        newCurrentHp: 18,
        pactSlotsReset: true,
      });
      const shortSheet = shortRes.character.sheetData as Dnd5e2014SheetData;
      expect(shortSheet.spellSlotsUsed.pact).toBe(0);
      expect(shortSheet.resourceUsage['class:fighter:second_wind']).toBe(0);
      expect(shortSheet.resourceUsage['class:fighter:action_surge']).toBe(0);

      // Doble enviament amb mateix updatedAt -> 409 STALE_REST_STATE
      await expect(
        applyCharacterRest(db, p1Ctx, campA.id, created.id, {
          restType: 'short',
          expectedUpdatedAt: created.updatedAt.toISOString(),
        })
      ).rejects.toMatchObject({ status: 409, code: 'STALE_REST_STATE' });

      // --- B. Descans llarg (recuperació completa de PV, neteja temporals, daus de cop, recursos dawn opt-in) ---
      const afterCustomRes = await updateCharacterBase(db, gm.ctx, campA.id, created.id, {
        sheetPatch: {
          customResources: [
            { id: 'dawn_orb', name: 'Orbe solar', maxUses: 1, recovery: 'dawn', description: '' },
            { id: 'manual_mark', name: 'Marca manual', maxUses: 2, recovery: 'other', description: '' },
          ],
          resourceUsage: { 'custom:dawn_orb': 1, 'custom:manual_mark': 1 },
          spellSlotsUsed: { pact: 1, '1': 1 },
          hitPoints: { deathSaves: { successes: 2, failures: 1 } },
        },
      });

      const longRes = await applyCharacterRest(db, p1Ctx, campA.id, created.id, {
        restType: 'long',
        includeDawnResources: false,
        expectedUpdatedAt: afterCustomRes.updatedAt.toISOString(),
      });
      expect(longRes.summary).toMatchObject({
        newCurrentHp: 32,
        temporaryHpCleared: 5,
        hitDiceRecovered: 1,
      });
      const longSheet = longRes.character.sheetData as Dnd5e2014SheetData;
      expect(longSheet.hitPoints.deathSaves).toEqual({
        successes: 0,
        failures: 0,
      });
      expect(longSheet.spellSlotsUsed.pact).toBe(0);
      expect(longSheet.spellSlotsUsed['1']).toBe(0);
      expect(longSheet.resourceUsage['custom:dawn_orb']).toBe(1);
      expect(longSheet.resourceUsage['custom:manual_mark']).toBe(1);

      // Descans llarg amb dawn opt-in
      const longDawn = await applyCharacterRest(db, p1Ctx, campA.id, created.id, {
        restType: 'long',
        includeDawnResources: true,
        expectedUpdatedAt: longRes.character.updatedAt.toISOString(),
      });
      const longDawnSheet = longDawn.character.sheetData as Dnd5e2014SheetData;
      expect(longDawnSheet.resourceUsage['custom:dawn_orb']).toBe(0);
      expect(longDawnSheet.resourceUsage['custom:manual_mark']).toBe(1);

      // --- C. Dau virtual (permís del GM i no mutació de la fitxa) ---
      await expect(
        rollCharacterVirtualDice(db, p1Ctx, campA.id, created.id, {
          dieSides: 20,
          count: 1,
          modifier: 2,
          mode: 'normal',
        })
      ).rejects.toMatchObject({ status: 403, code: 'VIRTUAL_DICE_DISABLED' });

      await updateCampaignCharacterRules(db, gm.ctx, campA.id, { virtualDiceEnabled: true });

      const updatedBeforeRoll = longDawn.character.updatedAt.toISOString();
      const rollRes = await rollCharacterVirtualDice(db, p1Ctx, campA.id, created.id, {
        dieSides: 20,
        count: 1,
        modifier: 5,
        mode: 'advantage',
        checkType: 'attack',
        label: 'Descàrrega eldrític',
      });
      expect(rollRes.roll.dice).toHaveLength(2);
      expect(rollRes.roll.total).toBe((rollRes.roll.keptDie ?? 0) + 5);
      expect(rollRes.roll.label).toBe('Descàrrega eldrític');

      const afterRoll = await getCampaignCharacter(db, p1Ctx, campA.id, created.id);
      expect(afterRoll.updatedAt.toISOString()).toBe(updatedBeforeRoll);

      // --- D. Camps personalitzats (creació/edició/eliminació GM, permisos i visibilitat jugador) ---
      await expect(
        upsertCharacterCustomField(db, p1Ctx, campA.id, created.id, 'create', {
          key: 'intent_jugador',
          label: 'Intent jugador',
          type: 'text',
          value: 'Hack',
          visibility: 'public',
          playerEditable: true,
        })
      ).rejects.toMatchObject({ status: 403 });

      await upsertCharacterCustomField(db, gm.ctx, campA.id, created.id, 'create', {
        key: 'punts_honor',
        label: 'Punts d’honor',
        type: 'number',
        value: 3,
        visibility: 'public',
        playerEditable: true,
      });
      await upsertCharacterCustomField(db, gm.ctx, campA.id, created.id, 'create', {
        key: 'malediccio_oculta',
        label: 'Maledicció oculta',
        type: 'text',
        value: 'Segell infernal',
        visibility: 'gm_only',
        playerEditable: false,
      });
      await upsertCharacterCustomField(db, gm.ctx, campA.id, created.id, 'create', {
        key: 'rang_gremi',
        label: 'Rang de gremi',
        type: 'text',
        value: 'Iniciat',
        visibility: 'public',
        playerEditable: false,
      });

      const playerSeeCustom = await getCampaignCharacter(db, p1Ctx, campA.id, created.id);
      expect(playerSeeCustom.customFields).toHaveProperty('punts_honor');
      expect(playerSeeCustom.customFields).toHaveProperty('rang_gremi');
      expect(playerSeeCustom.customFields).not.toHaveProperty('malediccio_oculta');

      // Jugador pot editar `punts_honor` però no `rang_gremi` ni la definició ni eliminar
      await upsertCharacterCustomField(db, p1Ctx, campA.id, created.id, 'update', {
        key: 'punts_honor',
        value: 5,
      });
      await expect(
        upsertCharacterCustomField(db, p1Ctx, campA.id, created.id, 'update', {
          key: 'rang_gremi',
          value: 'Mestre',
        })
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        upsertCharacterCustomField(db, p1Ctx, campA.id, created.id, 'update', {
          key: 'punts_honor',
          label: 'Hack label',
        })
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        deleteCharacterCustomField(db, p1Ctx, campA.id, created.id, 'punts_honor')
      ).rejects.toMatchObject({ status: 403 });

      // Altres canvis a la fitxa preserven els camps personalitzats
      await updateCharacterBase(db, p1Ctx, campA.id, created.id, {
        sheetPatch: { generalInfo: { age: '112 anys' } },
      });
      const afterOtherEdit = await getCampaignCharacter(db, gm.ctx, campA.id, created.id);
      expect((afterOtherEdit.customFields.punts_honor as { value: number }).value).toBe(5);
      expect(afterOtherEdit.customFields).toHaveProperty('malediccio_oculta');

      await deleteCharacterCustomField(db, gm.ctx, campA.id, created.id, 'rang_gremi');
      const afterDelete = await getCampaignCharacter(db, gm.ctx, campA.id, created.id);
      expect(afterDelete.customFields).not.toHaveProperty('rang_gremi');
      expect(afterDelete.customFields).toHaveProperty('punts_honor');

      // --- E. Còpia selectiva entre campanyes ---
      // 1. Sense accés a campRestricted -> 403
      await expect(
        copyCharacterToCampaign(db, p1Ctx, campA.id, created.id, {
          targetCampaignId: campRestricted.id,
          sections: {
            identity: true,
            raceAndSubrace: false,
            initialClass: true,
            background: true,
            abilities: true,
            storyAndAppearance: false,
          },
        })
      ).rejects.toMatchObject({ status: 403 });

      // 2. Jugador 2 intenta copiar el personatge de Jugador 1 -> 403
      await expect(
        copyCharacterToCampaign(db, p2Ctx, campA.id, created.id, {
          targetCampaignId: campA.id,
          targetName: 'Còpia il·legal',
          sections: {
            identity: true,
            raceAndSubrace: false,
            initialClass: true,
            background: true,
            abilities: true,
            storyAndAppearance: false,
          },
        })
      ).rejects.toMatchObject({ status: 403 });

      // 3. Copiar raça 'Elf' a campB (estricta: només Humà/Nan) -> 400
      await expect(
        copyCharacterToCampaign(db, p1Ctx, campA.id, created.id, {
          targetCampaignId: campB.id,
          targetName: 'Kaelen Elf',
          sections: {
            identity: true,
            raceAndSubrace: true,
            initialClass: true,
            background: true,
            abilities: true,
            storyAndAppearance: true,
          },
        })
      ).rejects.toMatchObject({ status: 400, code: 'CREATION_RESTRICTION_VIOLATION' });

      // 4. Copiar sense raça 'Elf' -> èxit i exclusió total de PE, nivell 4, monedes, diari i notes GM
      const copied = await copyCharacterToCampaign(db, p1Ctx, campA.id, created.id, {
        targetCampaignId: campB.id,
        targetName: 'Kaelen Nou',
        sections: {
          identity: true,
          raceAndSubrace: false,
          initialClass: true,
          background: true,
          abilities: true,
          storyAndAppearance: true,
        },
      });
      const copiedSheet = copied.character.sheetData;
      expect(copiedSheet.generalInfo.name).toBe('Kaelen Nou');
      expect(copiedSheet.raceAndClass.race).toBeNull();
      expect(copiedSheet.raceAndClass.classes).toHaveLength(1);
      expect(copiedSheet.raceAndClass.classes[0].classId).toBe('warlock');
      expect(copiedSheet.raceAndClass.classes[0].level).toBe(1);
      expect(copiedSheet.progression.totalLevel).toBe(1);
      expect(copiedSheet.progression.experiencePoints).toBe(0);
      expect(copiedSheet.currency.gp).toBe(0);
      expect(copiedSheet.inventory).toHaveLength(0);
      expect(copiedSheet.background.sessionNotes).toHaveLength(0);
      expect(copiedSheet.background.backstory).toBe('Antic mercenari.');
      expect(copied.character.customFields).toEqual({});

      const gmCopiedCheck = await getCampaignCharacter(db, gm.ctx, campB.id, copied.character.id);
      expect(gmCopiedCheck.gmNotes).toBe('');
    } finally {
      await close();
    }
  });

  it('renderitza correctament els components SSR de descansos, dau virtual, camps personalitzats i còpia', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.ssr3c4@rol.test', 'GM SSR');
      const camp = await createCampaign(db, gm.ctx, {
        name: 'Campanya SSR',
        systemId: 'dnd5e-2014',
      });

      const created = await createCharacterBase(db, gm.ctx, camp.id, {
        name: 'Seraphina',
        sheetData: {
          raceAndClass: { race: 'Humà', classes: [{ classId: 'cleric', level: 2 }] },
          abilities: { str: 10, dex: 12, con: 14, int: 10, wis: 16, cha: 14 },
          hitPoints: { max: 17, current: 9, temporary: 0, hitDiceUsed: 0, hitDiceUsedByDie: {} },
        },
        customFields: {
          ordre: {
            _rolField: 1,
            label: 'Ordre sagrada',
            type: 'text',
            value: 'Alba Daurada',
            visibility: 'public',
            playerEditable: true,
          },
          secret_gm: {
            _rolField: 1,
            label: 'Secret intern',
            type: 'text',
            value: 'Traïció pendent',
            visibility: 'gm_only',
            playerEditable: false,
          },
        },
      });

      const full = await getCampaignCharacter(db, gm.ctx, camp.id, created.id);
      const record: CharacterSheetRecord = {
        ...full,
        sheetData: full.sheetData as CharacterSheetRecord['sheetData'],
        createdAt: full.createdAt.toISOString(),
        updatedAt: full.updatedAt.toISOString(),
      };
      const gmAccess = buildSheetAccessContext(record, true);
      const playerAccess = buildSheetAccessContext(
        { canEdit: true, editableFields: ['name'], authorizedOverrideFields: [] },
        false
      );

      // Header sense dau virtual vs amb dau virtual
      const headerOff = renderToStaticMarkup(
        React.createElement(CharacterHeader, {
          character: record,
          campaign: {
            id: camp.id,
            name: camp.name,
            systemId: 'dnd5e-2014',
            systemName: 'D&D 5e',
            virtualDiceEnabled: false,
            canManage: true,
            accessRole: 'gm',
          },
          access: gmAccess,
          draftName: record.name,
          onChangeName: () => {},
          onOpenShortRest: () => {},
          onOpenLongRest: () => {},
          onOpenVirtualDice: () => {},
          onOpenCopy: () => {},
        })
      );
      expect(headerOff).toContain('Descans curt');
      expect(headerOff).toContain('Descans llarg');
      expect(headerOff).not.toContain('Dau virtual actiu');

      const headerOn = renderToStaticMarkup(
        React.createElement(CharacterHeader, {
          character: record,
          campaign: {
            id: camp.id,
            name: camp.name,
            systemId: 'dnd5e-2014',
            systemName: 'D&D 5e',
            virtualDiceEnabled: true,
            canManage: true,
            accessRole: 'gm',
          },
          access: gmAccess,
          draftName: record.name,
          onChangeName: () => {},
          onOpenVirtualDice: () => {},
        })
      );
      expect(headerOn).toContain('Dau virtual actiu');
      expect(headerOn).toContain('Dau virtual');

      // Modals
      const restShortHtml = renderToStaticMarkup(
        React.createElement(RestModal, {
          open: true,
          restType: 'short',
          campaignId: camp.id,
          character: record,
          onClose: () => {},
          onApplied: () => {},
          onSyncFromServer: async () => {},
        })
      );
      expect(restShortHtml).toContain('Daus de cop a gastar');

      const diceHtml = renderToStaticMarkup(
        React.createElement(VirtualDiceModal, {
          open: true,
          campaignId: camp.id,
          character: record,
          history: [],
          onAddHistory: () => {},
          onClearHistory: () => {},
          onClose: () => {},
        })
      );
      expect(diceHtml).toContain('d20');
      expect(diceHtml).toContain('Historial de la sessió');

      // Camps personalitzats: vista GM veu secret_gm, vista jugador no
      const cfGmHtml = renderToStaticMarkup(
        React.createElement(CustomFieldsCard, {
          campaignId: camp.id,
          character: record,
          access: gmAccess,
          onCharacterUpdated: () => {},
        })
      );
      expect(cfGmHtml).toContain('Ordre sagrada');
      expect(cfGmHtml).toContain('Secret intern');
      expect(cfGmHtml).toContain('Nou camp');

      const cfPlayerHtml = renderToStaticMarkup(
        React.createElement(CustomFieldsCard, {
          campaignId: camp.id,
          character: record,
          access: playerAccess,
          onCharacterUpdated: () => {},
        })
      );
      expect(cfPlayerHtml).toContain('Ordre sagrada');
      expect(cfPlayerHtml).not.toContain('Secret intern');
      expect(cfPlayerHtml).not.toContain('Nou camp');

      // Copy modal
      const copyHtml = renderToStaticMarkup(
        React.createElement(CopyCharacterModal, {
          open: true,
          sourceCampaignId: camp.id,
          character: record,
          targetCampaigns: [{ id: camp.id, name: 'Altra campanya', roleInCampaign: 'gm' }],
          onClose: () => {},
        })
      );
      expect(copyHtml).toContain('Copiar configuració a una altra campanya');
      expect(copyHtml).toContain('No es copien automàticament');
    } finally {
      await close();
    }
  });

  it('gestiona descansos consecutius amb timestamps de microsegons de PostgreSQL i bloqueja modificacions concurrents reals', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.micros@rol.test', 'GM Micros');
      const camp = await createCampaign(db, gm.ctx, {
        name: 'Campanya Microsegons',
        systemId: 'dnd5e-2014',
      });

      const created = await createCharacterBase(db, gm.ctx, camp.id, {
        name: 'Thalindra',
        sheetData: {
          raceAndClass: { race: 'Humà', classes: [{ classId: 'fighter', level: 4 }] },
          abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
          hitPoints: { max: 36, current: 12, temporary: 4, hitDiceUsed: 0, hitDiceUsedByDie: {} },
          resourceUsage: { 'class:fighter:second_wind': 1, 'class:fighter:action_surge': 1 },
        },
      });

      // 1. Simula `DEFAULT now()` de PostgreSQL natiu (microsegons no zero: .123456+00)
      await db.execute(
        sql`UPDATE characters SET updated_at = '2026-12-30 11:20:00.123456+00'::timestamptz WHERE id = ${created.id}`
      );
      const loadedMicros = await getCampaignCharacter(db, gm.ctx, camp.id, created.id);
      expect(loadedMicros.updatedAt.toISOString()).toBe('2026-12-30T11:20:00.123Z');

      // Descans curt amb despesa d'1 dau de cop: no ha de fallar amb fals 409 STALE_REST_STATE
      const shortAfterMicros = await applyCharacterRest(db, gm.ctx, camp.id, created.id, {
        restType: 'short',
        hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [6] }],
        expectedUpdatedAt: loadedMicros.updatedAt.toISOString(),
      });
      expect(shortAfterMicros.summary).toMatchObject({
        hitDiceSpent: 1,
        hpRestored: 8, // 6 + 2 CON
        newCurrentHp: 20,
      });
      expect(shortAfterMicros.character.updatedAt.getTime()).toBeGreaterThan(
        loadedMicros.updatedAt.getTime()
      );

      // 2. Cas límit .999999+00 seguit de descans llarg
      await db.execute(
        sql`UPDATE characters SET updated_at = '2026-12-30 11:25:00.999999+00'::timestamptz WHERE id = ${created.id}`
      );
      const loadedBoundary = await getCampaignCharacter(db, gm.ctx, camp.id, created.id);
      expect(loadedBoundary.updatedAt.toISOString()).toBe('2026-12-30T11:25:00.999Z');

      const longAfterBoundary = await applyCharacterRest(db, gm.ctx, camp.id, created.id, {
        restType: 'long',
        expectedUpdatedAt: loadedBoundary.updatedAt.toISOString(),
      });
      expect(longAfterBoundary.summary).toMatchObject({
        newCurrentHp: 36,
        temporaryHpCleared: 4,
        hitDiceRecovered: 1,
      });
      expect(longAfterBoundary.character.updatedAt.getTime()).toBeGreaterThan(
        loadedBoundary.updatedAt.getTime()
      );

      // 3. Prepara estat per a concurrència real (2 descansos curts simultanis sobre el mateix timestamp)
      const preRace = await updateCharacterBase(db, gm.ctx, camp.id, created.id, {
        sheetPatch: {
          hitPoints: { current: 10, hitDiceUsed: 0, hitDiceUsedByDie: {} },
          resourceUsage: { 'class:fighter:second_wind': 1 },
        },
      });

      const [resA, resB] = await Promise.allSettled([
        applyCharacterRest(db, gm.ctx, camp.id, created.id, {
          restType: 'short',
          hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [5] }],
          expectedUpdatedAt: preRace.updatedAt.toISOString(),
        }),
        applyCharacterRest(db, gm.ctx, camp.id, created.id, {
          restType: 'short',
          hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [5] }],
          expectedUpdatedAt: preRace.updatedAt.toISOString(),
        }),
      ]);

      const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
      const rejected = [resA, resB].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: 'STALE_REST_STATE',
      });

      const postRace = await getCampaignCharacter(db, gm.ctx, camp.id, created.id);
      const postRaceSheet = postRace.sheetData as Dnd5e2014SheetData;
      expect(postRaceSheet.hitPoints.current).toBe(17); // 10 + (5 + 2 CON), aplicat una sola vegada
      expect(postRaceSheet.hitPoints.hitDiceUsed).toBe(1);

      // 4. Modificació real entre càrrega i descans -> 409 STALE_REST_STATE; reintent sincronitzat -> èxit
      const afterExternalEdit = await updateCharacterBase(db, gm.ctx, camp.id, created.id, {
        sheetPatch: { generalInfo: { age: '31 anys' } },
      });
      await expect(
        applyCharacterRest(db, gm.ctx, camp.id, created.id, {
          restType: 'long',
          expectedUpdatedAt: postRace.updatedAt.toISOString(),
        })
      ).rejects.toMatchObject({ status: 409, code: 'STALE_REST_STATE' });

      const retrySynced = await applyCharacterRest(db, gm.ctx, camp.id, created.id, {
        restType: 'long',
        expectedUpdatedAt: afterExternalEdit.updatedAt.toISOString(),
      });
      expect(retrySynced.summary.newCurrentHp).toBe(36);
    } finally {
      await close();
    }
  });
});
