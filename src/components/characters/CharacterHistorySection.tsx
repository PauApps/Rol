'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  History,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { TextareaField } from '@/components/ui/Field';
import { Modal } from '@/components/ui/Modal';
import type { CharacterSheetRecord } from './types';

interface RevisionHistoryAuthor {
  userId: string | null;
  memberId: string | null;
  displayName: string;
  isGm: boolean;
}

interface RevisionHistoryDiffItem {
  fieldPath: string;
  fieldLabelCa: string;
  previousValue: unknown;
  newValue: unknown;
}

interface RevisionHistoryBatchItem {
  batchId: string;
  versionNumber: number;
  isLatest: boolean;
  operation: string;
  operationLabelCa: string;
  createdAt: string;
  author: RevisionHistoryAuthor;
  reason: string | null;
  sessionRef: string | null;
  changedFields: string[];
  changedFieldLabelsCa: string[];
  metadata: Record<string, unknown>;
  canRestoreBefore: boolean;
  diffs: RevisionHistoryDiffItem[];
}

interface CharacterHistorySectionProps {
  campaignId: string;
  character: CharacterSheetRecord;
  open: boolean;
  hasUnsavedChanges: boolean;
  onToggleOpen: () => void;
  onRestored: (
    nextCharacter: CharacterSheetRecord,
    warnings: string[],
    restoredVersionNumber: number
  ) => void;
  onSyncFromServer: () => Promise<void>;
}

function formatDiffValue(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? 'Sí' : 'No';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return '(buit)';
    return trimmed.length > 180 ? `${trimmed.slice(0, 180)}…` : trimmed;
  }
  try {
    const json = JSON.stringify(value, null, 2);
    return json.length > 320 ? `${json.slice(0, 320)}…` : json;
  } catch {
    return String(value);
  }
}

