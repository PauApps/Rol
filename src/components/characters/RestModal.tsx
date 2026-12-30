'use client';

import { useMemo, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Moon, Sun } from 'lucide-react';
import {
  hitDieSizeToKey,
  type HitDieKey,
  type HitDieSize,
  type LongRestSummary,
  type ShortRestSummary,
} from '@/domain/systems/dnd5e-2014';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { formatSigned, type CharacterSheetRecord } from './types';

interface RestModalProps {
  open: boolean;
  restType: 'short' | 'long';
  campaignId: string;
  character: CharacterSheetRecord;
  onClose: () => void;
  onApplied: (
    nextCharacter: CharacterSheetRecord,
    restType: 'short' | 'long',
    summary: ShortRestSummary | LongRestSummary
  ) => void;
  onSyncFromServer: () => Promise<void>;
}

export function RestModal({
  open,
  restType,
  campaignId,
  character,
  onClose,
  onApplied,
  onSyncFromServer,
}: RestModalProps) {
  const { sheetData, computed } = character;
  const hitDicePool = computed.combat.hitDicePool;
  const conMod = computed.abilities.con.modifier ?? 0;

  const [spendCounts, setSpendCounts] = useState<Partial<Record<HitDieSize, number>>>({});
  const [manualRollsText, setManualRollsText] = useState<Partial<Record<HitDieSize, string>>>({});
  const [confirmingSpend, setConfirmingSpend] = useState(false);

  const [includeDawnResources, setIncludeDawnResources] = useState(false);
  const [customRecoverByDie, setCustomRecoverByDie] = useState<Partial<Record<HitDieKey, number>>>({});
  const [useManualRecovery, setUseManualRecovery] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [appliedSummary, setAppliedSummary] = useState<ShortRestSummary | LongRestSummary | null>(
    null
  );
  const inFlightRef = useRef(false);

  const totalSpendSelected = useMemo(
    () => Object.values(spendCounts).reduce<number>((sum, n) => sum + (n ?? 0), 0),
    [spendCounts]
  );

  const longRestAllowance = useMemo(
    () => Math.max(1, Math.floor(computed.totalLevel / 2)),
    [computed.totalLevel]
  );

  const totalManualRecoverSelected = useMemo(
    () => Object.values(customRecoverByDie).reduce<number>((sum, n) => sum + (n ?? 0), 0),
    [customRecoverByDie]
  );

  const shortRestResources = useMemo(
    () =>
      computed.resources.filter(
        (r) => r.recovery === 'short_rest' && (sheetData.resourceUsage[r.usageKey] ?? 0) > 0
      ),
    [computed.resources, sheetData.resourceUsage]
  );

  const longRestResources = useMemo(
    () =>
      computed.resources.filter(
        (r) =>
          (r.recovery === 'short_rest' || r.recovery === 'long_rest') &&
          (sheetData.resourceUsage[r.usageKey] ?? 0) > 0
      ),
    [computed.resources, sheetData.resourceUsage]
  );

  const dawnResources = useMemo(
    () =>
      computed.resources.filter(
        (r) => r.recovery === 'dawn' && (sheetData.resourceUsage[r.usageKey] ?? 0) > 0
      ),
    [computed.resources, sheetData.resourceUsage]
  );

  const manualResources = useMemo(
    () =>
      computed.resources.filter(
        (r) => r.recovery === 'other' && r.isCustom && (sheetData.resourceUsage[r.usageKey] ?? 0) > 0
      ),
    [computed.resources, sheetData.resourceUsage]
  );

  const usedSpellSlotEntries = useMemo(
    () =>
      Object.entries(sheetData.spellSlotsUsed).filter(([, used]) => typeof used === 'number' && used > 0),
    [sheetData.spellSlotsUsed]
  );

  function parseManualRolls(dieSize: HitDieSize, expectedCount: number): number[] | undefined | string {
    const raw = (manualRollsText[dieSize] ?? '').trim();
    if (!raw) return undefined;
    const parts = raw
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length !== expectedCount) {
      return `Indica exactament ${expectedCount} tirada(es) per als daus d${dieSize}, o deixa el camp buit perquè el servidor tiri automàticament.`;
    }
    const nums: number[] = [];
    for (const part of parts) {
      const n = Number(part);
      if (!Number.isInteger(n) || n < 1 || n > dieSize) {
        return `Cada tirada de d${dieSize} ha de ser un enter entre 1 i ${dieSize}.`;
      }
      nums.push(n);
    }
    return nums;
  }

  async function executeRest() {
    if (inFlightRef.current) return;
    setError(null);

    let payload: Record<string, unknown>;

    if (restType === 'short') {
      const hitDiceToSpend: Array<{ dieSize: HitDieSize; count: number; rolls?: number[] }> = [];
      for (const entry of hitDicePool.byDie) {
        const count = spendCounts[entry.dieSize] ?? 0;
        if (count <= 0) continue;
        const parsed = parseManualRolls(entry.dieSize, count);
        if (typeof parsed === 'string') {
          setError(parsed);
          return;
        }
        hitDiceToSpend.push(
          parsed ? { dieSize: entry.dieSize, count, rolls: parsed } : { dieSize: entry.dieSize, count }
        );
      }

      if (hitDiceToSpend.length > 0 && !confirmingSpend) {
        setConfirmingSpend(true);
        return;
      }

      payload = {
        restType: 'short',
        ...(hitDiceToSpend.length > 0 ? { hitDiceToSpend } : {}),
        expectedUpdatedAt: character.updatedAt,
      };
    } else {
      const canCustomizeRecovery =
        sheetData.hitPoints.hitDiceUsedByDie !== null && hitDicePool.used > 0;
      const recoveryMap: Partial<Record<HitDieKey, number>> = {};
      if (useManualRecovery && canCustomizeRecovery) {
        for (const entry of hitDicePool.byDie) {
          const key = hitDieSizeToKey(entry.dieSize);
          const val = customRecoverByDie[key] ?? 0;
          if (val > 0) recoveryMap[key] = val;
        }
        if (totalManualRecoverSelected > Math.min(hitDicePool.used, longRestAllowance)) {
          setError(
            `Com a màxim pots recuperar ${Math.min(hitDicePool.used, longRestAllowance)} dau(s) de cop en aquest descans llarg.`
          );
          return;
        }
      }

      payload = {
        restType: 'long',
        includeDawnResources,
        ...(useManualRecovery && canCustomizeRecovery ? { hitDiceToRecover: recoveryMap } : {}),
        expectedUpdatedAt: character.updatedAt,
      };
    }

    inFlightRef.current = true;
    setSubmitting(true);
    try {
      const response = await fetch(
        `/api/campaigns/${campaignId}/characters/${character.id}/rest`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      const data = await response.json();
      if (!response.ok) {
        setError(data?.error?.message ?? 'No s’ha pogut aplicar el descans.');
        setConfirmingSpend(false);
        if (response.status === 409) {
          await onSyncFromServer();
        }
        return;
      }

      const nextCharacter = data.character as CharacterSheetRecord;
      const summary = data.summary as ShortRestSummary | LongRestSummary;
      setAppliedSummary(summary);
      setConfirmingSpend(false);
      onApplied(nextCharacter, restType, summary);
    } catch {
      setError('Error de connexió en aplicar el descans.');
    } finally {
      inFlightRef.current = false;
      setSubmitting(false);
    }
  }

  const title = restType === 'short' ? 'Descans curt' : 'Descans llarg';
  const description =
    restType === 'short'
      ? 'Recupera recursos de descans curt, espais de Màgia de Pacte i, opcionalment, gasta daus de cop per curar PV.'
      : 'Restaura PV fins al màxim, espais de conjur, recursos de descans curt/llarg i fins a la meitat dels daus de cop (mín. 1).';

  const shortSummary = restType === 'short' && appliedSummary ? (appliedSummary as ShortRestSummary) : null;
  const longSummary = restType === 'long' && appliedSummary ? (appliedSummary as LongRestSummary) : null;

  return (
    <Modal open={open} onClose={onClose} title={title} description={description}>
      <div className="space-y-4 max-h-[75vh] overflow-y-auto pr-1">
        {appliedSummary ? (
          <div className="space-y-3">
            <div className="flex items-start gap-2 rounded-[var(--rol-radius-md)] border border-[var(--rol-status-success-border)] bg-[var(--rol-status-success-bg)] p-3 text-sm text-[var(--rol-status-success-ink)]">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="space-y-1">
                <p className="font-semibold">
                  {restType === 'short'
                    ? 'Descans curt aplicat correctament.'
                    : 'Descans llarg aplicat correctament.'}
                </p>
                {shortSummary && (
                  <ul className="list-disc pl-4 text-xs space-y-0.5">
                    <li>Daus de cop gastats: {shortSummary.hitDiceSpent}</li>
                    {shortSummary.hitDieRolls.length > 0 && (
                      <li>
                        Tirades:{' '}
                        {shortSummary.hitDieRolls
                          .map(
                            (r) =>
                              `d${r.dieSize}(${r.roll}${formatSigned(r.conMod)} CON = +${r.healed} PV)`
                          )
                          .join(', ')}
                      </li>
                    )}
                    <li>
                      PV recuperats: +{shortSummary.hpRestored} (actual:{' '}
                      {shortSummary.newCurrentHp ?? '—'})
                    </li>
                    <li>
                      Màgia de Pacte restablerta: {shortSummary.pactSlotsReset ? 'Sí' : 'No aplicava'}
                    </li>
                    <li>
                      Recursos restablerts:{' '}
                      {shortSummary.resetResourceKeys.length > 0
                        ? shortSummary.resetResourceKeys.length
                        : '0'}
                    </li>
                  </ul>
                )}
                {longSummary && (
                  <ul className="list-disc pl-4 text-xs space-y-0.5">
                    <li>PV actuals: {longSummary.newCurrentHp ?? '—'}</li>
                    <li>PV temporals netejats: {longSummary.temporaryHpCleared}</li>
                    <li>Daus de cop recuperats: {longSummary.hitDiceRecovered}</li>
                    <li>
                      Espais de conjur recuperats: {longSummary.resetSpellSlotKeys.length > 0
                        ? longSummary.resetSpellSlotKeys.join(', ')
                        : '0'}
                    </li>
                    <li>
                      Recursos restablerts: {longSummary.resetResourceKeys.length}
                    </li>
                    {longSummary.skippedDawnResourceKeys.length > 0 && (
                      <li>
                        Recursos «A l’alba» mantinguts: {longSummary.skippedDawnResourceKeys.length}
                      </li>
                    )}
                    {longSummary.skippedManualCustomResourceKeys.length > 0 && (
                      <li>
                        Recursos manuals protegits (no restablerts):{' '}
                        {longSummary.skippedManualCustomResourceKeys.length}
                      </li>
                    )}
                  </ul>
                )}
                {appliedSummary.skippedByPermissions.length > 0 && (
                  <p className="text-xs text-[var(--rol-status-warning-ink)]">
                    Camps omesos per permisos del GM: {appliedSummary.skippedByPermissions.join(', ')}
                  </p>
                )}
              </div>
            </div>
            <div className="flex justify-end">
              <Button onClick={onClose}>Tancar</Button>
            </div>
          </div>
        ) : restType === 'short' ? (
          <>
            {/* Resum ràpid descans curt */}
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="rol-stat-plaque p-2.5">
                <span className="block text-[var(--rol-ink-muted)]">PV actuals / màxims</span>
                <span className="font-semibold text-[var(--rol-ink-primary)]">
                  {sheetData.hitPoints.current ?? '—'} / {sheetData.hitPoints.max ?? '—'}
                </span>
              </div>
              <div className="rol-stat-plaque p-2.5">
                <span className="block text-[var(--rol-ink-muted)]">Modificador CON</span>
                <span className="font-semibold text-[var(--rol-ink-primary)]">
                  {formatSigned(conMod)}
                </span>
              </div>
            </div>

            <div className="space-y-1 text-xs text-[var(--rol-ink-secondary)]">
              <p>
                <strong>Màgia de Pacte:</strong>{' '}
                {computed.spellcasting?.pactMagic && (sheetData.spellSlotsUsed.pact ?? 0) > 0
                  ? `Es restabliran ${sheetData.spellSlotsUsed.pact} espai(s) de Pacte.`
                  : 'Sense espais de Pacte gastats.'}
              </p>
              <p>
                <strong>Recursos de descans curt:</strong>{' '}
                {shortRestResources.length > 0
                  ? shortRestResources.map((r) => r.name).join(', ')
                  : 'Cap recurs gastat.'}
              </p>
            </div>

            {/* Selecció de daus de cop */}
            <div className="space-y-2 rounded-[var(--rol-radius-md)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/30 p-3">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold uppercase tracking-wide text-[var(--rol-ink-primary)]">
                  Daus de cop a gastar (opcional)
                </p>
                <Badge tone="neutral">Disponibles: {hitDicePool.available}</Badge>
              </div>

              {hitDicePool.hasUnallocatedLegacyUsage ? (
                <p className="text-xs text-[var(--rol-status-warning-ink)]">
                  Aquesta fitxa conserva daus gastats antics sense desglossament per mida. Completa un descans llarg per restablir-los abans de gastar daus de cop.
                </p>
              ) : hitDicePool.byDie.length === 0 ? (
                <p className="text-xs text-[var(--rol-ink-muted)]">
                  Aquest personatge no té classes assignades amb reserva de daus de cop.
                </p>
              ) : (
                <div className="space-y-2.5">
                  {hitDicePool.byDie.map((entry) => {
                    const maxAvail = entry.available ?? 0;
                    const selected = spendCounts[entry.dieSize] ?? 0;
                    return (
                      <div
                        key={entry.dieSize}
                        className="rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface)] p-2.5 space-y-2"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-semibold text-[var(--rol-ink-primary)]">
                            d{entry.dieSize} ({entry.available ?? '—'} / {entry.total} disponibles)
                          </span>
                          <div className="flex items-center gap-1.5">
                            <label htmlFor={`spend-d${entry.dieSize}`} className="text-[var(--rol-ink-muted)]">
                              Gastar:
                            </label>
                            <input
                              id={`spend-d${entry.dieSize}`}
                              type="number"
                              min={0}
                              max={maxAvail}
                              value={selected}
                              disabled={maxAvail === 0 || submitting}
                              onChange={(e) => {
                                const nextVal = Math.max(0, Math.min(maxAvail, Number(e.target.value) || 0));
                                setConfirmingSpend(false);
                                setSpendCounts((prev) => ({ ...prev, [entry.dieSize]: nextVal }));
                              }}
                              className="w-16 rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2 py-1 text-xs"
                            />
                          </div>
                        </div>

                        {selected > 0 && (
                          <div className="space-y-1">
                            <label
                              htmlFor={`rolls-d${entry.dieSize}`}
                              className="block text-[11px] text-[var(--rol-ink-muted)]"
                            >
                              Tirades físiques opcionals ({selected} valor(s) entre 1 i {entry.dieSize}, separats per comes; deixa buit per tirar al servidor)
                            </label>
                            <input
                              id={`rolls-d${entry.dieSize}`}
                              type="text"
                              value={manualRollsText[entry.dieSize] ?? ''}
                              onChange={(e) => {
                                setConfirmingSpend(false);
                                setManualRollsText((prev) => ({ ...prev, [entry.dieSize]: e.target.value }));
                              }}
                              placeholder={selected === 1 ? 'Ex.: 6' : `Ex.: ${Array(selected).fill('5').join(', ')}`}
                              className="w-full rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1 text-xs"
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {confirmingSpend && totalSpendSelected > 0 && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-[var(--rol-radius-md)] border border-[var(--rol-status-warning-border)] bg-[var(--rol-status-warning-bg)] p-3 text-xs text-[var(--rol-status-warning-ink)]"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                <p>
                  Confirmes gastar <strong>{totalSpendSelected}</strong> dau(s) de cop? Aquesta acció
                  descomptarà els daus i actualitzarà els PV directament al servidor.
                </p>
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

            <div className="flex justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => {
                  if (confirmingSpend) {
                    setConfirmingSpend(false);
                  } else {
                    onClose();
                  }
                }}
                disabled={submitting}
              >
                {confirmingSpend ? 'Enrere' : 'Cancel·lar'}
              </Button>
              <Button type="button" onClick={executeRest} disabled={submitting}>
                <Sun className="h-3.5 w-3.5" />
                {submitting
                  ? 'Aplicant…'
                  : confirmingSpend
                    ? 'Confirmar descans i gastar daus'
                    : totalSpendSelected > 0
                      ? 'Revisar descans curt'
                      : 'Aplicar descans curt'}
              </Button>
            </div>
          </>
        ) : (
          <>
            {/* Previsualització descans llarg */}
            <div className="space-y-1.5 text-xs text-[var(--rol-ink-secondary)]">
              <p>
                <strong>Punts de cop:</strong>{' '}
                {sheetData.hitPoints.max !== null
                  ? `Es restauraran a ${sheetData.hitPoints.max} PV (temporals a 0 i salvacions contra la mort a 0).`
                  : 'Defineix el màxim de PV perquè es restaurin automàticament.'}
              </p>
              <p>
                <strong>Espais de conjur:</strong>{' '}
                {usedSpellSlotEntries.length > 0
                  ? `Es restabliran els espais gastats (${usedSpellSlotEntries.map(([k, v]) => `${k}: ${v}`).join(', ')}).`
                  : 'Cap espai gastat.'}
              </p>
              <p>
                <strong>Recursos de descans curt/llarg:</strong>{' '}
                {longRestResources.length > 0
                  ? longRestResources.map((r) => r.name).join(', ')
                  : 'Cap recurs gastat.'}
              </p>
              <p>
                <strong>Daus de cop recuperables:</strong> fins a{' '}
                <strong>{Math.min(hitDicePool.used, longRestAllowance)}</strong> (de {hitDicePool.used} gastat(s); màxim oficial {longRestAllowance}).
              </p>
              <p className="text-[var(--rol-ink-muted)]">
                Nota: el model JSONB actual no emmagatzema nivell de cansament (*exhaustion*), per tant no s’altera cap comptador de cansament.
              </p>
            </div>

            {sheetData.hitPoints.hitDiceUsedByDie !== null && hitDicePool.used > 0 && (
              <div className="space-y-2 rounded-[var(--rol-radius-md)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/30 p-3 text-xs">
                <label className="inline-flex items-center gap-2 cursor-pointer font-medium text-[var(--rol-ink-primary)]">
                  <input
                    type="checkbox"
                    checked={useManualRecovery}
                    onChange={(e) => setUseManualRecovery(e.target.checked)}
                  />
                  Triar manualment quins daus de cop recuperar per mida
                </label>
                {useManualRecovery && (
                  <div className="space-y-1.5 pt-1">
                    {hitDicePool.byDie
                      .filter((d) => (d.used ?? 0) > 0)
                      .map((entry) => {
                        const key = hitDieSizeToKey(entry.dieSize);
                        const val = customRecoverByDie[key] ?? 0;
                        return (
                          <div key={entry.dieSize} className="flex items-center justify-between gap-2">
                            <span>
                              d{entry.dieSize} ({entry.used} gastat(s))
                            </span>
                            <input
                              type="number"
                              min={0}
                              max={entry.used ?? 0}
                              value={val}
                              onChange={(e) =>
                                setCustomRecoverByDie((prev) => ({
                                  ...prev,
                                  [key]: Math.max(0, Math.min(entry.used ?? 0, Number(e.target.value) || 0)),
                                }))
                              }
                              className="w-16 rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2 py-1 text-xs"
                            />
                          </div>
                        );
                      })}
                    <p className="text-[11px] text-[var(--rol-ink-muted)]">
                      Seleccionats: {totalManualRecoverSelected} / {Math.min(hitDicePool.used, longRestAllowance)}
                    </p>
                  </div>
                )}
              </div>
            )}

            {dawnResources.length > 0 && (
              <label className="flex items-start gap-2 rounded-[var(--rol-radius-md)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/30 p-3 text-xs cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeDawnResources}
                  onChange={(e) => setIncludeDawnResources(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  Incloure recursos que es recuperen <strong>«A l’alba»</strong> (
                  {dawnResources.map((r) => r.name).join(', ')}).
                </span>
              </label>
            )}

            {manualResources.length > 0 && (
              <p className="text-xs text-[var(--rol-ink-muted)]">
                Recursos manuals que NO es restabliran automàticament:{' '}
                {manualResources.map((r) => r.name).join(', ')}.
              </p>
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
              <Button type="button" onClick={executeRest} disabled={submitting}>
                <Moon className="h-3.5 w-3.5" />
                {submitting ? 'Aplicant…' : 'Confirmar descans llarg'}
              </Button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
