'use client';

import { useState } from 'react';
import Link from 'next/link';
import { CheckCircle2, Copy } from 'lucide-react';
import {
  SELECTIVE_COPY_SECTION_LABELS_CA,
  type SelectiveCharacterCopySections,
} from '@/domain/systems/dnd5e-2014';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import type { CharacterSheetRecord, CopyTargetCampaignOption } from './types';

interface CopyCharacterModalProps {
  open: boolean;
  sourceCampaignId: string;
  character: CharacterSheetRecord;
  targetCampaigns: ReadonlyArray<CopyTargetCampaignOption>;
  onClose: () => void;
}

const SECTION_KEYS: Array<keyof SelectiveCharacterCopySections> = [
  'identity',
  'raceAndSubrace',
  'initialClass',
  'background',
  'abilities',
  'storyAndAppearance',
];

interface OwnerAssignmentSummary {
  status: string;
  userId: string | null;
  memberId: string | null;
  displayName: string | null;
}

function formatOwnerAssignmentMessage(assignment?: OwnerAssignmentSummary): string | null {
  if (!assignment) return null;
  const ownerName = assignment.displayName?.trim() || 'el jugador propietari';
  switch (assignment.status) {
    case 'assigned_new_member':
      return `S’ha incorporat automàticament ${ownerName} com a jugador de la campanya de destinació i se li ha assignat la còpia.`;
    case 'assigned_reactivated_member':
      return `S’ha reactivat l’accés de ${ownerName} a la campanya de destinació i se li ha assignat la còpia.`;
    case 'assigned_existing_member':
      return `La còpia s’ha assignat a ${ownerName}, que ja era jugador de la campanya de destinació.`;
    case 'owner_is_target_gm':
      return 'Ets el GM d’aquesta campanya; la còpia queda com a personatge del GM.';
    case 'unassigned_no_owner':
      return 'El personatge original no tenia jugador assignat; la còpia queda com a personatge del GM.';
    default:
      return null;
  }
}

