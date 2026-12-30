import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { createTestDb } from '@/db';
import { characters } from '@/db/schema';
import type { CampaignCreationConfig } from '@/domain/campaigns/creation-config';
import {
  buildLongRestPatch,
  buildShortRestPatch,
  canonicalizeClassReference,
  computeDnd5e2014Sheet,
  createEmptyDnd5e2014Sheet,
  dnd5e2014ClassEntrySchema,
  normalizeDnd5e2014Sheet,
  resolveClassId,
  type Dnd5e2014SheetData,
} from '@/domain/systems/dnd5e-2014';
import {
  buildSheetPatchFromWizard,
  createInitialWizardState,
} from '@/components/characters/creation/wizard-state';
import { CharacterIdentityConfigModal } from '@/components/characters/CharacterIdentityConfigModal';
import { RestModal } from '@/components/characters/RestModal';
import { buildSheetAccessContext } from '@/components/characters/sheet-permissions';
import type { CharacterSheetRecord } from '@/components/characters/types';
import {
  createCampaign,
  updateCampaignCharacterRules,
} from '@/server/services/campaign-service';
import {
  applyCharacterRest,
  copyCharacterToCampaign,
  createCharacterBase,
  getCampaignCharacter,
  updateCharacterBase,
} from '@/server/services/character-service';
import { bootstrapAdmin, createInvitedGm } from './helpers';

function toRecord(
  full: Awaited<ReturnType<typeof getCampaignCharacter>>
): CharacterSheetRecord {
  return {
    ...full,
    sheetData: full.sheetData as CharacterSheetRecord['sheetData'],
    createdAt: full.createdAt.toISOString(),
    updatedAt: full.updatedAt.toISOString(),
  };
}

