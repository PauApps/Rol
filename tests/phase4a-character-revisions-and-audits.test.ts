import { and, asc, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestDb } from '@/db';
import { auditLogs, characterRevisions, characters } from '@/db/schema';
import {
  dnd5e2014SheetSchema,
  normalizeFieldPermissions,
  type Dnd5e2014SheetData,
} from '@/domain/systems/dnd5e-2014';
import { resolveSession } from '@/server/auth/session';
import { createCampaign, getCampaignDetail } from '@/server/services/campaign-service';
import {
  applyCharacterRest,
  copyCharacterToCampaign,
  createCharacterBase,
  deleteCharacterCustomField,
  updateCharacterBase,
  upsertCharacterCustomField,
} from '@/server/services/character-service';
import {
  REVISION_OPERATION_PATH,
  groupCharacterRevisionBatches,
  reconstructCharacterStateFromRevisions,
  type CharacterRevisionStateSnapshot,
} from '@/server/services/character-revision-service';
import {
  linkGuestToExistingAccount,
  linkGuestToNewAccount,
} from '@/server/services/identity-linking-service';
import {
  acceptPlayerInvitation,
  createPlayerInvitation,
} from '@/server/services/player-invitation-service';
import { bootstrapAdmin, createInvitedGm } from './helpers';

async function readDbSnapshot(
  db: Awaited<ReturnType<typeof createTestDb>>['db'],
  characterId: string
): Promise<CharacterRevisionStateSnapshot> {
  const [row] = await db
    .select()
    .from(characters)
    .where(eq(characters.id, characterId))
    .limit(1);
  return {
    name: row.name,
    memberId: row.memberId,
    sheetData: JSON.parse(JSON.stringify(row.sheetData)) as Dnd5e2014SheetData,
    customFields: JSON.parse(JSON.stringify(row.customFields)) as Record<string, unknown>,
    fieldPermissions: normalizeFieldPermissions(row.fieldPermissions),
    gmNotes: row.gmNotes,
  };
}

