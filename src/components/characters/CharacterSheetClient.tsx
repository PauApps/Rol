'use client';

import { useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AlertTriangle, ArrowLeft, CheckCircle2, RotateCcw, Save } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { CharacterGmManageModal } from './CharacterGmManageModal';
import { CharacterHeader } from './CharacterHeader';
import { CharacterHistorySection } from './CharacterHistorySection';
import { CharacterIdentityConfigModal } from './CharacterIdentityConfigModal';
import { CharacterTabNav } from './CharacterTabNav';
import { CopyCharacterModal } from './CopyCharacterModal';
import { DeleteCharacterModal } from './DeleteCharacterModal';
import { RestModal } from './RestModal';
import { VirtualDiceModal, type VirtualDiceHistoryItem } from './VirtualDiceModal';
import { CombatStatsTab } from './combat/CombatStatsTab';
import { InventoryTab } from './inventory/InventoryTab';
import { MagicAndAbilitiesTab } from './magic/MagicAndAbilitiesTab';
import { ProgressionAndEvolutionTab } from './progression/ProgressionAndEvolutionTab';
import { StoryAndJournalTab } from './story/StoryAndJournalTab';
import { buildCharacterSheetPatch, createDraftFromCharacter } from './sheet-patch';
import { buildSheetAccessContext } from './sheet-permissions';
import type {
  CharacterCampaignContext,
  CharacterSheetDraft,
  CharacterSheetRecord,
  CharacterTabId,
} from './types';

interface CharacterSheetClientProps {
  campaign: CharacterCampaignContext;
  initialCharacter: CharacterSheetRecord;
  initialOpenEditModal?: boolean;
}

