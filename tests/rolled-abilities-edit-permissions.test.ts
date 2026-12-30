import { NextRequest } from 'next/server';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppDatabase } from '@/db/types';
import type { AbilityScoreMethod } from '@/domain/campaigns/creation-config';
import type { AuthContext } from '@/server/auth/session';

const current = vi.hoisted(() => ({ db: null as unknown, ctx: null as unknown }));
vi.mock('@/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/db')>()),
  getDb: async () => current.db,
}));
vi.mock('@/server/auth/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/auth/session')>()),
  getServerAuthContext: async () => current.ctx,
}));

import { GET, PATCH } from '@/app/api/campaigns/[id]/characters/[characterId]/route';
import { CharacterGmManageModal } from '@/components/characters/CharacterGmManageModal';
import { buildSheetAccessContext, canEditSheetField } from '@/components/characters/sheet-permissions';
import type { CharacterSheetRecord } from '@/components/characters/types';
import { createTestDb, type TestDbHandle } from '@/db';
import { DEFAULT_PLAYER_EDITABLE_FIELDS } from '@/domain/systems/dnd5e-2014';
import { resolveSession } from '@/server/auth/session';
import { createCampaign, updateCampaignCharacterRules } from '@/server/services/campaign-service';
import { createCharacterBase } from '@/server/services/character-service';
import { acceptPlayerInvitation, createPlayerInvitation } from '@/server/services/player-invitation-service';
import { bootstrapAdmin, createInvitedGm } from './helpers';

const ROLLED: AbilityScoreMethod = 'rolled_4d6_drop_lowest';
const BASE = { str: 15, dex: 14, con: 13, int: 12, wis: 10, cha: 8 };