export function CharacterHistorySection({
  campaignId,
  character,
  open,
  hasUnsavedChanges,
  onToggleOpen,
  onRestored,
  onSyncFromServer,
}: CharacterHistorySectionProps) {
  const [batches, setBatches] = useState<RevisionHistoryBatchItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandedBatchId, setExpandedBatchId] = useState<string | null>(null);

  const [restoreTarget, setRestoreTarget] = useState<RevisionHistoryBatchItem | null>(null);
  const [restorePosition, setRestorePosition] = useState<'after' | 'before'>('after');
  const [restoreReason, setRestoreReason] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const fetchHistory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/campaigns/${campaignId}/characters/${character.id}/revisions`,
        { cache: 'no-store' }
      );
      const data = await response.json();
      if (!response.ok) {
        setError(data?.error?.message ?? 'No s’ha pogut carregar l’historial de revisions.');
        return;
      }
      setBatches(Array.isArray(data.batches) ? data.batches : []);
      setLoadedOnce(true);
    } catch {
      setError('Error de connexió en carregar l’historial.');
    } finally {
      setLoading(false);
    }
  }, [campaignId, character.id]);

  useEffect(() => {
    if (open && !loadedOnce && !loading) {
      void fetchHistory();
    }
  }, [open, loadedOnce, loading, fetchHistory]);

  // Refresca la llista automàticament quan canvia updatedAt mentre la secció està oberta
  useEffect(() => {
    if (open && loadedOnce) {
      void fetchHistory();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [character.updatedAt]);

  async function handleConfirmRestore() {
    if (!restoreTarget) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      const response = await fetch(
        `/api/campaigns/${campaignId}/characters/${character.id}/revisions/restore`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            targetBatchId: restoreTarget.batchId,
            position: restorePosition,
            expectedUpdatedAt: character.updatedAt,
            reason: restoreReason.trim() || undefined,
          }),
        }
      );
      const data = await response.json();
      if (!response.ok) {
        if (response.status === 409) {
          await onSyncFromServer();
          await fetchHistory();
        }
        setRestoreError(
          data?.error?.message ?? 'No s’ha pogut restaurar la versió seleccionada.'
        );
        return;
      }

      const targetVersion = data.restoredVersionNumber ?? restoreTarget.versionNumber;
      const warnings = Array.isArray(data.character?.warnings) ? data.character.warnings : [];
      setRestoreTarget(null);
      setRestoreReason('');
      setRestorePosition('after');
      onRestored(data.character as CharacterSheetRecord, warnings, targetVersion);
      await fetchHistory();
    } catch {
      setRestoreError('Error de connexió en restaurar la versió.');
    } finally {
      setRestoring(false);
    }
  }

  return (
    <section id="character-history-section" aria-label="Historial de revisions del personatge">
      <Card
        title="Historial de revisions (GM)"
        subtitle="Consulta exclusiva per al Director de Joc. Restaurar una versió crea una nova revisió sense eliminar canvis anteriors."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {open && (
              <Button
                size="sm"
                variant="ghost"
                disabled={loading}
                onClick={() => void fetchHistory()}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
                Actualitzar
              </Button>
            )}
            <Button size="sm" variant="secondary" onClick={onToggleOpen}>
              <History className="h-3.5 w-3.5" />
              {open ? 'Amagar historial' : 'Mostrar historial'}
              {open ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </Button>
          </div>
        }
      >
        {!open ? (
          <p className="text-xs text-[var(--rol-ink-muted)]">
            Prem «Mostrar historial» o el botó «Historial» de la capçalera per consultar les
            modificacions registrades i restaurar versions anteriors.
          </p>
        ) : (
          <div className="space-y-3">
            {hasUnsavedChanges && (
              <div className="flex items-center gap-2 rounded-[var(--rol-radius-md)] border border-[var(--rol-status-warning-border)] bg-[var(--rol-status-warning-bg)] px-3 py-2 text-xs text-[var(--rol-status-warning-ink)]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  Tens canvis sense desar a la fitxa. Desa’ls o descarta’ls abans de restaurar una
                  versió anterior.
                </span>
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="rounded-[var(--rol-radius-md)] border border-[var(--rol-status-danger-border)] bg-[var(--rol-status-danger-bg)] px-3 py-2 text-xs text-[var(--rol-status-danger-ink)]"
              >
                {error}
              </div>
            )}

            {loading && batches.length === 0 ? (
              <p className="text-xs text-[var(--rol-ink-muted)]">Carregant historial…</p>
            ) : batches.length === 0 ? (
              <p className="text-xs text-[var(--rol-ink-muted)]">
                Encara no hi ha revisions registrades per a aquest personatge.
              </p>
            ) : (
              <ul className="space-y-2.5">
                {batches.map((batch) => {
                  const isExpanded = expandedBatchId === batch.batchId;
                  return (
                    <li
                      key={batch.batchId}
                      className="rounded-[var(--rol-radius-md)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/35 p-3"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone={batch.isLatest ? 'success' : 'neutral'}>
                              #{batch.versionNumber}
                            </Badge>
                            <span className="text-sm font-semibold text-[var(--rol-ink-primary)]">
                              {batch.operationLabelCa}
                            </span>
                            {batch.isLatest && <Badge tone="gold">Versió actual</Badge>}
                            {typeof batch.metadata.restoredVersionNumber === 'number' && (
                              <Badge tone="neutral">
                                Des de #{batch.metadata.restoredVersionNumber}
                              </Badge>
                            )}
                          </div>

                          <p className="text-xs text-[var(--rol-ink-secondary)]">
                            {new Date(batch.createdAt).toLocaleString('ca-ES')} · Autor:{' '}
                            <strong>{batch.author.displayName}</strong>{' '}
                            <span className="text-[var(--rol-ink-muted)]">
                              ({batch.author.isGm ? 'GM' : 'Jugador'})
                            </span>
                            {batch.sessionRef ? ` · Sessió: ${batch.sessionRef}` : ''}
                          </p>

                          {batch.reason && (
                            <p className="text-xs text-[var(--rol-ink-primary)]">
                              Motiu: <span className="italic">{batch.reason}</span>
                            </p>
                          )}

                          {batch.changedFieldLabelsCa.length > 0 && (
                            <p className="text-[11px] text-[var(--rol-ink-muted)]">
                              Camps modificats: {batch.changedFieldLabelsCa.join(', ')}
                            </p>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              setExpandedBatchId(isExpanded ? null : batch.batchId)
                            }
                          >
                            {isExpanded ? 'Amagar detall' : 'Veure detall'}
                          </Button>
                          {!batch.isLatest && (
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={hasUnsavedChanges}
                              onClick={() => {
                                setRestoreError(null);
                                setRestoreReason('');
                                setRestorePosition('after');
                                setRestoreTarget(batch);
                              }}
                            >
                              <RotateCcw className="h-3.5 w-3.5" />
                              Restaurar versió
                            </Button>
                          )}
                        </div>
                      </div>

                      {isExpanded && (
                        <div className="mt-3 space-y-2 border-t border-[var(--rol-border-subtle)] pt-3">
                          {batch.diffs.length === 0 ? (
                            <p className="text-xs text-[var(--rol-ink-muted)]">
                              Sense diferències detallades.
                            </p>
                          ) : (
                            <div className="space-y-2">
                              {batch.diffs.map((diff) => (
                                <div
                                  key={diff.fieldPath}
                                  className="rounded border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface)] p-2 text-xs"
                                >
                                  <p className="font-semibold text-[var(--rol-ink-primary)]">
                                    {diff.fieldLabelCa}
                                  </p>
                                  <div className="mt-1 grid gap-2 sm:grid-cols-2">
                                    <div>
                                      <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--rol-ink-muted)]">
                                        Valor anterior
                                      </span>
                                      <pre className="mt-0.5 whitespace-pre-wrap break-words font-mono text-[11px] text-[var(--rol-ink-secondary)]">
                                        {formatDiffValue(diff.previousValue)}
                                      </pre>
                                    </div>
                                    <div>
                                      <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--rol-ink-muted)]">
                                        Valor nou
                                      </span>
                                      <pre className="mt-0.5 whitespace-pre-wrap break-words font-mono text-[11px] text-[var(--rol-ink-primary)]">
                                        {formatDiffValue(diff.newValue)}
                                      </pre>
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </Card>

      <Modal
        open={Boolean(restoreTarget)}
        onClose={() => {
          if (!restoring) setRestoreTarget(null);
        }}
        title={
          restoreTarget
            ? `Confirmar restauració de la versió #${restoreTarget.versionNumber}`
            : 'Confirmar restauració'
        }
        description="L’historial actual es conservarà íntegre: aquesta restauració es desarà com una nova operació registrada."
      >
        {restoreTarget && (
          <div className="space-y-4">
            <div className="rounded-[var(--rol-radius-md)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/40 p-3 text-xs space-y-1">
              <p>
                <strong>Operació:</strong> {restoreTarget.operationLabelCa}
              </p>
              <p>
                <strong>Data:</strong>{' '}
                {new Date(restoreTarget.createdAt).toLocaleString('ca-ES')}
              </p>
              <p>
                <strong>Autor:</strong> {restoreTarget.author.displayName}
              </p>
              {restoreTarget.reason && (
                <p>
                  <strong>Motiu original:</strong> {restoreTarget.reason}
                </p>
              )}
              <p>
                <strong>Camps implicats:</strong>{' '}
                {restoreTarget.changedFieldLabelsCa.join(', ') || 'Fitxa completa'}
              </p>
            </div>

            {restoreTarget.canRestoreBefore && (
              <div className="space-y-1 text-xs">
                <p className="font-semibold text-[var(--rol-ink-primary)]">Punt a restaurar</p>
                <div className="flex flex-wrap gap-3">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="restore-position"
                      checked={restorePosition === 'after'}
                      onChange={() => setRestorePosition('after')}
                    />
                    <span>Estat posterior a #{restoreTarget.versionNumber}</span>
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      name="restore-position"
                      checked={restorePosition === 'before'}
                      onChange={() => setRestorePosition('before')}
                    />
                    <span>Estat previ a #{restoreTarget.versionNumber}</span>
                  </label>
                </div>
              </div>
            )}

            <TextareaField
              label="Motiu de la restauració (opcional)"
              htmlFor="restore-revision-reason"
              rows={2}
              maxLength={500}
              value={restoreReason}
              onChange={(e) => setRestoreReason(e.target.value)}
              placeholder={`Ex. Revertir error detectat després de la versió #${restoreTarget.versionNumber}`}
            />

            {restoreError && (
              <div
                role="alert"
                className="rounded-[var(--rol-radius-md)] border border-[var(--rol-status-danger-border)] bg-[var(--rol-status-danger-bg)] px-3 py-2 text-xs text-[var(--rol-status-danger-ink)]"
              >
                {restoreError}
              </div>
            )}

            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                disabled={restoring}
                onClick={() => setRestoreTarget(null)}
              >
                Cancel·lar
              </Button>
              <Button
                disabled={restoring}
                onClick={() => void handleConfirmRestore()}
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {restoring ? 'Restaurant…' : 'Confirmar restauració'}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
