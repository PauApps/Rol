import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createTestDb } from '@/db';
import { auditLogs, campaignMembers, characters, users } from '@/db/schema';
import type { Dnd5e2014SheetData } from '@/domain/systems/dnd5e-2014';
import { resolveSession } from '@/server/auth/session';
import {
  createCampaign,
  getCampaignDetail,
  listCampaignsForActor,
  updateCampaignCharacterRules,
} from '@/server/services/campaign-service';
import {
  copyCharacterToCampaign,
  createCharacterBase,
  getCampaignCharacter,
  updateCharacterBase,
  upsertCharacterCustomField,
} from '@/server/services/character-service';
import {
  acceptPlayerInvitation,
  createPlayerInvitation,
  revokeCampaignMember,
} from '@/server/services/player-invitation-service';
import { bootstrapAdmin, createInvitedGm } from './helpers';

const FULL_SECTIONS = {
  identity: true,
  raceAndSubrace: true,
  initialClass: true,
  background: true,
  abilities: true,
  storyAndAppearance: true,
};

describe('Fase 3C.4 (Hotfix): Còpia selectiva amb incorporació automàtica del propietari', () => {
  it('incorpora automàticament el propietari registrat, reutilitza membres existents, protegeix permisos/privacitat i preserva l’original', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gmA = await createInvitedGm(db, admin.ctx, 'gm.copy.a@rol.test', 'GM A');
      const gmB = await createInvitedGm(db, admin.ctx, 'gm.copy.b@rol.test', 'GM B');

      const campA = await createCampaign(db, gmA.ctx, {
        name: 'Campanya Origen',
        systemId: 'dnd5e-2014',
      });
      const campB = await createCampaign(db, gmA.ctx, {
        name: 'Campanya Destí',
        systemId: 'dnd5e-2014',
      });
      const campOther = await createCampaign(db, gmB.ctx, {
        name: 'Campanya GM B',
        systemId: 'dnd5e-2014',
      });

      // Jugador registrat només a campA (no és membre de campB)
      const invA = await createPlayerInvitation(db, gmA.ctx, campA.id);
      const regA = await acceptPlayerInvitation(db, invA.rawToken, {
        mode: 'register',
        email: 'heroina@rol.test',
        displayName: 'Laia',
        password: 'PlayerPassword123!',
      });
      const playerCtx = await resolveSession(db, regA.rawToken);
      expect(playerCtx?.kind).toBe('user');
      const playerUserId = playerCtx!.kind === 'user' ? playerCtx!.user.id : '';

      // Personatge del jugador a campA
      const original = await createCharacterBase(db, gmA.ctx, campA.id, {
        name: 'Nyra',
        memberId: regA.memberId,
        sheetData: {
          generalInfo: { name: 'Nyra', age: '24 anys' },
          raceAndClass: { race: 'Elf', classes: [{ classId: 'ranger', level: 3 }] },
          abilities: { str: 10, dex: 16, con: 14, int: 10, wis: 14, cha: 10 },
          background: { backgroundName: 'Foraster', backstory: 'Exploradora del nord.' },
          progression: { totalLevel: 3, experiencePoints: 900 },
        },
        gmNotes: 'Secret original del GM',
      });

      // Comprova que encara no és membre de campB
      expect(
        await db
          .select()
          .from(campaignMembers)
          .where(
            and(eq(campaignMembers.campaignId, campB.id), eq(campaignMembers.userId, playerUserId))
          )
      ).toHaveLength(0);

      // 1. GM A copia Nyra a campB -> s'incorpora automàticament Laia com a jugadora i queda propietària
      const firstCopy = await copyCharacterToCampaign(db, gmA.ctx, campA.id, original.id, {
        targetCampaignId: campB.id,
        targetName: 'Nyra (Destí)',
        sections: FULL_SECTIONS,
      });

      expect(firstCopy.ownerAssignment).toMatchObject({
        status: 'assigned_new_member',
        userId: playerUserId,
        displayName: 'Laia',
      });
      expect(firstCopy.character.memberId).toBe(firstCopy.ownerAssignment.memberId);

      const campBMembersAfterFirst = await db
        .select()
        .from(campaignMembers)
        .where(
          and(eq(campaignMembers.campaignId, campB.id), eq(campaignMembers.userId, playerUserId))
        );
      expect(campBMembersAfterFirst).toHaveLength(1);
      expect(campBMembersAfterFirst[0]).toMatchObject({
        id: firstCopy.character.memberId,
        memberType: 'registered',
        status: 'active',
        displayName: 'Laia',
      });

      const autoJoinLogs = await db
        .select()
        .from(auditLogs)
        .where(
          and(
            eq(auditLogs.campaignId, campB.id),
            eq(auditLogs.action, 'campaign_member.auto_joined_from_copy')
          )
        );
      expect(autoJoinLogs).toHaveLength(1);

      // 2. Segona còpia a campB -> reutilitza el membre existent sense duplicats
      const secondCopy = await copyCharacterToCampaign(db, gmA.ctx, campA.id, original.id, {
        targetCampaignId: campB.id,
        targetName: 'Nyra (Alternativa)',
        sections: FULL_SECTIONS,
      });
      expect(secondCopy.ownerAssignment).toMatchObject({
        status: 'assigned_existing_member',
        userId: playerUserId,
        memberId: campBMembersAfterFirst[0].id,
      });
      expect(secondCopy.character.memberId).toBe(campBMembersAfterFirst[0].id);

      const campBMembersAfterSecond = await db
        .select()
        .from(campaignMembers)
        .where(
          and(eq(campaignMembers.campaignId, campB.id), eq(campaignMembers.userId, playerUserId))
        );
      expect(campBMembersAfterSecond).toHaveLength(1);

      // 3. El jugador pot accedir a campB i editar el seu personatge segons permisos
      const playerCampaigns = await listCampaignsForActor(db, playerCtx);
      const joinedCampB = playerCampaigns.find((c) => c.id === campB.id);
      expect(joinedCampB?.roleInCampaign).toBe('player');

      const playerView = await getCampaignCharacter(db, playerCtx, campB.id, firstCopy.character.id);
      expect(playerView.isMine).toBe(true);
      expect(playerView.canEdit).toBe(true);

      const editedByPlayer = await updateCharacterBase(
        db,
        playerCtx,
        campB.id,
        firstCopy.character.id,
        {
          sheetPatch: {
            generalInfo: { age: '25 anys' },
            background: { ideals: 'Protegir el bosc' },
          },
        }
      );
      expect((editedByPlayer.sheetData as Dnd5e2014SheetData).generalInfo.age).toBe('25 anys');

      // 4. El jugador NO pot accedir a camps privats del GM ni modificar-los
      await updateCharacterBase(db, gmA.ctx, campB.id, firstCopy.character.id, {
        gmNotes: 'Trama secreta de campB',
        fieldPermissions: {
          gmOnlyFields: ['background.additionalNotes'],
        },
        sheetPatch: {
          background: { additionalNotes: 'Nota interna oculta' },
        },
      });
      await upsertCharacterCustomField(db, gmA.ctx, campB.id, firstCopy.character.id, 'create', {
        key: 'secret_camp_b',
        label: 'Secret GM',
        type: 'text',
        value: 'No visible',
        visibility: 'gm_only',
        playerEditable: false,
      });

      const playerViewAfterSecrets = await getCampaignCharacter(
        db,
        playerCtx,
        campB.id,
        firstCopy.character.id
      );
      expect('gmNotes' in playerViewAfterSecrets).toBe(false);
      expect('fieldPermissions' in playerViewAfterSecrets).toBe(false);
      expect(
        (playerViewAfterSecrets.sheetData as Dnd5e2014SheetData).background.additionalNotes
      ).toBeUndefined();
      expect(playerViewAfterSecrets.customFields).not.toHaveProperty('secret_camp_b');

      await expect(
        updateCharacterBase(db, playerCtx, campB.id, firstCopy.character.id, {
          gmNotes: 'Intent d’edició',
        })
      ).rejects.toMatchObject({ status: 403, code: 'GM_ONLY_FIELD_FORBIDDEN' });

      // 6. La titularitat i dades del personatge original no canvien
      const reloadedOriginal = await getCampaignCharacter(db, gmA.ctx, campA.id, original.id);
      expect(reloadedOriginal.memberId).toBe(regA.memberId);
      expect(reloadedOriginal.name).toBe('Nyra');
      expect(reloadedOriginal.gmNotes).toBe('Secret original del GM');

      // 7. Els permisos del GM continuen intactes i el jugador no obté privilegis de GM
      const gmDetail = await getCampaignDetail(db, gmA.ctx, campB.id);
      expect(gmDetail.accessRole).toBe('gm');
      expect(gmDetail.canManage).toBe(true);

      const playerDetail = await getCampaignDetail(db, playerCtx, campB.id);
      expect(playerDetail.accessRole).toBe('player');
      expect(playerDetail.canManage).toBe(false);

      await expect(createPlayerInvitation(db, playerCtx, campB.id)).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        updateCampaignCharacterRules(db, playerCtx, campB.id, { virtualDiceEnabled: true })
      ).rejects.toMatchObject({ status: 403 });

      const [userRow] = await db
        .select({ role: users.role, status: users.status })
        .from(users)
        .where(eq(users.id, playerUserId))
        .limit(1);
      expect(userRow).toEqual({ role: 'player', status: 'active' });

      // GM A no és GM de campOther (encara que hi fos jugador) -> no pot copiar un altre jugador
      const invAInOther = await createPlayerInvitation(db, gmB.ctx, campOther.id);
      await acceptPlayerInvitation(db, invAInOther.rawToken, {
        mode: 'login',
        email: 'gm.copy.a@rol.test',
        password: 'GmPassword123!',
      });
      await expect(
        copyCharacterToCampaign(db, gmA.ctx, campA.id, original.id, {
          targetCampaignId: campOther.id,
          targetName: 'Nyra Il·legal',
          sections: FULL_SECTIONS,
        })
      ).rejects.toMatchObject({ status: 403, code: 'TARGET_CAMPAIGN_GM_REQUIRED' });

      // Reactivació d'un membre revocat -> sense duplicar files
      await revokeCampaignMember(db, gmA.ctx, campB.id, campBMembersAfterFirst[0].id);
      const reactivatedCopy = await copyCharacterToCampaign(db, gmA.ctx, campA.id, original.id, {
        targetCampaignId: campB.id,
        targetName: 'Nyra (Reactivada)',
        sections: FULL_SECTIONS,
      });
      expect(reactivatedCopy.ownerAssignment).toMatchObject({
        status: 'assigned_reactivated_member',
        memberId: campBMembersAfterFirst[0].id,
      });
      const campBMembersAfterReactivation = await db
        .select()
        .from(campaignMembers)
        .where(
          and(eq(campaignMembers.campaignId, campB.id), eq(campaignMembers.userId, playerUserId))
        );
      expect(campBMembersAfterReactivation).toHaveLength(1);
      expect(campBMembersAfterReactivation[0].status).toBe('active');
    } finally {
      await close();
    }
  });

  it('fa rollback complet si la còpia falla i rebutja propietaris convidats o comptes bloquejats', async () => {
    const { db, close } = await createTestDb();
    try {
      const admin = await bootstrapAdmin(db);
      const gm = await createInvitedGm(db, admin.ctx, 'gm.rollback@rol.test', 'GM Rollback');

      const campA = await createCampaign(db, gm.ctx, {
        name: 'Origen Rollback',
        systemId: 'dnd5e-2014',
      });
      const campStrict = await createCampaign(db, gm.ctx, {
        name: 'Destí Estricte',
        systemId: 'dnd5e-2014',
      });
      const campLimit = await createCampaign(db, gm.ctx, {
        name: 'Destí Límit 0',
        systemId: 'dnd5e-2014',
      });
      const campFailDb = await createCampaign(db, gm.ctx, {
        name: 'Destí Error BD',
        systemId: 'dnd5e-2014',
      });
      const campClean = await createCampaign(db, gm.ctx, {
        name: 'Destí Net',
        systemId: 'dnd5e-2014',
      });

      await updateCampaignCharacterRules(db, gm.ctx, campStrict.id, {
        creationConfig: {
          freedomMode: 'strict',
          startingLevel: 1,
          allowedRaces: ['Nan'],
        },
      });
      await updateCampaignCharacterRules(db, gm.ctx, campLimit.id, {
        maxCharactersPerPlayer: 1,
      });

      // Jugador registrat a campA
      const invReg = await createPlayerInvitation(db, gm.ctx, campA.id);
      const reg = await acceptPlayerInvitation(db, invReg.rawToken, {
        mode: 'register',
        email: 'rollback.player@rol.test',
        displayName: 'Arnau',
        password: 'PlayerPassword123!',
      });
      const playerCtx = await resolveSession(db, reg.rawToken);
      const playerUserId = playerCtx!.kind === 'user' ? playerCtx!.user.id : '';

      const elfChar = await createCharacterBase(db, gm.ctx, campA.id, {
        name: 'Faelen',
        memberId: reg.memberId,
        sheetData: {
          raceAndClass: { race: 'Elf', classes: [{ classId: 'wizard', level: 1 }] },
          abilities: { str: 8, dex: 14, con: 12, int: 16, wis: 12, cha: 10 },
        },
      });

      // 5a. Restriccions de creació de destinació preservades:
      // - Per al GM, retorna avís (`warnings`) com en `createCharacterBase`
      // - Per al jugador, bloqueja amb 400 CREATION_RESTRICTION_VIOLATION
      const gmStrictCopy = await copyCharacterToCampaign(db, gm.ctx, campA.id, elfChar.id, {
        targetCampaignId: campStrict.id,
        targetName: 'Faelen Elf GM',
        sections: FULL_SECTIONS,
      });
      expect(gmStrictCopy.character.warnings).toEqual(
        expect.arrayContaining([expect.stringMatching(/Elf.*Nan|races permeses/i)])
      );
      await expect(
        copyCharacterToCampaign(db, playerCtx, campA.id, elfChar.id, {
          targetCampaignId: campStrict.id,
          targetName: 'Faelen Elf Player',
          sections: FULL_SECTIONS,
        })
      ).rejects.toMatchObject({ status: 400, code: 'CREATION_RESTRICTION_VIOLATION' });

      expect(
        await db.select().from(campaignMembers).where(eq(campaignMembers.campaignId, campStrict.id))
      ).toHaveLength(1);
      expect(
        await db.select().from(characters).where(eq(characters.campaignId, campStrict.id))
      ).toHaveLength(1);

      // 5b. Límit màxim per jugador respectat (1r entra i s'incorpora; 2n queda rebutjat amb 403)
      const firstLimitCopy = await copyCharacterToCampaign(db, gm.ctx, campA.id, elfChar.id, {
        targetCampaignId: campLimit.id,
        targetName: 'Faelen Limit 1',
        sections: FULL_SECTIONS,
      });
      expect(firstLimitCopy.ownerAssignment.status).toBe('assigned_new_member');

      await expect(
        copyCharacterToCampaign(db, gm.ctx, campA.id, elfChar.id, {
          targetCampaignId: campLimit.id,
          targetName: 'Faelen Limit 2',
          sections: FULL_SECTIONS,
        })
      ).rejects.toMatchObject({ status: 403, code: 'CHARACTER_LIMIT_REACHED' });

      expect(
        await db.select().from(campaignMembers).where(eq(campaignMembers.campaignId, campLimit.id))
      ).toHaveLength(1);
      expect(
        await db.select().from(characters).where(eq(characters.campaignId, campLimit.id))
      ).toHaveLength(1);

      // 5c. Fallada real de BD en inserir `characters` DESPRÉS d'inserir `campaign_members`
      await db.execute(
        sql.raw(
          "ALTER TABLE characters ADD CONSTRAINT test_copy_fail_chk CHECK (name <> '__SIMULATE_DB_COPY_FAILURE__')"
        )
      );
      await expect(
        copyCharacterToCampaign(db, gm.ctx, campA.id, elfChar.id, {
          targetCampaignId: campFailDb.id,
          targetName: '__SIMULATE_DB_COPY_FAILURE__',
          sections: FULL_SECTIONS,
        })
      ).rejects.toThrow();

      expect(
        await db.select().from(campaignMembers).where(eq(campaignMembers.campaignId, campFailDb.id))
      ).toHaveLength(0);
      expect(
        await db.select().from(characters).where(eq(characters.campaignId, campFailDb.id))
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(auditLogs)
          .where(
            and(
              eq(auditLogs.campaignId, campFailDb.id),
              eq(auditLogs.action, 'campaign_member.auto_joined_from_copy')
            )
          )
      ).toHaveLength(0);

      // Un cop eliminada la restricció simulada, la còpia completa funciona correctament
      await db.execute(sql.raw('ALTER TABLE characters DROP CONSTRAINT test_copy_fail_chk'));
      const recoveredCopy = await copyCharacterToCampaign(db, gm.ctx, campA.id, elfChar.id, {
        targetCampaignId: campFailDb.id,
        targetName: 'Faelen OK',
        sections: FULL_SECTIONS,
      });
      expect(recoveredCopy.ownerAssignment.status).toBe('assigned_new_member');

      // 6. Propietari convidat sense compte registrat -> rebutjat amb 400 OWNER_ACCOUNT_REQUIRED
      const invGuest = await createPlayerInvitation(db, gm.ctx, campA.id);
      const guestReg = await acceptPlayerInvitation(db, invGuest.rawToken, {
        mode: 'guest',
        displayName: 'Convidat Sense Compte',
      });
      const guestChar = await createCharacterBase(db, gm.ctx, campA.id, {
        name: 'Personatge Convidat',
        memberId: guestReg.memberId,
        sheetData: {
          raceAndClass: { race: 'Humà', classes: [{ classId: 'fighter', level: 1 }] },
        },
      });
      await expect(
        copyCharacterToCampaign(db, gm.ctx, campA.id, guestChar.id, {
          targetCampaignId: campClean.id,
          targetName: 'Còpia Convidat',
          sections: FULL_SECTIONS,
        })
      ).rejects.toMatchObject({ status: 400, code: 'OWNER_ACCOUNT_REQUIRED' });
      expect(
        await db.select().from(campaignMembers).where(eq(campaignMembers.campaignId, campClean.id))
      ).toHaveLength(0);

      // 7. Compte propietari bloquejat -> rebutjat amb 403 OWNER_ACCOUNT_INVALID
      await db.update(users).set({ status: 'blocked' }).where(eq(users.id, playerUserId));
      await expect(
        copyCharacterToCampaign(db, gm.ctx, campA.id, elfChar.id, {
          targetCampaignId: campClean.id,
          targetName: 'Còpia Bloquejat',
          sections: FULL_SECTIONS,
        })
      ).rejects.toMatchObject({ status: 403, code: 'OWNER_ACCOUNT_INVALID' });
      expect(
        await db.select().from(campaignMembers).where(eq(campaignMembers.campaignId, campClean.id))
      ).toHaveLength(0);
    } finally {
      await close();
    }
  });
});
