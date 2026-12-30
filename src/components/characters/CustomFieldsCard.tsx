'use client';

import { useMemo, useState } from 'react';
import { Eye, EyeOff, Lock, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  CUSTOM_FIELD_TYPES,
  CUSTOM_FIELD_TYPE_LABELS_CA,
  normalizeCustomFieldsList,
  normalizeFieldPermissions,
  type CustomFieldType,
  type CustomFieldVisibility,
  type NormalizedCustomFieldItem,
} from '@/domain/systems/dnd5e-2014';
import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import type { SheetAccessContext } from './sheet-permissions';
import type { CharacterSheetRecord } from './types';

interface CustomFieldsCardProps {
  campaignId: string;
  character: CharacterSheetRecord;
  access: SheetAccessContext;
  onCharacterUpdated: (nextCharacter: CharacterSheetRecord) => void;
}

export function CustomFieldsCard({
  campaignId,
  character,
  access,
  onCharacterUpdated,
}: CustomFieldsCardProps) {
  const perms = useMemo(
    () =>
      character.fieldPermissions ??
      normalizeFieldPermissions({
        playerEditableFields: character.editableFields,
        gmOnlyFields: [],
        authorizedOverrideFields: character.authorizedOverrideFields,
      }),
    [character.fieldPermissions, character.editableFields, character.authorizedOverrideFields]
  );

  const items = useMemo(
    () => normalizeCustomFieldsList(character.customFields, perms, access.isGm),
    [character.customFields, perms, access.isGm]
  );

  const [adding, setAdding] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newType, setNewType] = useState<CustomFieldType>('text');
  const [newValue, setNewValue] = useState<string>('');
  const [newBoolValue, setNewBoolValue] = useState(false);
  const [newVisibility, setNewVisibility] = useState<CustomFieldVisibility>('public');
  const [newPlayerEditable, setNewPlayerEditable] = useState(true);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editType, setEditType] = useState<CustomFieldType>('text');
  const [editValue, setEditValue] = useState('');
  const [editBoolValue, setEditBoolValue] = useState(false);
  const [editVisibility, setEditVisibility] = useState<CustomFieldVisibility>('public');
  const [editPlayerEditable, setEditPlayerEditable] = useState(false);

  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function parseInputValue(type: CustomFieldType, textVal: string, boolVal: boolean) {
    if (type === 'boolean') return boolVal;
    if (type === 'number') {
      const trimmed = textVal.trim();
      if (!trimmed) return null;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : trimmed;
    }
    return textVal;
  }

  function startEdit(item: NormalizedCustomFieldItem) {
    setError(null);
    setConfirmDeleteKey(null);
    setAdding(false);
    setEditingKey(item.key);
    setEditLabel(item.label);
    setEditType(item.type);
    setEditValue(item.value === null || item.value === undefined ? '' : String(item.value));
    setEditBoolValue(Boolean(item.value));
    setEditVisibility(item.visibility);
    setEditPlayerEditable(item.playerEditable);
  }

  async function handleCreate() {
    setError(null);
    setBusy(true);
    try {
      const response = await fetch(
        `/api/campaigns/${campaignId}/characters/${character.id}/custom-fields`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            key: newKey.trim(),
            label: newLabel.trim(),
            type: newType,
            value: parseInputValue(newType, newValue, newBoolValue),
            visibility: newVisibility,
            playerEditable: newVisibility === 'gm_only' ? false : newPlayerEditable,
          }),
        }
      );
      const data = await response.json();
      if (!response.ok) {
        setError(data?.error?.message ?? 'No s’ha pogut crear el camp personalitzat.');
        return;
      }
      onCharacterUpdated(data.character as CharacterSheetRecord);
      setAdding(false);
      setNewKey('');
      setNewLabel('');
      setNewType('text');
      setNewValue('');
      setNewBoolValue(false);
      setNewVisibility('public');
      setNewPlayerEditable(true);
    } catch {
      setError('Error de connexió en crear el camp personalitzat.');
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveEdit(item: NormalizedCustomFieldItem) {
    setError(null);
    setBusy(true);
    try {
      const payload = access.isGm
        ? {
            key: item.key,
            label: editLabel.trim(),
            type: editType,
            value: parseInputValue(editType, editValue, editBoolValue),
            visibility: editVisibility,
            playerEditable: editVisibility === 'gm_only' ? false : editPlayerEditable,
          }
        : {
            key: item.key,
            value: parseInputValue(item.type, editValue, editBoolValue),
          };

      const response = await fetch(
        `/api/campaigns/${campaignId}/characters/${character.id}/custom-fields`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      const data = await response.json();
      if (!response.ok) {
        setError(data?.error?.message ?? 'No s’ha pogut desar el camp personalitzat.');
        return;
      }
      onCharacterUpdated(data.character as CharacterSheetRecord);
      setEditingKey(null);
    } catch {
      setError('Error de connexió en actualitzar el camp personalitzat.');
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(key: string) {
    setError(null);
    setBusy(true);
    try {
      const response = await fetch(
        `/api/campaigns/${campaignId}/characters/${character.id}/custom-fields`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key }),
        }
      );
      const data = await response.json();
      if (!response.ok) {
        setError(data?.error?.message ?? 'No s’ha pogut eliminar el camp personalitzat.');
        return;
      }
      onCharacterUpdated(data.character as CharacterSheetRecord);
      setConfirmDeleteKey(null);
    } catch {
      setError('Error de connexió en eliminar el camp personalitzat.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Camps personalitzats"
      subtitle="Dades pròpies de la campanya o taula sense duplicar els camps oficials de D&D 5e (2014)."
      actions={
        access.isGm && !adding ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setEditingKey(null);
              setError(null);
              setAdding(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            Nou camp
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-3">
        {error && (
          <div
            role="alert"
            className="rounded-[var(--rol-radius-md)] border border-[var(--rol-status-danger-border)] bg-[var(--rol-status-danger-bg)] px-3 py-2 text-xs text-[var(--rol-status-danger-ink)]"
          >
            {error}
          </div>
        )}

        {access.isGm && adding && (
          <div className="rounded-[var(--rol-radius-md)] border border-[var(--rol-accent-gold)] bg-[var(--rol-bg-surface-alt)]/40 p-3.5 space-y-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-[var(--rol-ink-primary)]">
              Crear camp personalitzat
            </p>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="space-y-1">
                <label htmlFor="cf-new-key" className="block text-xs font-medium">
                  Clau única
                </label>
                <input
                  id="cf-new-key"
                  type="text"
                  maxLength={60}
                  value={newKey}
                  onChange={(e) => setNewKey(e.target.value)}
                  placeholder="Ex.: honor_campanya"
                  className="w-full rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-xs"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="cf-new-label" className="block text-xs font-medium">
                  Nom visible
                </label>
                <input
                  id="cf-new-label"
                  type="text"
                  maxLength={120}
                  value={newLabel}
                  onChange={(e) => setNewLabel(e.target.value)}
                  placeholder="Ex.: Punts d’honor"
                  className="w-full rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-xs"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="cf-new-type" className="block text-xs font-medium">
                  Tipus
                </label>
                <select
                  id="cf-new-type"
                  value={newType}
                  onChange={(e) => setNewType(e.target.value as CustomFieldType)}
                  className="w-full rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-xs"
                >
                  {CUSTOM_FIELD_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {CUSTOM_FIELD_TYPE_LABELS_CA[t]}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="cf-new-value" className="block text-xs font-medium">
                Valor inicial
              </label>
              {newType === 'boolean' ? (
                <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                  <input
                    id="cf-new-value"
                    type="checkbox"
                    checked={newBoolValue}
                    onChange={(e) => setNewBoolValue(e.target.checked)}
                  />
                  <span>{newBoolValue ? 'Sí' : 'No'}</span>
                </label>
              ) : newType === 'textarea' ? (
                <textarea
                  id="cf-new-value"
                  rows={2}
                  maxLength={2000}
                  value={newValue}
                  onChange={(e) => setNewValue(e.target.value)}
                  className="w-full rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-xs"
                />
              ) : (
                <input
                  id="cf-new-value"
                  type={newType === 'number' ? 'number' : 'text'}
                  value={newValue}
                  onChange={(e) => setNewValue(e.target.value)}
                  className="w-full rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-xs"
                />
              )}
            </div>

            <div className="flex flex-wrap items-center gap-4 text-xs">
              <label className="inline-flex items-center gap-1.5">
                <span className="font-medium">Visibilitat:</span>
                <select
                  value={newVisibility}
                  onChange={(e) => {
                    const nextVis = e.target.value as CustomFieldVisibility;
                    setNewVisibility(nextVis);
                    if (nextVis === 'gm_only') setNewPlayerEditable(false);
                  }}
                  className="rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2 py-1 text-xs"
                >
                  <option value="public">Visible a la fitxa</option>
                  <option value="gm_only">Només GM</option>
                </select>
              </label>

              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newVisibility === 'gm_only' ? false : newPlayerEditable}
                  disabled={newVisibility === 'gm_only'}
                  onChange={(e) => setNewPlayerEditable(e.target.checked)}
                />
                <span>Editable pel jugador propietari</span>
              </label>
            </div>

            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setAdding(false)} disabled={busy}>
                Cancel·lar
              </Button>
              <Button
                size="sm"
                onClick={handleCreate}
                disabled={busy || !newKey.trim() || !newLabel.trim()}
              >
                Crear camp
              </Button>
            </div>
          </div>
        )}

        {items.length === 0 ? (
          <p className="text-xs text-[var(--rol-ink-muted)]">
            {access.isGm
              ? 'Encara no hi ha camps personalitzats definits per a aquest personatge.'
              : 'No hi ha camps personalitzats visibles per a aquest personatge.'}
          </p>
        ) : (
          <ul className="space-y-2">
            {items.map((item) => {
              const isEditing = editingKey === item.key;
              const canEditValue = access.isGm || (access.canEdit && item.playerEditable);
              const displayValue =
                item.type === 'boolean'
                  ? item.value
                    ? 'Sí'
                    : 'No'
                  : item.value === null || item.value === undefined || item.value === ''
                    ? '—'
                    : String(item.value);

              return (
                <li
                  key={item.key}
                  className="rounded-[var(--rol-radius-md)] border border-[var(--rol-border-subtle)] bg-[var(--rol-bg-surface)] p-3 space-y-2"
                >
                  {isEditing ? (
                    <div className="space-y-2.5">
                      {access.isGm && (
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <input
                            type="text"
                            maxLength={120}
                            value={editLabel}
                            onChange={(e) => setEditLabel(e.target.value)}
                            aria-label="Nom visible"
                            className="rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1 text-xs"
                          />
                          <select
                            value={editType}
                            onChange={(e) => setEditType(e.target.value as CustomFieldType)}
                            aria-label="Tipus"
                            className="rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1 text-xs"
                          >
                            {CUSTOM_FIELD_TYPES.map((t) => (
                              <option key={t} value={t}>
                                {CUSTOM_FIELD_TYPE_LABELS_CA[t]}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      {(access.isGm ? editType : item.type) === 'boolean' ? (
                        <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                          <input
                            type="checkbox"
                            checked={editBoolValue}
                            onChange={(e) => setEditBoolValue(e.target.checked)}
                          />
                          <span>{editBoolValue ? 'Sí' : 'No'}</span>
                        </label>
                      ) : (access.isGm ? editType : item.type) === 'textarea' ? (
                        <textarea
                          rows={2}
                          maxLength={2000}
                          value={editValue}
                          onChange={(e) => setEditValue(e.target.value)}
                          className="w-full rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-xs"
                        />
                      ) : (
                        <input
                          type={(access.isGm ? editType : item.type) === 'number' ? 'number' : 'text'}
                          value={editValue}
                          onChange={(e) => setEditValue(e.target.value)}
                          className="w-full rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2.5 py-1.5 text-xs"
                        />
                      )}

                      {access.isGm && (
                        <div className="flex flex-wrap items-center gap-4 text-xs">
                          <select
                            value={editVisibility}
                            onChange={(e) => {
                              const nextVis = e.target.value as CustomFieldVisibility;
                              setEditVisibility(nextVis);
                              if (nextVis === 'gm_only') setEditPlayerEditable(false);
                            }}
                            className="rounded-[var(--rol-radius-sm)] border border-[var(--rol-border-default)] bg-[var(--rol-bg-surface)] px-2 py-1 text-xs"
                          >
                            <option value="public">Visible a la fitxa</option>
                            <option value="gm_only">Només GM</option>
                          </select>
                          <label className="inline-flex items-center gap-2 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={editVisibility === 'gm_only' ? false : editPlayerEditable}
                              disabled={editVisibility === 'gm_only'}
                              onChange={(e) => setEditPlayerEditable(e.target.checked)}
                            />
                            <span>Editable pel jugador</span>
                          </label>
                        </div>
                      )}

                      <div className="flex justify-end gap-2">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setEditingKey(null)}
                          disabled={busy}
                        >
                          Cancel·lar
                        </Button>
                        <Button size="sm" onClick={() => handleSaveEdit(item)} disabled={busy}>
                          Desar
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-sm font-semibold text-[var(--rol-ink-primary)]">
                            {item.label}
                          </span>
                          <span className="text-[10px] font-mono text-[var(--rol-ink-muted)]">
                            ({item.key})
                          </span>
                          <Badge tone="neutral">{CUSTOM_FIELD_TYPE_LABELS_CA[item.type]}</Badge>
                          {item.visibility === 'gm_only' ? (
                            <Badge tone="warning">
                              <EyeOff className="h-3 w-3" />
                              Només GM
                            </Badge>
                          ) : item.playerEditable ? (
                            <Badge tone="success">
                              <Eye className="h-3 w-3" />
                              Editable
                            </Badge>
                          ) : (
                            <Badge tone="neutral">
                              <Lock className="h-3 w-3" />
                              Només lectura
                            </Badge>
                          )}
                        </div>
                        <p className="whitespace-pre-wrap text-sm text-[var(--rol-ink-secondary)]">
                          {displayValue}
                        </p>
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {canEditValue && (
                          <Button size="sm" variant="ghost" onClick={() => startEdit(item)}>
                            <Pencil className="h-3.5 w-3.5" />
                            Editar
                          </Button>
                        )}
                        {access.isGm &&
                          (confirmDeleteKey === item.key ? (
                            <>
                              <Button
                                size="sm"
                                variant="danger"
                                onClick={() => handleDelete(item.key)}
                                disabled={busy}
                              >
                                Confirmar
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setConfirmDeleteKey(null)}
                                disabled={busy}
                              >
                                No
                              </Button>
                            </>
                          ) : (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setConfirmDeleteKey(item.key)}
                              aria-label={`Eliminar ${item.label}`}
                            >
                              <Trash2 className="h-3.5 w-3.5 text-[var(--rol-status-danger-ink)]" />
                            </Button>
                          ))}
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Card>
  );
}
