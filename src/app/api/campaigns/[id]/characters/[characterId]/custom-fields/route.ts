import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/db';
import {
  customFieldCreateSchema,
  customFieldDeleteSchema,
  customFieldUpdateSchema,
} from '@/domain/systems/dnd5e-2014';
import { getServerAuthContext } from '@/server/auth/session';
import { assertUuid, handleApiError, parseJsonBody } from '@/server/http';
import {
  deleteCharacterCustomField,
  upsertCharacterCustomField,
} from '@/server/services/character-service';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; characterId: string }> }
) {
  try {
    const { id, characterId } = await context.params;
    assertUuid(id, 'campanya');
    assertUuid(characterId, 'personatge');
    const body = await parseJsonBody(request, customFieldCreateSchema);
    const ctx = await getServerAuthContext();
    const db = await getDb();
    const character = await upsertCharacterCustomField(db, ctx, id, characterId, 'create', body);
    return NextResponse.json({ character }, { status: 201 });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string; characterId: string }> }
) {
  try {
    const { id, characterId } = await context.params;
    assertUuid(id, 'campanya');
    assertUuid(characterId, 'personatge');
    const body = await parseJsonBody(request, customFieldUpdateSchema);
    const ctx = await getServerAuthContext();
    const db = await getDb();
    const character = await upsertCharacterCustomField(db, ctx, id, characterId, 'update', body);
    return NextResponse.json({ character });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string; characterId: string }> }
) {
  try {
    const { id, characterId } = await context.params;
    assertUuid(id, 'campanya');
    assertUuid(characterId, 'personatge');
    const body = await parseJsonBody(request, customFieldDeleteSchema);
    const ctx = await getServerAuthContext();
    const db = await getDb();
    const character = await deleteCharacterCustomField(db, ctx, id, characterId, body.key);
    return NextResponse.json({ character });
  } catch (error) {
    return handleApiError(error);
  }
}