describe('Fase 3C.4 (Hotfix): Assignació i recuperació de daus de cop per classe', () => {
  it('resol àlies oficials bilingües/parentitzats sense inventar classes personalitzades', () => {
    expect(resolveClassId('Guerrer (Fighter)')).toBe('fighter');
    expect(resolveClassId('Fighter (Guerrer)')).toBe('fighter');
    expect(resolveClassId('Guerrer (d10)')).toBe('fighter');
    expect(resolveClassId('Guerrer / Fighter')).toBe('fighter');
    expect(resolveClassId('Mag (Wizard)')).toBe('wizard');
    expect(resolveClassId('Bruixot innat (Sorcerer)')).toBe('sorcerer');
    expect(resolveClassId('Bruixot de pacte (Warlock)')).toBe('warlock');
    expect(resolveClassId('Murri (nivell 1)')).toBe('rogue');
    expect(resolveClassId('Paladí')).toBe('paladin');
    expect(resolveClassId('Bàrbar (Barbarian)')).toBe('barbarian');

    // No ha d'inventar classes oficials per a noms homebrew o ambigus
    expect(resolveClassId('Artificer')).toBe('custom');
    expect(resolveClassId('Caçador de sang')).toBe('custom');
    expect(resolveClassId('Cavaller fosc (Fighter)')).toBe('custom');
    expect(resolveClassId('Artificer (Wizard)')).toBe('custom');

    // Canonicalització de referències
    expect(canonicalizeClassReference('custom', 'Guerrer (Fighter)')).toEqual({
      classId: 'fighter',
      customClassName: null,
    });
    expect(canonicalizeClassReference('Guerrer (Fighter)', null)).toEqual({
      classId: 'fighter',
      customClassName: null,
    });
    expect(canonicalizeClassReference('custom', 'Caçador de sang')).toEqual({
      classId: 'custom',
      customClassName: 'Caçador de sang',
    });

    // Validació Zod: canonicalitza àlies oficials però continua rebutjant classId invàlids
    expect(
      dnd5e2014ClassEntrySchema.parse({
        classId: 'custom',
        customClassName: 'Guerrer (Fighter)',
        level: 1,
      })
    ).toMatchObject({ classId: 'fighter', customClassName: null, level: 1 });
    expect(
      dnd5e2014ClassEntrySchema.safeParse({
        classId: 'not_a_class',
        level: 1,
      }).success
    ).toBe(false);
  });

  it('assigna correctament 1d10 al Guerrer 1, 1d6 al Mag 1 i reserves separades en multiclasse', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.hdassign@rol.test', 'GM HD');
      const camp = await createCampaign(db, gm.ctx, {
        name: 'Campanya Daus de Cop',
        systemId: 'dnd5e-2014',
      });

      const bilingualConfig: CampaignCreationConfig = {
        freedomMode: 'strict',
        startingLevel: 1,
        allowedRaces: ['Humà'],
        allowedClasses: ['Guerrer (Fighter)', 'Mag (Wizard)'],
        allowedBackgrounds: ['Soldat'],
        abilityScoreMethod: 'standard_array',
        requiredFields: ['name', 'race', 'class'],
        restrictions: '',
      };
      await updateCampaignCharacterRules(db, gm.ctx, camp.id, {
        creationConfig: bilingualConfig,
      });

      // 1. Guerrer nivell 1 creat amb l'assistent i allowlist bilingüe
      const fighterWizard = createInitialWizardState(bilingualConfig);
      expect(fighterWizard.classId).toBe('fighter');
      fighterWizard.name = 'Torin';
      const fighterPayload = buildSheetPatchFromWizard(fighterWizard, bilingualConfig, true);
      expect(fighterPayload.sheetData.raceAndClass?.classes).toEqual([
        { classId: 'fighter', subclassId: null, customSubclassName: null, level: 1 },
      ]);

      const createdFighter = await createCharacterBase(db, gm.ctx, camp.id, {
        name: fighterPayload.name,
        sheetData: fighterPayload.sheetData,
      });
      const fighterFull = await getCampaignCharacter(db, gm.ctx, camp.id, createdFighter.id);
      expect(fighterFull.computed.combat.hitDicePool).toMatchObject({
        display: '1d10',
        total: 1,
        used: 0,
        available: 1,
        hasUnallocatedLegacyUsage: false,
        byDie: [
          {
            dieSize: 10,
            dieKey: 'd10',
            total: 1,
            used: 0,
            available: 1,
            maxSpendableNow: 1,
          },
        ],
      });

      const fighterRestHtml = renderToStaticMarkup(
        React.createElement(RestModal, {
          open: true,
          restType: 'short',
          campaignId: camp.id,
          character: toRecord(fighterFull),
          onClose: () => {},
          onApplied: () => {},
          onSyncFromServer: async () => {},
        })
      );
      expect(fighterRestHtml).toContain('Disponibles: 1');
      expect(fighterRestHtml).toContain('id="spend-d10"');
      expect(fighterRestHtml).toContain('max="1"');
      expect(fighterRestHtml).not.toContain(
        'Aquest personatge no té classes assignades amb reserva de daus de cop.'
      );

      // 1b. Guerrer nivell 1 introduït en mode personalitzat com "Guerrer (Fighter)"
      const customLabelWizard = createInitialWizardState(bilingualConfig);
      customLabelWizard.name = 'Bram';
      customLabelWizard.classMode = 'custom';
      customLabelWizard.customClassName = 'Guerrer (Fighter)';
      const bramPayload = buildSheetPatchFromWizard(customLabelWizard, bilingualConfig, true);
      expect(bramPayload.sheetData.raceAndClass?.classes?.[0]).toMatchObject({
        classId: 'fighter',
        level: 1,
      });
      const createdBram = await createCharacterBase(db, gm.ctx, camp.id, {
        name: bramPayload.name,
        sheetData: bramPayload.sheetData,
      });
      const bramFull = await getCampaignCharacter(db, gm.ctx, camp.id, createdBram.id);
      expect(bramFull.computed.combat.hitDicePool.byDie).toMatchObject([
        { dieSize: 10, total: 1, used: 0, available: 1 },
      ]);

      // 2. Mag nivell 1 -> 1d6 disponible i seleccionable
      const wizardState = createInitialWizardState(bilingualConfig);
      wizardState.name = 'Elara';
      wizardState.classMode = 'official';
      wizardState.classId = 'wizard';
      const wizPayload = buildSheetPatchFromWizard(wizardState, bilingualConfig, true);
      const createdWiz = await createCharacterBase(db, gm.ctx, camp.id, {
        name: wizPayload.name,
        sheetData: wizPayload.sheetData,
      });
      const wizFull = await getCampaignCharacter(db, gm.ctx, camp.id, createdWiz.id);
      expect(wizFull.computed.combat.hitDicePool).toMatchObject({
        display: '1d6',
        total: 1,
        used: 0,
        available: 1,
        byDie: [{ dieSize: 6, dieKey: 'd6', total: 1, used: 0, available: 1 }],
      });
      const wizRestHtml = renderToStaticMarkup(
        React.createElement(RestModal, {
          open: true,
          restType: 'short',
          campaignId: camp.id,
          character: toRecord(wizFull),
          onClose: () => {},
          onApplied: () => {},
          onSyncFromServer: async () => {},
        })
      );
      expect(wizRestHtml).toContain('id="spend-d6"');
      expect(wizRestHtml).toContain('max="1"');

      // 3. Multiclasse (Guerrer 2 + Paladí 1 + Mag 2) -> reserves separades 3d10 + 2d6
      const createdMulti = await createCharacterBase(db, gm.ctx, camp.id, {
        name: 'Kaelen',
        sheetData: {
          raceAndClass: {
            race: 'Humà',
            classes: [
              { classId: 'fighter', level: 2 },
              { classId: 'paladin', level: 1 },
              { classId: 'wizard', level: 2 },
            ],
          },
          abilities: { str: 16, dex: 12, con: 14, int: 14, wis: 10, cha: 14 },
          hitPoints: { max: 38, current: 20, temporary: 0, hitDiceUsed: 0, hitDiceUsedByDie: {} },
        },
      });
      const multiFull = await getCampaignCharacter(db, gm.ctx, camp.id, createdMulti.id);
      expect(multiFull.computed.combat.hitDicePool).toMatchObject({
        display: '2d10 + 1d10 + 2d6',
        total: 5,
        used: 0,
        available: 5,
        byDie: [
          { dieSize: 6, dieKey: 'd6', total: 2, used: 0, available: 2 },
          { dieSize: 10, dieKey: 'd10', total: 3, used: 0, available: 3 },
        ],
      });
      const multiRestHtml = renderToStaticMarkup(
        React.createElement(RestModal, {
          open: true,
          restType: 'short',
          campaignId: camp.id,
          character: toRecord(multiFull),
          onClose: () => {},
          onApplied: () => {},
          onSyncFromServer: async () => {},
        })
      );
      expect(multiRestHtml).toContain('id="spend-d6"');
      expect(multiRestHtml).toContain('id="spend-d10"');
    } finally {
      await close();
    }
  });

  it('executa descans curt sense/amb despesa, descans llarg i bloqueig concurrent sobre 1d10 del Guerrer 1', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.hdrest@rol.test', 'GM Rest HD');
      const camp = await createCampaign(db, gm.ctx, {
        name: 'Campanya Descansos HD',
        systemId: 'dnd5e-2014',
      });

      const created = await createCharacterBase(db, gm.ctx, camp.id, {
        name: 'Garrick',
        sheetData: {
          raceAndClass: { race: 'Humà', classes: [{ classId: 'fighter', level: 1 }] },
          abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 }, // CON +2
          hitPoints: { max: 12, current: 4, temporary: 0, hitDiceUsed: 0, hitDiceUsedByDie: {} },
          resourceUsage: { 'class:fighter:second_wind': 1 },
        },
      });

      // 4. Descans curt sense gastar daus: reinicia recursos short_rest sense tocar la reserva 1d10
      const noSpend = await applyCharacterRest(db, gm.ctx, camp.id, created.id, {
        restType: 'short',
        expectedUpdatedAt: created.updatedAt.toISOString(),
      });
      expect(noSpend.summary).toMatchObject({
        hitDiceSpent: 0,
        hpRestored: 0,
        resetResourceKeys: ['class:fighter:second_wind'],
      });
      expect(noSpend.character.computed.combat.hitDicePool).toMatchObject({
        total: 1,
        used: 0,
        available: 1,
        byDie: [{ dieSize: 10, total: 1, used: 0, available: 1 }],
      });

      // 5. Protecció contra doble consum concurrent del mateix 1d10
      const [r1, r2] = await Promise.allSettled([
        applyCharacterRest(db, gm.ctx, camp.id, created.id, {
          restType: 'short',
          hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [5] }],
          expectedUpdatedAt: noSpend.character.updatedAt.toISOString(),
        }),
        applyCharacterRest(db, gm.ctx, camp.id, created.id, {
          restType: 'short',
          hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [5] }],
          expectedUpdatedAt: noSpend.character.updatedAt.toISOString(),
        }),
      ]);
      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: 'STALE_REST_STATE',
      });

      const afterSpend = await getCampaignCharacter(db, gm.ctx, camp.id, created.id);
      const afterSpendSheet = afterSpend.sheetData as Dnd5e2014SheetData;
      expect(afterSpendSheet.hitPoints.current).toBe(11); // 4 + (5 + 2 CON)
      expect(afterSpendSheet.hitPoints.hitDiceUsed).toBe(1);
      expect(afterSpendSheet.hitPoints.hitDiceUsedByDie).toEqual({ d10: 1 });
      expect(afterSpend.computed.combat.hitDicePool).toMatchObject({
        total: 1,
        used: 1,
        available: 0,
        byDie: [{ dieSize: 10, total: 1, used: 1, available: 0 }],
      });

      // No permet gastar un segon d10 quan ja s'ha consumit l'únic disponible
      await expect(
        applyCharacterRest(db, gm.ctx, camp.id, created.id, {
          restType: 'short',
          hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [4] }],
          expectedUpdatedAt: afterSpend.updatedAt.toISOString(),
        })
      ).rejects.toMatchObject({ status: 400, code: 'INSUFFICIENT_HIT_DICE_FOR_SIZE' });

      // 6. Descans llarg: recupera 1d10 (max(1, floor(1 / 2)))
      const afterLong = await applyCharacterRest(db, gm.ctx, camp.id, created.id, {
        restType: 'long',
        expectedUpdatedAt: afterSpend.updatedAt.toISOString(),
      });
      expect(afterLong.summary).toMatchObject({
        newCurrentHp: 12,
        hitDiceRecovered: 1,
        hitDiceRecoveredByDie: { d10: 1 },
      });
      expect(afterLong.character.computed.combat.hitDicePool).toMatchObject({
        total: 1,
        used: 0,
        available: 1,
        byDie: [{ dieSize: 10, total: 1, used: 0, available: 1 }],
      });

      // Nivell 5 (Guerrer 3 / Mag 2) amb 2d10 + 1d6 gastats recupera exactament 2 daus (floor(5/2))
      const multiSheet = createEmptyDnd5e2014Sheet('Lira');
      multiSheet.raceAndClass.classes = [
        { classId: 'fighter', level: 3 },
        { classId: 'wizard', level: 2 },
      ];
      multiSheet.hitPoints = {
        max: 36,
        current: 10,
        temporary: 0,
        hitDice: null,
        hitDiceUsed: 3,
        hitDiceUsedByDie: { d10: 2, d6: 1 },
        deathSaves: { successes: 0, failures: 0 },
      };
      const multiLong = buildLongRestPatch(multiSheet);
      expect(multiLong.summary.hitDiceRecovered).toBe(2);
      expect(multiLong.patch.hitPoints?.hitDiceUsed).toBe(1);
    } finally {
      await close();
    }
  });

  it('recupera de forma segura personatges antics i còpies entre campanyes sense inventar dades', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.hdlegacy@rol.test', 'GM Legacy HD');
      const campA = await createCampaign(db, gm.ctx, {
        name: 'Campanya Origen',
        systemId: 'dnd5e-2014',
      });
      const campB = await createCampaign(db, gm.ctx, {
        name: 'Campanya Destí',
        systemId: 'dnd5e-2014',
      });

      // A. Personatge antic v1 amb `name: "Guerrer (Fighter)"`
      const legacyV1 = normalizeDnd5e2014Sheet(
        {
          generalInfo: { name: 'Antic v1' },
          raceAndClass: { classes: [{ name: 'Guerrer (Fighter)', level: 1 }] },
          hitPoints: { max: 12, current: 12, hitDiceUsed: 0 },
        },
        'Antic v1'
      );
      expect(legacyV1.raceAndClass.classes[0]).toMatchObject({
        classId: 'fighter',
        customClassName: null,
        level: 1,
      });
      expect(computeDnd5e2014Sheet(legacyV1).combat.hitDicePool).toMatchObject({
        display: '1d10',
        total: 1,
        available: 1,
        byDie: [{ dieSize: 10, total: 1, used: 0, available: 1 }],
      });

      // B. Personatge guardat anteriorment com `{ classId: 'custom', customClassName: 'Guerrer (Fighter)' }`
      const [persistedCustomOfficial] = await db
        .insert(characters)
        .values({
          campaignId: campA.id,
          systemId: 'dnd5e-2014',
          name: 'Guerrer Guardat Custom',
          schemaVersion: 2,
          sheetData: {
            generalInfo: { name: 'Guerrer Guardat Custom' },
            raceAndClass: {
              classes: [
                { classId: 'custom', customClassName: 'Guerrer (Fighter)', level: 1 },
              ],
            },
            abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
            hitPoints: { max: 12, current: 8, hitDiceUsed: 0 },
          },
          customFields: {},
          fieldPermissions: {},
          gmNotes: '',
        })
        .returning();
      const loadedCustomOfficial = await getCampaignCharacter(
        db,
        gm.ctx,
        campA.id,
        persistedCustomOfficial.id
      );
      expect(loadedCustomOfficial.computed.combat.hitDicePool).toMatchObject({
        display: '1d10',
        total: 1,
        used: 0,
        available: 1,
        byDie: [{ dieSize: 10, total: 1, used: 0, available: 1 }],
      });

      // C. Còpia selectiva d'aquest personatge a una altra campanya -> reserva 1d10 neta
      const copied = await copyCharacterToCampaign(
        db,
        gm.ctx,
        campA.id,
        persistedCustomOfficial.id,
        {
          targetCampaignId: campB.id,
          targetName: 'Guerrer Copiat',
          sections: {
            identity: true,
            raceAndSubrace: true,
            initialClass: true,
            background: true,
            abilities: true,
            storyAndAppearance: true,
          },
        }
      );
      expect(copied.character.computed.combat.hitDicePool).toMatchObject({
        display: '1d10',
        total: 1,
        used: 0,
        available: 1,
        byDie: [{ dieSize: 10, total: 1, used: 0, available: 1 }],
      });

      // D. Fitxa v1 sense `classes` però amb `hitPoints.hitDice: "1d10"` explícit
      const legacyExplicitHd = normalizeDnd5e2014Sheet(
        {
          generalInfo: { name: 'Veterà v1' },
          raceAndClass: { classes: [] },
          progression: { totalLevel: 1 },
          hitPoints: { max: 12, current: 6, hitDice: '1d10', hitDiceUsed: 1 },
        },
        'Veterà v1'
      );
      expect(legacyExplicitHd.hitPoints.hitDiceUsedByDie).toEqual({ d10: 1 });
      expect(computeDnd5e2014Sheet(legacyExplicitHd).combat.hitDicePool).toMatchObject({
        display: '1d10',
        total: 1,
        used: 1,
        available: 0,
        byDie: [{ dieSize: 10, total: 1, used: 1, available: 0 }],
      });

      // E. Fitxa antic multiclasse mixt sense assignació -> manté hitDiceUsedByDie: null i bloqueja despesa
      const legacyMixed = normalizeDnd5e2014Sheet(
        {
          generalInfo: { name: 'Mixt Antic' },
          raceAndClass: {
            classes: [
              { classId: 'fighter', level: 3 },
              { classId: 'wizard', level: 2 },
            ],
          },
          hitPoints: { max: 36, current: 18, hitDiceUsed: 3 },
        },
        'Mixt Antic'
      );
      expect(legacyMixed.hitPoints.hitDiceUsedByDie).toBeNull();
      expect(() =>
        buildShortRestPatch(legacyMixed, {
          hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [4] }],
        })
      ).toThrowError(/descans llarg/i);

      // F. Personatge base sense classe ni hitDice -> no inventa reserva i el modal d'identitat ho mostra honestament
      const emptyChar = await createCharacterBase(db, gm.ctx, campA.id, {
        name: 'Base Sense Classe',
      });
      const emptyCharFull = await getCampaignCharacter(db, gm.ctx, campA.id, emptyChar.id);
      expect(emptyCharFull.computed.combat.hitDicePool.byDie).toEqual([]);
      const emptyRecord = toRecord(emptyCharFull);
      const modalHtml = renderToStaticMarkup(
        React.createElement(CharacterIdentityConfigModal, {
          open: true,
          onClose: () => {},
          campaignId: campA.id,
          character: emptyRecord,
          access: buildSheetAccessContext(emptyRecord, true),
          onUpdated: () => {},
        })
      );
      expect(modalHtml).toContain('Aquest personatge encara no té cap classe assignada.');
      expect(modalHtml).not.toContain('id="cfg-cls-0"');

      // I el GM pot assignar la classe Guerrer nivell 1 i activar 1d10
      const updated = await updateCharacterBase(db, gm.ctx, campA.id, emptyChar.id, {
        sheetPatch: {
          raceAndClass: { classes: [{ classId: 'fighter', level: 1 }] },
        },
      });
      expect(updated.computed.combat.hitDicePool.byDie).toMatchObject([
        { dieSize: 10, total: 1, used: 0, available: 1 },
      ]);

      // G. Classe genuïnament personalitzada sense hitDice -> no inventa un dau oficial
      const trueCustom = normalizeDnd5e2014Sheet(
        {
          generalInfo: { name: 'Homebrew' },
          raceAndClass: {
            classes: [{ classId: 'custom', customClassName: 'Caçador de sang', level: 1 }],
          },
        },
        'Homebrew'
      );
      expect(trueCustom.raceAndClass.classes[0].classId).toBe('custom');
      expect(computeDnd5e2014Sheet(trueCustom).combat.hitDicePool.byDie).toEqual([]);
    } finally {
      await close();
    }
  });
});