export function CharacterSheetClient({
  campaign,
  initialCharacter,
  initialOpenEditModal = false,
}: CharacterSheetClientProps) {
  const router = useRouter();
  const [character, setCharacter] = useState<CharacterSheetRecord>(initialCharacter);
  const [draft, setDraft] = useState<CharacterSheetDraft>(() =>
    createDraftFromCharacter(initialCharacter)
  );
  const [activeTab, setActiveTab] = useState<CharacterTabId>('combat');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [gmModalOpen, setGmModalOpen] = useState(false);
  const [identityModalOpen, setIdentityModalOpen] = useState(
    Boolean(initialOpenEditModal && initialCharacter.canEdit)
  );
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [restModalType, setRestModalType] = useState<'short' | 'long' | null>(null);
  const [diceModalOpen, setDiceModalOpen] = useState(false);
  const [diceHistory, setDiceHistory] = useState<VirtualDiceHistoryItem[]>([]);
  const [copyModalOpen, setCopyModalOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const inFlightRef = useRef(false);

  const access = useMemo(
    () => buildSheetAccessContext(character, campaign.canManage),
    [character, campaign.canManage]
  );

  const builtPatch = useMemo(
    () => buildCharacterSheetPatch(character, draft, access),
    [character, draft, access]
  );

  function handleUpdateDraft(updater: (prev: CharacterSheetDraft) => CharacterSheetDraft) {
    setSaveError(null);
    setSaveSuccess(null);
    setDraft(updater);
  }

  function handleDiscard() {
    setDraft(createDraftFromCharacter(character));
    setSaveError(null);
    setSaveSuccess(null);
  }

  async function handleSave() {
    if (inFlightRef.current || !builtPatch.hasChanges || !access.canEdit) {
      return;
    }

    inFlightRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSaveSuccess(null);

    try {
      const response = await fetch(
        `/api/campaigns/${campaign.id}/characters/${character.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(builtPatch.payload),
        }
      );
      const data = await response.json();
      if (!response.ok) {
        setSaveError(data?.error?.message ?? 'No s’han pogut desar els canvis de la fitxa.');
        return;
      }

      const updated = data.character as CharacterSheetRecord & { warnings?: string[] };
      setCharacter(updated);
      setDraft(createDraftFromCharacter(updated));
      setWarnings(Array.isArray(updated.warnings) ? updated.warnings : []);
      setSaveSuccess(`Canvis desats (${builtPatch.changedLabels.join(', ')}).`);
      router.refresh();
    } catch {
      setSaveError('Error de connexió en desar els canvis de la fitxa.');
    } finally {
      inFlightRef.current = false;
      setSaving(false);
    }
  }

  function handleGmModalUpdated(nextCharacter: CharacterSheetRecord) {
    setCharacter(nextCharacter);
    if (!builtPatch.hasChanges) {
      setDraft(createDraftFromCharacter(nextCharacter));
    }
    setSaveSuccess('Permisos o notes del GM actualitzats.');
    router.refresh();
  }

  async function handleSyncFromServer() {
    try {
      const response = await fetch(`/api/campaigns/${campaign.id}/characters/${character.id}`, {
        cache: 'no-store',
      });
      if (!response.ok) return;
      const data = await response.json();
      if (data?.character) {
        const synced = data.character as CharacterSheetRecord;
        setCharacter(synced);
        setDraft(createDraftFromCharacter(synced));
        router.refresh();
      }
    } catch {
      // Mantenim l'estat actual si falla la refresca de xarxa
    }
  }

  return (
    <div className="space-y-5 pb-10">
      {/* Navegació de retorn a la campanya */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Link
          href={`/campaigns/${campaign.id}`}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-[var(--rol-ink-secondary)] hover:text-[var(--rol-accent-primary)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--rol-accent-gold)]"
        >
          <ArrowLeft className="h-4 w-4" />
          Tornar a {campaign.name}
        </Link>
        <span className="text-xs text-[var(--rol-ink-muted)]">
          Darrera actualització: {new Date(character.updatedAt).toLocaleString('ca-ES')}
        </span>
      </div>

      {/* Capçalera persistent */}
      <CharacterHeader
        character={character}
        campaign={campaign}
        access={access}
        draftName={draft.name}
        hasUnsavedChanges={builtPatch.hasChanges}
        onChangeName={(nextName) =>
          handleUpdateDraft((prev) => ({
            ...prev,
            name: nextName,
          }))
        }
        onOpenShortRest={access.canEdit ? () => setRestModalType('short') : undefined}
        onOpenLongRest={access.canEdit ? () => setRestModalType('long') : undefined}
        onOpenVirtualDice={campaign.virtualDiceEnabled ? () => setDiceModalOpen(true) : undefined}
        onOpenCopy={
          access.canEdit && (campaign.copyTargetCampaigns?.length ?? 0) > 0
            ? () => setCopyModalOpen(true)
            : undefined
        }
        onOpenHistory={
          campaign.canManage
            ? () => {
                setHistoryOpen(true);
                requestAnimationFrame(() => {
                  document
                    .getElementById('character-history-section')
                    ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                });
              }
            : undefined
        }
        onOpenGmManage={campaign.canManage ? () => setGmModalOpen(true) : undefined}
        onOpenIdentityConfig={access.canEdit ? () => setIdentityModalOpen(true) : undefined}
        onOpenDelete={access.canEdit ? () => setDeleteModalOpen(true) : undefined}
      />

      {/* Barra d'estat i desament explícit */}
      {(access.canEdit || saveError || saveSuccess || warnings.length > 0) && (
        <div className="rol-card-surface flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 flex-1 space-y-1">
            {saveError && (
              <div
                role="alert"
                className="flex items-center gap-2 text-sm font-medium text-[var(--rol-status-danger-ink)]"
              >
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{saveError}</span>
              </div>
            )}

            {!saveError && saveSuccess && (
              <div
                role="status"
                className="flex items-center gap-2 text-sm font-medium text-[var(--rol-status-success-ink)]"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" />
                <span>{saveSuccess}</span>
              </div>
            )}

            {!saveError && !saveSuccess && builtPatch.hasChanges && (
              <p className="text-xs sm:text-sm text-[var(--rol-status-warning-ink)]">
                Canvis sense desar: <strong>{builtPatch.changedLabels.join(', ')}</strong>.
                Es conserven mentre canvies de pestanya.
              </p>
            )}

            {!saveError && !saveSuccess && !builtPatch.hasChanges && access.canEdit && (
              <p className="text-xs text-[var(--rol-ink-muted)]">
                Fitxa sincronitzada amb el servidor. Els modificadors i bonificacions es recalculen en desar.
              </p>
            )}

            {warnings.length > 0 && (
              <p className="text-xs text-[var(--rol-status-warning-ink)]">
                Avís de campanya: {warnings.join(' · ')}
              </p>
            )}
          </div>

          {access.canEdit && (
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={!builtPatch.hasChanges || saving}
                onClick={handleDiscard}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Descartar
              </Button>
              <Button
                size="sm"
                disabled={!builtPatch.hasChanges || saving}
                onClick={handleSave}
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? 'Desant…' : 'Desar canvis'}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Navegació per les 5 pestanyes */}
      <CharacterTabNav activeTab={activeTab} onSelectTab={setActiveTab} />

      {/* Contingut actiu */}
      {activeTab === 'combat' ? (
        <CombatStatsTab
          character={character}
          draft={draft}
          access={access}
          onUpdateDraft={handleUpdateDraft}
        />
      ) : activeTab === 'magic' ? (
        <MagicAndAbilitiesTab
          character={character}
          draft={draft}
          access={access}
          onUpdateDraft={handleUpdateDraft}
        />
      ) : activeTab === 'inventory' ? (
        <InventoryTab
          character={character}
          draft={draft}
          access={access}
          onUpdateDraft={handleUpdateDraft}
        />
      ) : activeTab === 'story' ? (
        <StoryAndJournalTab
          campaignId={campaign.id}
          character={character}
          draft={draft}
          access={access}
          onUpdateDraft={handleUpdateDraft}
          onCharacterUpdated={(nextCharacter) => {
            setCharacter(nextCharacter);
            if (!builtPatch.hasChanges) {
              setDraft(createDraftFromCharacter(nextCharacter));
            }
            setSaveSuccess('Camps personalitzats actualitzats.');
            router.refresh();
          }}
        />
      ) : (
        <ProgressionAndEvolutionTab
          campaignId={campaign.id}
          character={character}
          draft={draft}
          access={access}
          hasUnsavedChanges={builtPatch.hasChanges}
          onUpdateDraft={handleUpdateDraft}
          onLevelUpApplied={(nextCharacter, nextWarnings) => {
            setCharacter(nextCharacter);
            setDraft(createDraftFromCharacter(nextCharacter));
            setWarnings(nextWarnings);
            setSaveError(null);
            setSaveSuccess(
              `Pujada de nivell aplicada: nivell total ${nextCharacter.computed.totalLevel}.`
            );
            router.refresh();
          }}
          onSyncFromServer={handleSyncFromServer}
        />
      )}

      {/* Historial de revisions i restauració no destructiva (exclusiu del GM) */}
      {campaign.canManage && (
        <CharacterHistorySection
          campaignId={campaign.id}
          character={character}
          open={historyOpen}
          hasUnsavedChanges={builtPatch.hasChanges}
          onToggleOpen={() => setHistoryOpen((prev) => !prev)}
          onRestored={(nextCharacter, nextWarnings, restoredVersionNumber) => {
            setCharacter(nextCharacter);
            setDraft(createDraftFromCharacter(nextCharacter));
            setWarnings(nextWarnings);
            setSaveError(null);
            setSaveSuccess(
              `Versió #${restoredVersionNumber} restaurada correctament com a nova revisió.`
            );
            router.refresh();
          }}
          onSyncFromServer={handleSyncFromServer}
        />
      )}

      {/* Modal exclusiu de Director de Joc */}
      {campaign.canManage && gmModalOpen && (
        <CharacterGmManageModal
          key={`${character.id}-${character.updatedAt}`}
          open={gmModalOpen}
          onClose={() => setGmModalOpen(false)}
          campaignId={campaign.id}
          character={character}
          abilitiesNeedAuthorization={campaign.abilitiesNeedAuthorization}
          onUpdated={handleGmModalUpdated}
        />
      )}

      {/* Modal editable d'identitat, raça, classes i competències */}
      {access.canEdit && identityModalOpen && (
        <CharacterIdentityConfigModal
          key={`cfg-${character.id}-${character.updatedAt}`}
          open={identityModalOpen}
          onClose={() => setIdentityModalOpen(false)}
          campaignId={campaign.id}
          character={character}
          access={access}
          members={campaign.members}
          onUpdated={(nextCharacter) => {
            setCharacter(nextCharacter);
            if (!builtPatch.hasChanges) {
              setDraft(createDraftFromCharacter(nextCharacter));
            }
            setSaveSuccess('Configuració de personatge actualitzada.');
            router.refresh();
          }}
        />
      )}

      {/* Modal d'eliminació definitiva amb doble confirmació */}
      {access.canEdit && (
        <DeleteCharacterModal
          key={`del-${character.id}-${deleteModalOpen}`}
          open={deleteModalOpen}
          onClose={() => setDeleteModalOpen(false)}
          campaignId={campaign.id}
          characterId={character.id}
          characterName={character.name}
          onDeleted={() => {
            router.push(`/campaigns/${campaign.id}`);
            router.refresh();
          }}
        />
      )}

      {/* Modal de descans curt / llarg */}
      {access.canEdit && restModalType && (
        <RestModal
          key={`rest-${restModalType}-${character.id}`}
          open={Boolean(restModalType)}
          restType={restModalType}
          campaignId={campaign.id}
          character={character}
          onClose={() => setRestModalType(null)}
          onApplied={(nextCharacter, appliedType) => {
            setCharacter(nextCharacter);
            setDraft(createDraftFromCharacter(nextCharacter));
            setSaveError(null);
            setSaveSuccess(
              appliedType === 'short'
                ? 'Descans curt aplicat i fitxa sincronitzada.'
                : 'Descans llarg aplicat i fitxa sincronitzada.'
            );
            router.refresh();
          }}
          onSyncFromServer={handleSyncFromServer}
        />
      )}

      {/* Modal de dau virtual (només si el GM l'ha activat) */}
      {campaign.virtualDiceEnabled && diceModalOpen && (
        <VirtualDiceModal
          open={diceModalOpen}
          campaignId={campaign.id}
          character={character}
          history={diceHistory}
          onAddHistory={(item) => setDiceHistory((prev) => [item, ...prev].slice(0, 50))}
          onClearHistory={() => setDiceHistory([])}
          onClose={() => setDiceModalOpen(false)}
        />
      )}

      {/* Modal de còpia selectiva entre campanyes */}
      {access.canEdit && copyModalOpen && (
        <CopyCharacterModal
          key={`copy-${character.id}`}
          open={copyModalOpen}
          sourceCampaignId={campaign.id}
          character={character}
          targetCampaigns={campaign.copyTargetCampaigns ?? []}
          onClose={() => setCopyModalOpen(false)}
        />
      )}
    </div>
  );
}
