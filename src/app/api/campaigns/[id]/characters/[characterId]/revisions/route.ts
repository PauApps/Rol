import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/db';
import { getServerAuthContext } from '@/server/auth/session';
import { assertUuid, handleApiError } from '@/server/http';
import { listCharacterRevisionHistory } from '@/server/services/character-service';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string; characterId: string }> }
) {
  try {
    const { id, characterId } = await context.params;
    assertUuid(id, 'campanya');
    assertUuid(characterId, 'personatge');
    const ctx = await getServerAuthContext();
    const db = await getDb();
    const history = await listCharacterRevisionHistory(db, ctx, id, characterId);
    return NextResponse.json(history);
  } catch (error) {
    return handleApiError(error);
  }
}
