import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { and, asc, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestDb } from '@/db';
import { auditLogs, characterRevisions, characters } from '@/db/schema';
import { dnd5e2014SheetSchema, type Dnd5e2014SheetData } from '@/domain/systems/dnd5e-2014';
import { resolveSession } from '@/server/auth/session';
import { createCampaign, getCampaignDetail } from '@/server/services/campaign-service';
import {
  applyCharacterRest,
  createCharacterBase,
  getCampaignCharacter,
  listCharacterRevisionHistory,
  restoreCharacterRevision,
  updateCharacterBase,
  upsertCharacterCustomField,
} from '@/server/services/character-service';
import {
  acceptPlayerInvitation,
  createPlayerInvitation,
  revokeCampaignMember,
} from '@/server/services/player-invitation-service';
import { CharacterHeader } from '@/components/characters/CharacterHeader';
import { CharacterHistorySection } from '@/components/characters/CharacterHistorySection';
import { buildSheetAccessContext } from '@/components/characters/sheet-permissions';
import type { CharacterSheetRecord } from '@/components/characters/types';
import { bootstrapAdmin, createInvitedGm } from './helpers';

describe('Fase 4B: Historial de revisions, restauració no destructiva i activitat enriquida', () => {
  it('permet al GM consultar i restaurar versions successives de forma coherent i bloqueja jugadors/convidats', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.4b@rol.test', 'GM 4B');
      const otherGm = await createInvitedGm(db, admin.ctx, 'gm2.4b@rol.test', 'GM Altre');
      const camp = await createCampaign(db, gm.ctx, {
        name: 'Campanya 4B',
        systemId: 'dnd5e-2014',
      });

      const invP1 = await createPlayerInvitation(db, gm.ctx, camp.id);
      const regP1 = await acceptPlayerInvitation(db, invP1.rawToken, {
        mode: 'register',
        email: 'p1.4b@rol.test',
        displayName: 'Clara',
        password: 'PlayerPassword123!',
      });
      const p1Ctx = await resolveSession(db, regP1.rawToken);

      const invGuest = await createPlayerInvitation(db, gm.ctx, camp.id);
      const guest = await acceptPlayerInvitation(db, invGuest.rawToken, {
        mode: 'guest',
        displayName: 'Convidat 4B',
      });
      const guestCtx = await resolveSession(db, guest.rawToken);

      // v1: creació inicial (nivell 1, 5/12 PV, 350 PE)
      const created = await createCharacterBase(db, gm.ctx, camp.id, {
        name: 'Aldric',
        memberId: regP1.memberId,
        sheetData: {
          generalInfo: { name: 'Aldric', age: '25 anys' },
          raceAndClass: { race: 'Humà', classes: [{ classId: 'fighter', level: 1 }] },
          abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
          hitPoints: { max: 12, current: 5, temporary: 0, hitDiceUsed: 0, hitDiceUsedByDie: {} },
          progression: { totalLevel: 1, experiencePoints: 350 },
        },
        gmNotes: 'Nota inicial v1',
        reason: 'Creació base',
        sessionRef: 'S0',
      });

      // v2: edició de la jugadora Clara
      const v2Char = await updateCharacterBase(db, p1Ctx, camp.id, created.id, {
        sheetPatch: {
          generalInfo: { age: '26 anys' },
          background: { ideals: 'Lleialtat' },
        },
        reason: 'Ajust de rerefons',
        sessionRef: 'S1',
      });

      // v3: descans curt gastant 1d10
      await applyCharacterRest(db, p1Ctx, camp.id, created.id, {
        restType: 'short',
        hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [4] }],
        expectedUpdatedAt: v2Char.updatedAt.toISOString(),
        reason: 'Descans després del combat',
        sessionRef: 'S1',
      });

      // v4: camp personalitzat + nota privada del GM (només camps privats)
      await upsertCharacterCustomField(db, gm.ctx, camp.id, created.id, 'create', {
        key: 'segell_ocult',
        label: 'Segell ocult',
        type: 'text',
        value: 'ACTIU_SECRET',
        visibility: 'gm_only',
        playerEditable: false,
      });
      await updateCharacterBase(db, gm.ctx, camp.id, created.id, {
        gmNotes: 'Nota privada actualitzada v5',
      });

      // v6: pujada de nivell (1 -> 2)
      const v6Char = await updateCharacterBase(db, gm.ctx, camp.id, created.id, {
        sheetPatch: {
          raceAndClass: { classes: [{ classId: 'fighter', level: 2 }] },
          hitPoints: { max: 20, current: 20 },
        },
        reason: 'Pujada de nivell',
        sessionRef: 'S2',
      });

      // Consulta d'historial: només GM autoritzat
      await expect(
        listCharacterRevisionHistory(db, p1Ctx, camp.id, created.id)
      ).rejects.toMatchObject({ status: 403, code: 'GM_ONLY_HISTORY_FORBIDDEN' });
      await expect(
        listCharacterRevisionHistory(db, guestCtx, camp.id, created.id)
      ).rejects.toMatchObject({ status: 403, code: 'GM_ONLY_HISTORY_FORBIDDEN' });
      await expect(
        listCharacterRevisionHistory(db, otherGm.ctx, camp.id, created.id)
      ).rejects.toMatchObject({ status: 403 });

      const historyBeforeRestore = await listCharacterRevisionHistory(
        db,
        gm.ctx,
        camp.id,
        created.id
      );
      expect(historyBeforeRestore.totalBatches).toBe(6);
      // Ordre més recent primer
      expect(historyBeforeRestore.batches[0]).toMatchObject({
        versionNumber: 6,
        isLatest: true,
        operation: 'character.leveled_up',
        operationLabelCa: 'Pujada de nivell',
        reason: 'Pujada de nivell',
        sessionRef: 'S2',
      });
      const v2Batch = historyBeforeRestore.batches.find((b) => b.versionNumber === 2)!;
      const v6Batch = historyBeforeRestore.batches.find((b) => b.versionNumber === 6)!;
      expect(v2Batch.author).toMatchObject({ displayName: 'Clara', isGm: false });
      expect(v2Batch.operationLabelCa).toBe('Modificació de la fitxa');
      expect(v2Batch.changedFieldLabelsCa).toEqual(
        expect.arrayContaining(['Edat', 'Ideals'])
      );

      // Restauració prohibida per a jugadors/convidats/GM aliè
      await expect(
        restoreCharacterRevision(db, p1Ctx, camp.id, created.id, {
          targetBatchId: v2Batch.batchId,
          position: 'after',
        })
      ).rejects.toMatchObject({ status: 403, code: 'GM_ONLY_RESTORE_FORBIDDEN' });
      await expect(
        restoreCharacterRevision(db, guestCtx, camp.id, created.id, {
          targetBatchId: v2Batch.batchId,
          position: 'after',
        })
      ).rejects.toMatchObject({ status: 403, code: 'GM_ONLY_RESTORE_FORBIDDEN' });

      // No permet restaurar `before` d'una creació inicial
      const v1Batch = historyBeforeRestore.batches.find((b) => b.versionNumber === 1)!;
      await expect(
        restoreCharacterRevision(db, gm.ctx, camp.id, created.id, {
          targetBatchId: v1Batch.batchId,
          position: 'before',
        })
      ).rejects.toMatchObject({ status: 400, code: 'CANNOT_RESTORE_BEFORE_CREATION' });

      // No permet restaurar una versió que ja és idèntica a l'actual
      await expect(
        restoreCharacterRevision(db, gm.ctx, camp.id, created.id, {
          targetBatchId: v6Batch.batchId,
          position: 'after',
        })
      ).rejects.toMatchObject({ status: 400, code: 'REVISION_ALREADY_CURRENT' });

      // Restauració no destructiva de v2 -> crea v7 preservant v1..v6
      const restoredToV2 = await restoreCharacterRevision(db, gm.ctx, camp.id, created.id, {
        targetBatchId: v2Batch.batchId,
        position: 'after',
        expectedUpdatedAt: v6Char.updatedAt.toISOString(),
        reason: 'Tornar a estat pre-descans',
      });
      expect(restoredToV2.restoredVersionNumber).toBe(2);
      const restoredV2Sheet = restoredToV2.character.sheetData as Dnd5e2014SheetData;
      expect(dnd5e2014SheetSchema.safeParse(restoredV2Sheet).success).toBe(true);
      expect(restoredV2Sheet.generalInfo.age).toBe('26 anys');
      expect(restoredV2Sheet.background.ideals).toBe('Lleialtat');
      expect(restoredV2Sheet.raceAndClass.classes).toEqual([
        {
          classId: 'fighter',
          customClassName: null,
          subclassId: null,
          customSubclassName: null,
          level: 1,
        },
      ]);
      expect(restoredV2Sheet.hitPoints.max).toBe(12);
      expect(restoredV2Sheet.hitPoints.current).toBe(5);
      expect(restoredV2Sheet.hitPoints.hitDiceUsed).toBe(0);
      expect(restoredToV2.character.customFields).not.toHaveProperty('segell_ocult');
      expect('gmNotes' in restoredToV2.character && restoredToV2.character.gmNotes).toBe(
        'Nota inicial v1'
      );

      // Restauració successiva: des de v7, restaurar v6 (nivell 2) -> crea v8 preservant v1..v7
      const restoredToV6 = await restoreCharacterRevision(db, gm.ctx, camp.id, created.id, {
        targetBatchId: v6Batch.batchId,
        position: 'after',
        expectedUpdatedAt: restoredToV2.character.updatedAt.toISOString(),
      });
      expect(restoredToV6.restoredVersionNumber).toBe(6);
      const restoredV6Sheet = restoredToV6.character.sheetData as Dnd5e2014SheetData;
      expect(restoredV6Sheet.raceAndClass.classes[0].level).toBe(2);
      expect(restoredV6Sheet.hitPoints.max).toBe(20);
      expect(restoredToV6.character.customFields).toHaveProperty('segell_ocult');
      expect('gmNotes' in restoredToV6.character && restoredToV6.character.gmNotes).toBe(
        'Nota privada actualitzada v5'
      );

      const historyAfterTwoRestores = await listCharacterRevisionHistory(
        db,
        gm.ctx,
        camp.id,
        created.id
      );
      expect(historyAfterTwoRestores.totalBatches).toBe(8);
      expect(historyAfterTwoRestores.batches[0]).toMatchObject({
        versionNumber: 8,
        operation: 'character.revision_restored',
        operationLabelCa: 'Restauració de versió anterior',
      });

      // Activitat enriquida de campanya i ocultació estricta de privacitat
      const gmDetail = await getCampaignDetail(db, gm.ctx, camp.id);
      const p1Detail = await getCampaignDetail(db, p1Ctx, camp.id);

      const gmRestoredActivity = gmDetail.recentActivity.find(
        (a) => a.action === 'character.revision_restored'
      );
      expect(gmRestoredActivity).toMatchObject({
        actionLabelCa: 'Versió anterior restaurada',
        category: 'character',
        actorDisplayName: 'GM 4B',
        characterId: created.id,
        characterName: 'Aldric',
        detailSummaryCa: 'Versió #6',
      });

      // El jugador NO ha de veure restauracions, ni canvis de gmNotes-only, ni camps custom GM
      expect(
        p1Detail.recentActivity.some((a) => a.action === 'character.revision_restored')
      ).toBe(false);
      expect(
        p1Detail.recentActivity.some((a) => a.action === 'character.custom_field_created')
      ).toBe(false);
      expect(
        p1Detail.recentActivity.some(
          (a) =>
            a.action === 'character.updated' &&
            a.actorDisplayName === 'GM 4B' &&
            a.characterId === created.id
        )
      ).toBe(false);
      // Però SÍ veu esdeveniments compartits amb nom llegible, autor i personatge
      expect(
        p1Detail.recentActivity.some(
          (a) =>
            a.action === 'character.leveled_up' &&
            a.actionLabelCa === 'Pujada de nivell' &&
            a.characterName === 'Aldric' &&
            a.detailSummaryCa === 'Nivell 1 → 2'
        )
      ).toBe(true);

      // Verificació SSR: el botó i secció d'historial apareixen només per al GM
      const loadedFull = await getCampaignCharacter(db, gm.ctx, camp.id, created.id);
      const record: CharacterSheetRecord = {
        ...loadedFull,
        sheetData: loadedFull.sheetData as CharacterSheetRecord['sheetData'],
        createdAt: loadedFull.createdAt.toISOString(),
        updatedAt: loadedFull.updatedAt.toISOString(),
      };
      const gmHeaderHtml = renderToStaticMarkup(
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
          access: buildSheetAccessContext(record, true),
          draftName: record.name,
          onChangeName: () => {},
          onOpenHistory: () => {},
        })
      );
      expect(gmHeaderHtml).toContain('Historial');

      const playerHeaderHtml = renderToStaticMarkup(
        React.createElement(CharacterHeader, {
          character: record,
          campaign: {
            id: camp.id,
            name: camp.name,
            systemId: 'dnd5e-2014',
            systemName: 'D&D 5e',
            virtualDiceEnabled: false,
            canManage: false,
            accessRole: 'player',
          },
          access: buildSheetAccessContext(record, false),
          draftName: record.name,
          onChangeName: () => {},
        })
      );
      expect(playerHeaderHtml).not.toContain('Historial');

      const historySectionHtml = renderToStaticMarkup(
        React.createElement(CharacterHistorySection, {
          campaignId: camp.id,
          character: record,
          open: false,
          hasUnsavedChanges: false,
          onToggleOpen: () => {},
          onRestored: () => {},
          onSyncFromServer: async () => {},
        })
      );
      expect(historySectionHtml).toContain('Historial de revisions (GM)');
    } finally {
      await close();
    }
  });

  it('controla concurrència, rollback atòmic, personatges antics i titulars revocats en restaurar', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.4b.tx@rol.test', 'GM 4B TX');
      const camp = await createCampaign(db, gm.ctx, {
        name: 'Campanya 4B Concurrència',
        systemId: 'dnd5e-2014',
      });

      const invP = await createPlayerInvitation(db, gm.ctx, camp.id);
      const regP = await acceptPlayerInvitation(db, invP.rawToken, {
        mode: 'register',
        email: 'revoked.4b@rol.test',
        displayName: 'Biel',
        password: 'PlayerPassword123!',
      });

      // Personatge pre-4A sense revisió inicial
      const [legacy] = await db
        .insert(characters)
        .values({
          campaignId: camp.id,
          memberId: regP.memberId,
          systemId: 'dnd5e-2014',
          name: 'Legacy Hero',
          schemaVersion: 2,
          sheetData: {
            generalInfo: { name: 'Legacy Hero', age: '40 anys' },
            raceAndClass: { race: 'Nan', classes: [{ classId: 'cleric', level: 1 }] },
            hitPoints: { max: 10, current: 10, hitDiceUsed: 0, hitDiceUsedByDie: {} },
          },
          customFields: {},
          fieldPermissions: {},
          gmNotes: '',
        })
        .returning();

      const afterLegacyEdit = await updateCharacterBase(db, gm.ctx, camp.id, legacy.id, {
        sheetPatch: { generalInfo: { age: '41 anys' } },
      });
      const legacyHist = await listCharacterRevisionHistory(db, gm.ctx, camp.id, legacy.id);
      expect(legacyHist.totalBatches).toBe(1);
      const editBatchId = legacyHist.batches[0].batchId;

      // Concurrència: dues restauracions simultànies de `position: 'before'` -> 1 èxit, 1 409 STALE_CHARACTER_STATE
      const [r1, r2] = await Promise.allSettled([
        restoreCharacterRevision(db, gm.ctx, camp.id, legacy.id, {
          targetBatchId: editBatchId,
          position: 'before',
          expectedUpdatedAt: afterLegacyEdit.updatedAt.toISOString(),
        }),
        restoreCharacterRevision(db, gm.ctx, camp.id, legacy.id, {
          targetBatchId: editBatchId,
          position: 'before',
          expectedUpdatedAt: afterLegacyEdit.updatedAt.toISOString(),
        }),
      ]);
      const ok = [r1, r2].filter((r) => r.status === 'fulfilled');
      const fail = [r1, r2].filter((r) => r.status === 'rejected');
      expect(ok).toHaveLength(1);
      expect(fail).toHaveLength(1);
      expect((fail[0] as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: 'STALE_CHARACTER_STATE',
      });

      const afterRestoreBefore = await getCampaignCharacter(db, gm.ctx, camp.id, legacy.id);
      expect((afterRestoreBefore.sheetData as Dnd5e2014SheetData).generalInfo.age).toBe('40 anys');

      // Rollback atòmic si falla audit_logs durant la restauració
      const revsCountBefore = (
        await db
          .select()
          .from(characterRevisions)
          .where(eq(characterRevisions.characterId, legacy.id))
      ).length;
      const auditsCountBefore = (
        await db
          .select()
          .from(auditLogs)
          .where(and(eq(auditLogs.targetId, legacy.id), eq(auditLogs.action, 'character.revision_restored')))
      ).length;

      await db.execute(
        sql.raw(
          "ALTER TABLE audit_logs ADD CONSTRAINT test_restore_audit_fail CHECK (action <> 'character.revision_restored') NOT VALID"
        )
      );
      await expect(
        restoreCharacterRevision(db, gm.ctx, camp.id, legacy.id, {
          targetBatchId: editBatchId,
          position: 'after',
          expectedUpdatedAt: afterRestoreBefore.updatedAt.toISOString(),
        })
      ).rejects.toThrow();

      expect(
        (await getCampaignCharacter(db, gm.ctx, camp.id, legacy.id)).sheetData
      ).toMatchObject({ generalInfo: { age: '40 anys' } });
      expect(
        await db
          .select()
          .from(characterRevisions)
          .where(eq(characterRevisions.characterId, legacy.id))
      ).toHaveLength(revsCountBefore);
      expect(
        await db
          .select()
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.targetId, legacy.id),
              eq(auditLogs.action, 'character.revision_restored')
            )
          )
      ).toHaveLength(auditsCountBefore);
      await db.execute(sql.raw('ALTER TABLE audit_logs DROP CONSTRAINT test_restore_audit_fail'));

      // Titular històric revocat: restaura sense reassignar al membre revocat i retorna avís
      await revokeCampaignMember(db, gm.ctx, camp.id, regP.memberId);
      const afterUnassign = await updateCharacterBase(db, gm.ctx, camp.id, legacy.id, {
        memberId: null,
        sheetPatch: { generalInfo: { age: '50 anys' } },
      });
      const restoredRevokedOwner = await restoreCharacterRevision(db, gm.ctx, camp.id, legacy.id, {
        targetBatchId: editBatchId,
        position: 'after',
        expectedUpdatedAt: afterUnassign.updatedAt.toISOString(),
      });
      expect(restoredRevokedOwner.character.memberId).toBeNull();
      expect(restoredRevokedOwner.character.warnings).toEqual(
        expect.arrayContaining([expect.stringMatching(/membre actiu/i)])
      );
      expect((restoredRevokedOwner.character.sheetData as Dnd5e2014SheetData).generalInfo.age).toBe(
        '41 anys'
      );

      // Comprova que les revisions antigues continuen ordenades i intactes
      const finalRows = await db
        .select()
        .from(characterRevisions)
        .where(eq(characterRevisions.characterId, legacy.id))
        .orderBy(asc(characterRevisions.createdAt));
      expect(finalRows.length).toBeGreaterThan(revsCountBefore);
    } finally {
      await close();
    }
  });
});
