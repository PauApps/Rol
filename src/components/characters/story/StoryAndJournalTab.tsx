'use client';

import { CustomFieldsCard } from '../CustomFieldsCard';
import { type SheetAccessContext } from '../sheet-permissions';
import type { CharacterSheetDraft, CharacterSheetRecord } from '../types';
import { CharacterJournalCard } from './CharacterJournalCard';
import { CharacterStoryCard } from './CharacterStoryCard';

interface StoryAndJournalTabProps {
  campaignId?: string;
  character: CharacterSheetRecord;
  draft: CharacterSheetDraft;
  access: SheetAccessContext;
  onUpdateDraft: (updater: (prev: CharacterSheetDraft) => CharacterSheetDraft) => void;
  onCharacterUpdated?: (nextCharacter: CharacterSheetRecord) => void;
}

export function StoryAndJournalTab({
  campaignId,
  character,
  draft,
  access,
  onUpdateDraft,
  onCharacterUpdated,
}: StoryAndJournalTabProps) {
  return (
    <div
      role="tabpanel"
      id="panel-story"
      aria-labelledby="tab-story"
      className="space-y-5"
    >
      <CharacterStoryCard
        character={character}
        draft={draft}
        access={access}
        onUpdateDraft={onUpdateDraft}
      />
      <CharacterJournalCard
        character={character}
        draft={draft}
        access={access}
        onUpdateDraft={onUpdateDraft}
      />
      {campaignId && onCharacterUpdated && (
        <CustomFieldsCard
          campaignId={campaignId}
          character={character}
          access={access}
          onCharacterUpdated={onCharacterUpdated}
        />
      )}
    </div>
  );
}