export function CopyCharacterModal({
  open,
  sourceCampaignId,
  character,
  targetCampaigns,
  onClose,
}: CopyCharacterModalProps) {
  const [targetCampaignId, setTargetCampaignId] = useState(targetCampaigns[0]?.id ?? '');
  const [targetName, setTargetName] = useState(character.name);
  const [sections, setSections] = useState<SelectiveCharacterCopySections>({
    identity: true,
    raceAndSubrace: true,
    initialClass: true,
    background: true,
    abilities: true,
    storyAndAppearance: false,
  });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedResult, setCopiedResult] = useState<{
    id: string;
    name: string;
    campaignId: string;
    ownerAssignment?: OwnerAssignmentSummary;
  } | null>(null);

  const selectedTarget = targetCampaigns.find((c) => c.id === targetCampaignId);

  async function handleCopy() {
    if (!targetCampaignId) {
      setError('Selecciona una campanya de destinació.');
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const response = await fetch(
        `/api/campaigns/${sourceCampaignId}/characters/${character.id}/copy`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            targetCampaignId,
            targetName: targetName.trim() || undefined,
            sections,
          }),
        }
      );
      const data = await response.json();
      if (!response.ok) {
        setError(data?.error?.message ?? 'No s’ha pogut copiar el personatge a la campanya destí.');
        return;
      }
      setCopiedResult({
        id: data.character.id,
        name: data.character.name,
        campaignId: data.targetCampaignId,
        ownerAssignment: data.ownerAssignment,
      });
    } catch {
      setError('Error de connexió en copiar el personatge.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Copiar configuració a una altra campanya"
      description="Reutilitza la base d’aquest personatge passant totes les regles de creació de la campanya de destinació."
    >
      {copiedResult ? (
        <div className="space-y-4">
          <div className="flex items-start gap-2 rounded-[var(--rol-radius-md)] border border-[var(--rol-status-success-border)] bg-[var(--rol-status-success-bg)] p-3 text-sm text-[var(--rol-status-success-ink)]">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="space-y-1">
              <p>
                S’ha creat la còpia <strong>{copiedResult.name}</strong> a la campanya seleccionada.
              </p>
              {formatOwnerAssignmentMessage(copiedResult.ownerAssignment) && (
                <p className="text-xs">
                  {formatOwnerAssignmentMessage(copiedResult.ownerAssignment)}
                </p>
              )}
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>
              Tancar
            </Button>
            <Link
              href={`/campaigns/${copiedResult.campaignId}/characters/${copiedResult.id}`}
              className="inline-flex items-center gap-1.5 rounded-[var(--rol-radius-md)] bg-[var(--rol-accent-primary)] px-3.5 py-2 text-sm font-medium text-[var(--rol-accent-primary-ink)] hover:opacity-90"
            >
              Obrir nova fitxa
            </Link>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {targetCampaigns.length === 0 ? (
            <p className="text-xs text-[var(--rol-ink-muted)]">
              No participes en cap altra campanya activa del mateix sistema de rol.
            </p>
          ) : (
            <>
              <div className="space-y-1">
                <label htmlFor="copy-target-campaign" className="block text-xs font-medium">
                  Campanya de destinació
                </label>
                <select
                  id="copy-target-campaign"
                  value={targetCampaignId}
                  onChange={(e) => setTargetCampaignId(e.target.value)}
                  className="w-full rounded-[var(--rol-radius-md)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-2 text-sm"
                >
                  {targetCampaigns.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.roleInCampaign === 'gm' ? 'GM' : 'Jugador'})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1">
                <label htmlFor="copy-target-name" className="block text-xs font-medium">
                  Nom del nou personatge
                </label>
                <input
                  id="copy-target-name"
                  type="text"
                  maxLength={100}
                  value={targetName}
                  onChange={(e) => setTargetName(e.target.value)}
                  className="w-full rounded-[var(--rol-radius-md)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-2 text-sm"
                />
              </div>

              <div className="space-y-1.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--rol-ink-primary)]">
                  Seccions a copiar
                </p>
                <div className="grid grid-cols-1 gap-1.5 rounded-[var(--rol-radius-md)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/30 p-3 text-xs sm:grid-cols-2">
                  {SECTION_KEYS.map((key) => (
                    <label key={key} className="inline-flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={sections[key]}
                        onChange={(e) =>
                          setSections((prev) => ({ ...prev, [key]: e.target.checked }))
                        }
                      />
                      <span>{SELECTIVE_COPY_SECTION_LABELS_CA[key]}</span>
                    </label>
                  ))}
                </div>
              </div>

              {selectedTarget?.roleInCampaign === 'gm' && character.memberId !== null && (
                <p className="rounded-[var(--rol-radius-md)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/30 p-2.5 text-[11px] text-[var(--rol-ink-secondary)]">
                  Com a GM, si el propietari original té un compte registrat actiu i encara no
                  forma part de la campanya de destinació, s’incorporarà automàticament com a
                  jugador i se li assignarà aquesta còpia.
                </p>
              )}

              <p className="rounded-[var(--rol-radius-md)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/40 p-2.5 text-[11px] text-[var(--rol-ink-muted)]">
                <strong>No es copien automàticament:</strong> punts d’experiència, nivell actual,
                inventari, monedes, recursos consumits, conjurs gastats, historial de sessions,
                camps personalitzats ni notes privades del GM.
              </p>
            </>
          )}

          {error && (
            <div
              role="alert"
              className="rounded-[var(--rol-radius-md)] border border-[var(--rol-status-danger-border)] bg-[var(--rol-status-danger-bg)] px-3 py-2 text-xs text-[var(--rol-status-danger-ink)]"
            >
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>
              Cancel·lar
            </Button>
            {targetCampaigns.length > 0 && (
              <Button
                type="button"
                onClick={handleCopy}
                disabled={submitting || !targetName.trim()}
              >
                <Copy className="h-3.5 w-3.5" />
                {submitting ? 'Copiant…' : 'Crear còpia'}
              </Button>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