describe('Fase 4A: Registre transaccional de character_revisions i auditories coherents', () => {
  it('registra batches agrupats per a totes les operacions, atribueix autors, reconstrueix estats i protegeix secrets', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.4a@rol.test', 'GM 4A');
      const campA = await createCampaign(db, gm.ctx, {
        name: 'Campanya Historial',
        systemId: 'dnd5e-2014',
      });
      const campB = await createCampaign(db, gm.ctx, {
        name: 'Campanya Còpia 4A',
        systemId: 'dnd5e-2014',
      });

      const inv1 = await createPlayerInvitation(db, gm.ctx, campA.id);
      const reg1 = await acceptPlayerInvitation(db, inv1.rawToken, {
        mode: 'register',
        email: 'anna.4a@rol.test',
        displayName: 'Anna',
        password: 'PlayerPassword123!',
      });
      const p1Ctx = await resolveSession(db, reg1.rawToken);
      const p1UserId = p1Ctx!.kind === 'user' ? p1Ctx!.user.id : '';

      const inv2 = await createPlayerInvitation(db, gm.ctx, campA.id);
      const reg2 = await acceptPlayerInvitation(db, inv2.rawToken, {
        mode: 'register',
        email: 'marc.4a@rol.test',
        displayName: 'Marc',
        password: 'PlayerPassword123!',
      });

      const snapshots: CharacterRevisionStateSnapshot[] = [];

      // B0: Creació del personatge pel GM amb nota privada
      const created = await createCharacterBase(db, gm.ctx, campA.id, {
        name: 'Lyra',
        memberId: reg1.memberId,
        sheetData: {
          generalInfo: { name: 'Lyra', age: '22 anys' },
          raceAndClass: { race: 'Humà', classes: [{ classId: 'fighter', level: 1 }] },
          abilities: { str: 16, dex: 12, con: 14, int: 10, wis: 10, cha: 10 },
          hitPoints: { max: 12, current: 5, temporary: 0, hitDiceUsed: 0, hitDiceUsedByDie: {} },
          resourceUsage: { 'class:fighter:second_wind': 1 },
          progression: { totalLevel: 1, experiencePoints: 350 },
        },
        gmNotes: 'SECRET_DEL_GM_NO_FILTRAR',
        reason: 'Creació inicial',
        sessionRef: 'S0',
      });
      snapshots.push(await readDbSnapshot(db, created.id));

      // B1: Edició múltiple per jugadora registrada (ha de desar tant userId com memberId)
      const afterEdit = await updateCharacterBase(db, p1Ctx, campA.id, created.id, {
        sheetPatch: {
          generalInfo: { age: '23 anys', faith: 'Sol' },
          background: { ideals: 'Protegir el poble' },
        },
        reason: 'Actualització de rerefons',
        sessionRef: 'S1',
      });
      snapshots.push(await readDbSnapshot(db, created.id));

      // Edició sense canvis reals (no-op) -> NO ha de generar batch buit a character_revisions
      const afterNoOp = await updateCharacterBase(db, p1Ctx, campA.id, created.id, {
        sheetPatch: { generalInfo: { age: '23 anys' } },
      });

      // B2: Descans curt gastant 1 dau de cop
      const afterShort = await applyCharacterRest(db, p1Ctx, campA.id, created.id, {
        restType: 'short',
        hitDiceToSpend: [{ dieSize: 10, count: 1, rolls: [4] }],
        expectedUpdatedAt: afterNoOp.updatedAt.toISOString(),
        reason: 'Descans a la fonda',
        sessionRef: 'S1',
      });
      snapshots.push(await readDbSnapshot(db, created.id));

      // B3: Descans llarg
      await applyCharacterRest(db, p1Ctx, campA.id, created.id, {
        restType: 'long',
        expectedUpdatedAt: afterShort.character.updatedAt.toISOString(),
        reason: 'Nit al campament',
        sessionRef: 'S1',
      });
      snapshots.push(await readDbSnapshot(db, created.id));

      // B4: Camp personalitzat gm_only (creació)
      await upsertCharacterCustomField(db, gm.ctx, campA.id, created.id, 'create', {
        key: 'marca_oculta',
        label: 'Marca oculta',
        type: 'text',
        value: 'VALOR_SECRET_CUSTOM',
        visibility: 'gm_only',
        playerEditable: false,
        reason: 'Trama secreta',
      });
      snapshots.push(await readDbSnapshot(db, created.id));

      // B5: Camp personalitzat públic (creació + actualització + eliminació)
      await upsertCharacterCustomField(db, gm.ctx, campA.id, created.id, 'create', {
        key: 'honor',
        label: 'Honor',
        type: 'number',
        value: 2,
        visibility: 'public',
        playerEditable: true,
      });
      snapshots.push(await readDbSnapshot(db, created.id));

      // B6: Jugadora modifica el valor del camp personalitzat `honor`
      await upsertCharacterCustomField(db, p1Ctx, campA.id, created.id, 'update', {
        key: 'honor',
        value: 5,
        reason: 'Acte heroic',
        sessionRef: 'S2',
      });
      snapshots.push(await readDbSnapshot(db, created.id));

      // B7: GM elimina el camp `honor`
      await deleteCharacterCustomField(db, gm.ctx, campA.id, created.id, 'honor');
      snapshots.push(await readDbSnapshot(db, created.id));

      // B8: Pujada de nivell (1 -> 2, ja té 350 PE >= 300)
      await updateCharacterBase(db, gm.ctx, campA.id, created.id, {
        sheetPatch: {
          raceAndClass: { classes: [{ classId: 'fighter', level: 2 }] },
          hitPoints: { max: 20, current: 20 },
        },
        reason: 'Pujada de nivell',
        sessionRef: 'S2',
      });
      snapshots.push(await readDbSnapshot(db, created.id));

      // B9: Reassignació de propietari (reg1 -> reg2)
      await updateCharacterBase(db, gm.ctx, campA.id, created.id, {
        memberId: reg2.memberId,
        reason: 'Canvi de jugador',
      });
      snapshots.push(await readDbSnapshot(db, created.id));

      // Verifica totes les files i batches
      const rawRows = await db
        .select()
        .from(characterRevisions)
        .where(eq(characterRevisions.characterId, created.id))
        .orderBy(asc(characterRevisions.createdAt));

      const batches = groupCharacterRevisionBatches(rawRows);
      expect(batches.map((b) => b.operation)).toEqual([
        'character.base_created',
        'character.updated',
        'character.short_rest',
        'character.long_rest',
        'character.custom_field_created',
        'character.custom_field_created',
        'character.custom_field_updated',
        'character.custom_field_deleted',
        'character.leveled_up',
        'character.owner_changed',
      ]);
      expect(batches).toHaveLength(snapshots.length);

      // Comprova autoria (userId + memberId) i metadades de sessió/motiu
      expect(batches[0]).toMatchObject({
        changedByUserId: gm.user.id,
        changedByMemberId: null,
        reason: 'Creació inicial',
        sessionRef: 'S0',
      });
      expect(batches[1]).toMatchObject({
        changedByUserId: p1UserId,
        changedByMemberId: reg1.memberId,
        reason: 'Actualització de rerefons',
        sessionRef: 'S1',
      });
      // L'edició de la jugadora NO ha d'incloure gmNotes ni el camp gm_only
      expect(batches[1].changedFields).not.toContain('gmNotes');
      expect(batches[2].changedByUserId).toBe(p1UserId);
      expect(batches[2].changedByMemberId).toBe(reg1.memberId);
      expect(batches[6].changedFields).toEqual(['customFields.honor']);
      expect(batches[6].changedByUserId).toBe(p1UserId);
      expect(batches[6].changedByMemberId).toBe(reg1.memberId);
      expect(batches[8].metadata).toEqual({ previousLevel: 1, newLevel: 2 });

      // Totes les files tenen una fila `$operation` d'ancoratge
      expect(rawRows.filter((r) => r.fieldPath === REVISION_OPERATION_PATH)).toHaveLength(10);

      // Reconstrucció coherent CAP ENRERE i CAP ENDAVANT per a cada batch B0..B9
      const currentSnapshot = snapshots[snapshots.length - 1];
      for (let i = 0; i < batches.length; i++) {
        const backward = reconstructCharacterStateFromRevisions({
          currentState: currentSnapshot,
          rows: rawRows,
          targetBatchId: batches[i].batchId,
          position: 'after',
        });
        const forward = reconstructCharacterStateFromRevisions({
          rows: rawRows,
          targetBatchId: batches[i].batchId,
          position: 'after',
        });
        expect(backward).toEqual(snapshots[i]);
        expect(forward).toEqual(snapshots[i]);
        expect(dnd5e2014SheetSchema.safeParse(backward.sheetData).success).toBe(true);
      }

      // Accions específiques d'auditoria i protecció de privacitat
      const charAudits = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, created.id));
      expect(charAudits.some((a) => a.action === 'character.leveled_up')).toBe(true);
      expect(charAudits.some((a) => a.action === 'character.owner_changed')).toBe(true);

      // Cap secret (`SECRET_DEL_GM_NO_FILTRAR` o `VALOR_SECRET_CUSTOM`) no pot aparèixer a audit_logs.metadata
      const serializedAuditMeta = JSON.stringify(charAudits.map((a) => a.metadata));
      expect(serializedAuditMeta).not.toContain('SECRET_DEL_GM_NO_FILTRAR');
      expect(serializedAuditMeta).not.toContain('VALOR_SECRET_CUSTOM');

      // Visibilitat a `recentActivity`: `character.leveled_up` és visible al jugador; `character.owner_changed` només GM
      const gmDetail = await getCampaignDetail(db, gm.ctx, campA.id);
      const p1Detail = await getCampaignDetail(db, p1Ctx, campA.id);
      expect(gmDetail.recentActivity.some((a) => a.action === 'character.owner_changed')).toBe(true);
      expect(gmDetail.recentActivity.some((a) => a.action === 'character.leveled_up')).toBe(true);
      expect(p1Detail.recentActivity.some((a) => a.action === 'character.leveled_up')).toBe(true);
      expect(p1Detail.recentActivity.some((a) => a.action === 'character.owner_changed')).toBe(false);

      // Còpia selectiva crea batch inicial `character.copied_from_campaign`
      const copied = await copyCharacterToCampaign(db, gm.ctx, campA.id, created.id, {
        targetCampaignId: campB.id,
        targetName: 'Lyra Copiada',
        sections: {
          identity: true,
          raceAndSubrace: true,
          initialClass: true,
          background: true,
          abilities: true,
          storyAndAppearance: true,
        },
        reason: 'Nova campanya',
        sessionRef: 'C2-S0',
      });
      const copyRevs = await db
        .select()
        .from(characterRevisions)
        .where(eq(characterRevisions.characterId, copied.character.id));
      const copyBatches = groupCharacterRevisionBatches(copyRevs);
      expect(copyBatches).toHaveLength(1);
      expect(copyBatches[0]).toMatchObject({
        operation: 'character.copied_from_campaign',
        changedByUserId: gm.user.id,
        changedByMemberId: null,
        reason: 'Nova campanya',
        sessionRef: 'C2-S0',
      });
      expect(copyBatches[0].metadata).toMatchObject({
        sourceCampaignId: campA.id,
        sourceCharacterId: created.id,
      });

      // Comprova que `afterEdit` va deixar un batch amb reason/sessionRef
      expect(afterEdit.id).toBe(created.id);
    } finally {
      await close();
    }
  });

  it('fa rollback conjunt de character, character_revisions i audit_logs si falla la transacció', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.tx4a@rol.test', 'GM TX');
      const camp = await createCampaign(db, gm.ctx, {
        name: 'Campanya Rollback 4A',
        systemId: 'dnd5e-2014',
      });

      const created = await createCharacterBase(db, gm.ctx, camp.id, {
        name: 'Bran',
        sheetData: {
          generalInfo: { name: 'Bran', age: '30 anys' },
          raceAndClass: { race: 'Humà', classes: [{ classId: 'fighter', level: 1 }] },
          hitPoints: { max: 12, current: 12, hitDiceUsed: 0, hitDiceUsedByDie: {} },
        },
      });

      const revsBefore = await db
        .select()
        .from(characterRevisions)
        .where(eq(characterRevisions.characterId, created.id));
      const auditsBefore = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, created.id));

      // Simula una fallada real en inserir la fila de revisió dins la transacció
      await db.execute(
        sql.raw(
          "ALTER TABLE character_revisions ADD CONSTRAINT test_rev_fail_chk CHECK (reason IS DISTINCT FROM '__SIMULATE_REV_FAIL__')"
        )
      );
      await expect(
        updateCharacterBase(db, gm.ctx, camp.id, created.id, {
          sheetPatch: { generalInfo: { age: '99 anys' } },
          reason: '__SIMULATE_REV_FAIL__',
        })
      ).rejects.toThrow();

      const snapAfterRevFail = await readDbSnapshot(db, created.id);
      expect(snapAfterRevFail.sheetData.generalInfo.age).toBe('30 anys');
      expect(
        await db
          .select()
          .from(characterRevisions)
          .where(eq(characterRevisions.characterId, created.id))
      ).toHaveLength(revsBefore.length);
      expect(
        await db.select().from(auditLogs).where(eq(auditLogs.targetId, created.id))
      ).toHaveLength(auditsBefore.length);

      await db.execute(sql.raw('ALTER TABLE character_revisions DROP CONSTRAINT test_rev_fail_chk'));

      // Simula una fallada real en inserir `audit_logs` DESPRÉS d'haver inserit `character_revisions`
      await db.execute(
        sql.raw(
          "ALTER TABLE audit_logs ADD CONSTRAINT test_audit_fail_chk CHECK (action <> 'character.short_rest')"
        )
      );
      await expect(
        applyCharacterRest(db, gm.ctx, camp.id, created.id, {
          restType: 'short',
          expectedUpdatedAt: created.updatedAt.toISOString(),
        })
      ).rejects.toThrow();

      expect(
        await db
          .select()
          .from(characterRevisions)
          .where(eq(characterRevisions.characterId, created.id))
      ).toHaveLength(revsBefore.length);
      expect(
        await db.select().from(auditLogs).where(eq(auditLogs.targetId, created.id))
      ).toHaveLength(auditsBefore.length);

      await db.execute(sql.raw('ALTER TABLE audit_logs DROP CONSTRAINT test_audit_fail_chk'));
    } finally {
      await close();
    }
  });

  it('preserva íntegra l’autoria de revisions i auditories en vincular o fusionar un convidat amb compte', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.merge4a@rol.test', 'GM Merge');
      const camp = await createCampaign(db, gm.ctx, {
        name: 'Campanya Fusió 4A',
        systemId: 'dnd5e-2014',
      });

      // Cas A: convidat -> compte nou
      const invGuest1 = await createPlayerInvitation(db, gm.ctx, camp.id);
      const guest1 = await acceptPlayerInvitation(db, invGuest1.rawToken, {
        mode: 'guest',
        displayName: 'Convidat Nou',
      });
      const guest1Ctx = await resolveSession(db, guest1.rawToken);

      const char1 = await createCharacterBase(db, guest1Ctx, camp.id, {
        name: 'Talia',
        sheetData: { generalInfo: { name: 'Talia', age: '20 anys' } },
      });
      await updateCharacterBase(db, guest1Ctx, camp.id, char1.id, {
        sheetPatch: { generalInfo: { age: '21 anys' } },
      });

      const linkedNew = await linkGuestToNewAccount(db, guest1Ctx, {
        email: 'talia.new@rol.test',
        displayName: 'Talia Registrada',
        password: 'PlayerPassword123!',
      });

      const revsNew = await db
        .select()
        .from(characterRevisions)
        .where(eq(characterRevisions.characterId, char1.id));
      expect(revsNew.length).toBeGreaterThan(0);
      for (const rev of revsNew) {
        expect(rev.changedByMemberId).toBe(guest1.memberId);
        expect(rev.changedByUserId).toBe(linkedNew.user.id);
      }

      const auditsNew = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.actorMemberId, guest1.memberId));
      expect(auditsNew.length).toBeGreaterThan(0);
      for (const audit of auditsNew) {
        expect(audit.actorUserId).toBe(linkedNew.user.id);
      }

      // Cas B: convidat -> compte existent que ja és membre de la mateixa campanya (fusió + eliminació del convidat)
      const invReg = await createPlayerInvitation(db, gm.ctx, camp.id);
      const reg = await acceptPlayerInvitation(db, invReg.rawToken, {
        mode: 'register',
        email: 'existent.4a@rol.test',
        displayName: 'Jugador Existent',
        password: 'PlayerPassword123!',
      });
      const regCtx = await resolveSession(db, reg.rawToken);
      const regUserId = regCtx!.kind === 'user' ? regCtx!.user.id : '';

      const invGuest2 = await createPlayerInvitation(db, gm.ctx, camp.id);
      const guest2 = await acceptPlayerInvitation(db, invGuest2.rawToken, {
        mode: 'guest',
        displayName: 'Convidat Fusió',
      });
      const guest2Ctx = await resolveSession(db, guest2.rawToken);

      const char2 = await createCharacterBase(db, guest2Ctx, camp.id, {
        name: 'Orin',
        sheetData: { generalInfo: { name: 'Orin', age: '28 anys' } },
      });
      await updateCharacterBase(db, guest2Ctx, camp.id, char2.id, {
        sheetPatch: { generalInfo: { age: '29 anys' } },
      });

      const mergedRes = await linkGuestToExistingAccount(db, guest2Ctx, {
        email: 'existent.4a@rol.test',
        password: 'PlayerPassword123!',
      });
      expect(mergedRes.merged).toBe(true);
      expect(mergedRes.memberId).toBe(reg.memberId);

      // Zero revisions o auditories poden quedar òrfenes (ON DELETE SET NULL)
      const revsMerged = await db
        .select()
        .from(characterRevisions)
        .where(eq(characterRevisions.characterId, char2.id))
        .orderBy(asc(characterRevisions.createdAt));
      expect(revsMerged.length).toBeGreaterThan(0);
      for (const rev of revsMerged) {
        expect(rev.changedByMemberId).toBe(reg.memberId);
        expect(rev.changedByUserId).toBe(regUserId);
      }

      // A més, s'ha registrat el canvi de titularitat (`character.owner_changed`) a revisions i auditories
      const mergedBatches = groupCharacterRevisionBatches(revsMerged);
      const ownerBatch = mergedBatches.find((b) => b.operation === 'character.owner_changed');
      expect(ownerBatch).toBeDefined();
      expect(ownerBatch!.diffs).toEqual([
        {
          fieldPath: 'memberId',
          previousValue: guest2.memberId,
          newValue: reg.memberId,
        },
      ]);

      const ownerAudits = await db
        .select()
        .from(auditLogs)
        .where(
          and(eq(auditLogs.targetId, char2.id), eq(auditLogs.action, 'character.owner_changed'))
        );
      expect(ownerAudits).toHaveLength(1);
      expect(ownerAudits[0]).toMatchObject({
        actorUserId: regUserId,
        actorMemberId: reg.memberId,
      });

      const remainingNullMemberAudits = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.campaignId, camp.id),
            eq(auditLogs.action, 'player_invitation.accepted_guest'),
            eq(auditLogs.targetId, guest2.memberId)
          )
        );
      expect(remainingNullMemberAudits).toHaveLength(1);
      expect(remainingNullMemberAudits[0]).toMatchObject({
        actorMemberId: reg.memberId,
        actorUserId: regUserId,
      });
    } finally {
      await close();
    }
  });
});
