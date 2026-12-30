'use client';

import { useRef, useState } from 'react';
import { Dices, Trash2 } from 'lucide-react';
import {
  ABILITY_KEYS,
  ABILITY_LABELS_CA,
  SUPPORTED_VIRTUAL_DICE_SIDES,
  type D20RollCheckType,
  type RollMode,
  type VirtualDiceRollResult,
  type VirtualDieSides,
} from '@/domain/systems/dnd5e-2014';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import { formatSigned, type CharacterSheetRecord } from './types';

export interface VirtualDiceHistoryItem extends VirtualDiceRollResult {
  id: string;
  label: string | null;
  timestamp: string;
}

interface VirtualDiceModalProps {
  open: boolean;
  campaignId: string;
  character: CharacterSheetRecord;
  history: VirtualDiceHistoryItem[];
  onAddHistory: (item: VirtualDiceHistoryItem) => void;
  onClearHistory: () => void;
  onClose: () => void;
}

const CHECK_TYPE_LABELS_CA: Record<D20RollCheckType, string> = {
  ability: 'Característica',
  skill: 'Habilitat',
  saving_throw: 'Salvació',
  attack: 'Atac',
  initiative: 'Iniciativa',
};

export function VirtualDiceModal({
  open,
  campaignId,
  character,
  history,
  onAddHistory,
  onClearHistory,
  onClose,
}: VirtualDiceModalProps) {
  const [dieSides, setDieSides] = useState<VirtualDieSides>(20);
  const [count, setCount] = useState(1);
  const [modifier, setModifier] = useState(0);
  const [mode, setMode] = useState<RollMode>('normal');
  const [checkType, setCheckType] = useState<D20RollCheckType>('ability');
  const [label, setLabel] = useState('');
  const [rolling, setRolling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const isSingleD20 = dieSides === 20 && count === 1;
  const latest = history[0] ?? null;

  function applyShortcut(
    nextLabel: string,
    nextMod: number,
    nextCheckType: D20RollCheckType,
    nextMode: RollMode = 'normal'
  ) {
    setDieSides(20);
    setCount(1);
    setModifier(nextMod);
    setCheckType(nextCheckType);
    setMode(nextMode);
    setLabel(nextLabel);
    setError(null);
  }

  async function handleRoll() {
    if (inFlightRef.current) return;
    setError(null);
    inFlightRef.current = true;
    setRolling(true);

    try {
      const response = await fetch(
        `/api/campaigns/${campaignId}/characters/${character.id}/roll`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            dieSides,
            count,
            modifier,
            mode: isSingleD20 ? mode : 'normal',
            ...(isSingleD20 ? { checkType } : {}),
            ...(label.trim() ? { label: label.trim() } : {}),
          }),
        }
      );
      const data = await response.json();
      if (!response.ok) {
        setError(data?.error?.message ?? 'No s’ha pogut executar la tirada.');
        return;
      }
      onAddHistory(data.roll as VirtualDiceHistoryItem);
    } catch {
      setError('Error de connexió en executar la tirada.');
    } finally {
      inFlightRef.current = false;
      setRolling(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Dau virtual"
      description="Les tirades s’executen aleatòriament al servidor i no modifiquen mai la fitxa."
    >
      <div className="space-y-4 max-h-[75vh] overflow-y-auto pr-1">
        {/* Selecció de dau */}
        <div className="space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-[var(--rol-ink-primary)]">
            Tipus de dau
          </p>
          <div className="grid grid-cols-6 gap-1.5">
            {SUPPORTED_VIRTUAL_DICE_SIDES.map((sides) => {
              const active = dieSides === sides;
              return (
                <button
                  key={sides}
                  type="button"
                  onClick={() => {
                    setDieSides(sides);
                    if (sides !== 20) setMode('normal');
                  }}
                  className={`rounded-[var(--rol-radius-md)] border px-2 py-2 text-sm font-semibold cursor-pointer ${
                    active
                      ? 'border-[var(--rol-accent-gold)] bg-[var(--rol-accent-primary)] text-[var(--rol-accent-primary-ink)]'
                      : 'border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] text-[var(--rol-ink-primary)] hover:bg-[var(--rol-bg-surface-alt)]'
                  }`}
                >
                  d{sides}
                </button>
              );
            })}
          </div>
        </div>

        {/* Dreceres ràpides de la fitxa */}
        <div className="space-y-1.5">
          <p className="text-[11px] font-semibold uppercase tracking-wide text-[var(--rol-ink-muted)]">
            Dreceres de la fitxa (preomple modificador)
          </p>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() =>
                applyShortcut('Iniciativa', character.computed.combat.initiative, 'initiative')
              }
              className="rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/60 px-2 py-1 text-[11px] font-medium hover:border-[var(--rol-accent-gold)] cursor-pointer"
            >
              Iniciativa ({formatSigned(character.computed.combat.initiative)})
            </button>
            {ABILITY_KEYS.map((key) => {
              const mod = character.computed.abilities[key].modifier ?? 0;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() =>
                    applyShortcut(`Prova de ${ABILITY_LABELS_CA[key]}`, mod, 'ability')
                  }
                  className="rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface-alt)]/60 px-2 py-1 text-[11px] font-medium hover:border-[var(--rol-accent-gold)] cursor-pointer"
                >
                  {character.computed.abilities[key].shortCa} ({formatSigned(mod)})
                </button>
              );
            })}
          </div>
        </div>

        {/* Paràmetres */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <div className="space-y-1">
            <label htmlFor="dice-count" className="block text-xs font-medium text-[var(--rol-ink-secondary)]">
              Quantitat (1–20)
            </label>
            <input
              id="dice-count"
              type="number"
              min={1}
              max={20}
              value={count}
              onChange={(e) => {
                const next = Math.max(1, Math.min(20, Number(e.target.value) || 1));
                setCount(next);
                if (next !== 1) setMode('normal');
              }}
              className="w-full rounded-[var(--rol-radius-md)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-sm"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="dice-modifier" className="block text-xs font-medium text-[var(--rol-ink-secondary)]">
              Modificador
            </label>
            <input
              id="dice-modifier"
              type="number"
              min={-100}
              max={100}
              value={modifier}
              onChange={(e) =>
                setModifier(Math.max(-100, Math.min(100, Number(e.target.value) || 0)))
              }
              className="w-full rounded-[var(--rol-radius-md)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-sm"
            />
          </div>
          <div className="col-span-2 space-y-1 sm:col-span-1">
            <label htmlFor="dice-label" className="block text-xs font-medium text-[var(--rol-ink-secondary)]">
              Etiqueta (opcional)
            </label>
            <input
              id="dice-label"
              type="text"
              maxLength={120}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="Ex.: Espasa llarga"
              className="w-full rounded-[var(--rol-radius-md)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-sm"
            />
          </div>
        </div>

        {/* Avantatge / desavantatge i tipus de prova per a 1d20 */}
        {isSingleD20 && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <span className="block text-xs font-medium text-[var(--rol-ink-secondary)]">
                Mode de tirada d20
              </span>
              <div className="inline-flex w-full rounded-[var(--rol-radius-md)] border border-[var(--rol-border-default)] overflow-hidden">
                {(
                  [
                    ['disadvantage', 'Desav.'],
                    ['normal', 'Normal'],
                    ['advantage', 'Avant.'],
                  ] as const
                ).map(([m, text]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setMode(m)}
                    className={`flex-1 py-1.5 text-xs font-medium cursor-pointer ${
                      mode === m
                        ? 'bg-[var(--rol-accent-primary)] text-[var(--rol-accent-primary-ink)]'
                        : 'bg-[var(--rol-bg-surface)] text-[var(--rol-ink-secondary)] hover:bg-[var(--rol-bg-surface-alt)]'
                    }`}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="dice-check-type" className="block text-xs font-medium text-[var(--rol-ink-secondary)]">
                Tipus (crítics només en atac)
              </label>
              <select
                id="dice-check-type"
                value={checkType}
                onChange={(e) => setCheckType(e.target.value as D20RollCheckType)}
                className="w-full rounded-[var(--rol-radius-md)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-xs"
              >
                {(Object.keys(CHECK_TYPE_LABELS_CA) as D20RollCheckType[]).map((ct) => (
                  <option key={ct} value={ct}>
                    {CHECK_TYPE_LABELS_CA[ct]}
                  </option>
                ))}
              </select>
            </div>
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

        <div className="flex justify-end">
          <Button type="button" onClick={handleRoll} disabled={rolling}>
            <Dices className="h-4 w-4" />
            {rolling
              ? 'Tirant…'
              : `Tirar ${count}d${dieSides}${modifier !== 0 ? ` ${formatSigned(modifier)}` : ''}`}
          </Button>
        </div>

        {/* Últim resultat destacat */}
        {latest && (
          <div
            role="status"
            className="rounded-[var(--rol-radius-md)] border border-[var(--rol-accent-gold)] bg-[var(--rol-bg-surface-alt)]/50 p-3.5 space-y-1.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wide text-[var(--rol-ink-secondary)]">
                {latest.label || `${latest.count}d${latest.dieSides}`}
                {latest.mode !== 'normal'
                  ? ` · ${latest.mode === 'advantage' ? 'Avantatge' : 'Desavantatge'}`
                  : ''}
              </span>
              <div className="flex gap-1">
                {latest.isCriticalHit && <Badge tone="success">Crític!</Badge>}
                {latest.isCriticalMiss && <Badge tone="danger">Fallada crítica!</Badge>}
                {!latest.isCriticalHit && latest.isNatural20 && <Badge tone="gold">20 natural</Badge>}
                {!latest.isCriticalMiss && latest.isNatural1 && <Badge tone="warning">1 natural</Badge>}
              </div>
            </div>
            <div className="flex items-baseline justify-between gap-3">
              <span className="rol-heading-flourish text-3xl font-bold text-[var(--rol-ink-primary)]">
                {latest.total}
              </span>
              <span className="text-xs text-[var(--rol-ink-secondary)]">
                Daus: [{latest.dice.join(', ')}]
                {latest.discardedDie !== null ? ` (descartat: ${latest.discardedDie})` : ''}
                {latest.modifier !== 0 ? ` ${formatSigned(latest.modifier)}` : ''}
              </span>
            </div>
          </div>
        )}

        {/* Historial de sessió en memòria */}
        <div className="space-y-2 border-t border-[var(--rol-border-subtle)] pt-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-[var(--rol-ink-muted)]">
              Historial de la sessió ({history.length})
            </p>
            {history.length > 0 && (
              <button
                type="button"
                onClick={onClearHistory}
                className="inline-flex items-center gap-1 text-xs text-[var(--rol-ink-muted)] hover:text-[var(--rol-status-danger-ink)] cursor-pointer"
              >
                <Trash2 className="h-3 w-3" />
                Netejar
              </button>
            )}
          </div>
          {history.length === 0 ? (
            <p className="text-xs text-[var(--rol-ink-muted)]">
              Encara no s’ha fet cap tirada en aquesta sessió.
            </p>
          ) : (
            <ul className="max-h-40 space-y-1.5 overflow-y-auto text-xs">
              {history.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <span className="font-medium text-[var(--rol-ink-primary)]">
                      {item.label || `${item.count}d${item.dieSides}`}
                    </span>{' '}
                    <span className="text-[var(--rol-ink-muted)]">
                      [{item.dice.join(', ')}]
                      {item.modifier !== 0 ? ` ${formatSigned(item.modifier)}` : ''}
                    </span>
                  </div>
                  <span className="shrink-0 font-bold text-[var(--rol-ink-primary)]">
                    = {item.total}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </Modal>
  );
}
