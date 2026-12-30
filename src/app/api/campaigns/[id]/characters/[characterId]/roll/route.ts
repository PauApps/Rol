import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/db';
import { virtualDiceRollRequestSchema } from '@/domain/systems/dnd5e-2014';
import { getServerAuthContext } from '@/server/auth/session';
import { assertUuid, handleApiError, parseJsonBody } from '@/server/http';
import { rollCharacterVirtualDice } from '@/server/services/character-service';

export const dynamic = 'force-dynamic';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string; characterId: string }> }
) {
  try {
    const { id, characterId } = await context.params;
    assertUuid(id, 'campanya');
    assertUuid(characterId, 'personatge');
    const body = await parseJsonBody(request, virtualDiceRollRequestSchema);
    const ctx = await getServerAuthContext();
    const db = await getDb();
    const result = await rollCharacterVirtualDice(db, ctx, id, characterId, body);
    return NextResponse.json(result);
  } catch (error) {
    return handleApiError(error);
  }
}