describe('Edició de característiques en campanyes 4d6', () => {
  let handle: TestDbHandle;
  let db: AppDatabase;
  let gmCtx: AuthContext;

  beforeAll(async () => {
    handle = await createTestDb();
    db = handle.db;
    current.db = db;
    const admin = await bootstrapAdmin(db);
    gmCtx = (await createInvitedGm(db, admin.ctx, 'gm.perm4d6@rol.test', 'GM Permisos')).ctx;
  });
  afterAll(() => handle.close());

  async function setup(method: AbilityScoreMethod) {
    const camp = await createCampaign(db, gmCtx, { name: 'Permisos', systemId: 'dnd5e-2014' });
    const setMethod = (abilityScoreMethod: AbilityScoreMethod) =>
      updateCampaignCharacterRules(db, gmCtx, camp.id, { creationConfig: { abilityScoreMethod } });
    await setMethod(method);
    const inv = await createPlayerInvitation(db, gmCtx, camp.id);
    const acc = await acceptPlayerInvitation(db, inv.rawToken, { mode: 'guest', displayName: 'Ona' });
    const player = (await resolveSession(db, acc.rawToken))!;
    const char = await createCharacterBase(db, gmCtx, camp.id, {
      name: 'Nura',
      memberId: player.kind === 'guest' ? player.member.id : null,
      sheetData: { abilities: BASE },
    });

    const params = { params: Promise.resolve({ id: camp.id, characterId: char.id }) };
    const url = `http://localhost/api/campaigns/${camp.id}/characters/${char.id}`;
    const patch = async (ctx: AuthContext, body: unknown) => {
      current.ctx = ctx;
      const res = await PATCH(
        new NextRequest(url, { method: 'PATCH', body: JSON.stringify(body) }),
        params
      );
      return { status: res.status, body: await res.json() };
    };
    const get = async (ctx: AuthContext) => {
      current.ctx = ctx;
      return (await (await GET(new NextRequest(url), params)).json()).character;
    };
    const authorize = (fieldPermissions: Record<string, string[]>) =>
      patch(gmCtx, { fieldPermissions });
    return { player, patch, get, authorize, setMethod };
  }

  const editDex = { sheetPatch: { abilities: { dex: 18 } } };

  it('rebutja el PATCH directe del jugador i no desa res, ni barrejat amb camps permesos', async () => {
    const { player, patch, get } = await setup(ROLLED);
    for (const body of [
      editDex,
      { sheetPatch: { abilities: { str: null } } },
      { name: 'Altre', sheetPatch: { abilities: { dex: 18 }, currency: { gp: 50 } } },
      { sheetPatch: { ...editDex.sheetPatch, progression: { abilityScoreImprovements: [{ level: 4, notes: '+2 DES' }] } } },
    ]) {
      expect(await patch(player, body)).toMatchObject({
        status: 403,
        body: { error: { code: 'FIELD_EDIT_NOT_AUTHORIZED' } },
      });
    }
    const after = await get(gmCtx);
    expect(after.sheetData.abilities).toEqual(BASE);
    expect(after.name).toBe('Nura');
  });

  it('el jugador no es pot autoritzar a si mateix', async () => {
    const { player, patch } = await setup(ROLLED);
    const res = await patch(player, {
      ...editDex,
      fieldPermissions: { authorizedOverrideFields: ['abilities'] },
    });
    expect(res).toMatchObject({ status: 403, body: { error: { code: 'GM_ONLY_FIELD_FORBIDDEN' } } });
  });

  it('manté editables la resta de camps i ho reflecteix a la resposta', async () => {
    const { player, patch, get } = await setup(ROLLED);
    const seen = await get(player);
    expect(seen.editableFields).toEqual(
      DEFAULT_PLAYER_EDITABLE_FIELDS.filter((f) => f !== 'abilities')
    );
    const access = buildSheetAccessContext(seen, false);
    expect(canEditSheetField('abilities.dex', access)).toBe(false);
    expect(canEditSheetField('currency.gp', access)).toBe(true);
    const ok = await patch(player, {
      sheetPatch: { currency: { gp: 50 }, hitPoints: { current: 3 }, skills: { proficient: ['arcana'] } },
    });
    expect(ok.status).toBe(200);
    // Una edició del jugador no altera els permisos desats
    expect((await get(gmCtx)).fieldPermissions.playerEditableFields).toEqual([
      ...DEFAULT_PLAYER_EDITABLE_FIELDS,
    ]);
  });

  it('el GM sempre pot modificar-les i pot autoritzar i retirar el permís', async () => {
    const { player, patch, authorize } = await setup(ROLLED);
    expect((await patch(gmCtx, { sheetPatch: { abilities: { str: 16 } } })).status).toBe(200);

    expect((await authorize({ authorizedOverrideFields: ['abilities'] })).status).toBe(200);
    const edited = await patch(player, editDex);
    expect(edited.status).toBe(200);
    expect(edited.body.character.sheetData.abilities).toEqual({ ...BASE, str: 16, dex: 18 });
    expect(edited.body.character.editableFields).toContain('abilities');

    await authorize({ authorizedOverrideFields: [] });
    expect((await patch(player, { sheetPatch: { abilities: { dex: 20 } } })).status).toBe(403);
  });

  it('desar la llista de camps habitual o "*" no compta com a autorització expressa', async () => {
    const { player, patch, authorize } = await setup(ROLLED);
    for (const list of [[...DEFAULT_PLAYER_EDITABLE_FIELDS], ['*']]) {
      await authorize({ playerEditableFields: list });
      expect((await patch(player, editDex)).status).toBe(403);
      expect((await patch(player, { sheetPatch: { currency: { gp: 7 } } })).status).toBe(200);
    }
  });

  it('gmOnlyFields preval sobre l’autorització', async () => {
    const { player, patch, authorize } = await setup(ROLLED);
    await authorize({ authorizedOverrideFields: ['abilities'], gmOnlyFields: ['abilities'] });
    expect((await patch(player, editDex)).status).toBe(403);
  });

  it.each(['free', 'point_buy', 'standard_array', 'manual_gm'] as const)(
    'no canvia el comportament amb el mètode %s',
    async (method) => {
      const { player, patch, get } = await setup(method);
      expect((await get(player)).editableFields).toEqual([...DEFAULT_PLAYER_EDITABLE_FIELDS]);
      expect((await patch(player, editDex)).status).toBe(200);
    }
  );

  it('segueix el mètode vigent de la campanya, també en personatges ja existents', async () => {
    const { player, patch, setMethod } = await setup('point_buy');
    await setMethod(ROLLED);
    expect((await patch(player, editDex)).status).toBe(403);
    await setMethod('point_buy');
    expect((await patch(player, editDex)).status).toBe(200);
  });

  it('el modal del GM mostra el bloqueig i l’autorització', async () => {
    const { get, authorize } = await setup(ROLLED);
    const render = async (abilitiesNeedAuthorization: boolean) =>
      renderToStaticMarkup(
        React.createElement(CharacterGmManageModal, {
          open: true,
          onClose: () => {},
          campaignId: 'c',
          character: (await get(gmCtx)) as CharacterSheetRecord,
          abilitiesNeedAuthorization,
          onUpdated: () => {},
        })
      );
    const abilitiesChecked = (html: string) =>
      /<input type="checkbox"([^>]*)\/><span class="truncate">Característiques<\/span>/
        .exec(html)![1]
        .includes('checked');
    expect(abilitiesChecked(await render(false))).toBe(true);
    expect(abilitiesChecked(await render(true))).toBe(false);
    await authorize({ authorizedOverrideFields: ['abilities'] });
    expect(abilitiesChecked(await render(true))).toBe(true);
  });
});
