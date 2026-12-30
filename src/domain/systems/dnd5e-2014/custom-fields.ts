import { badRequest } from '@/domain/errors';
import {
  evaluatePlayerFieldAccess,
  type NormalizedCharacterFieldPermissions,
} from './permissions';

export const CUSTOM_FIELD_TYPES = ['text', 'textarea', 'number', 'boolean'] as const;
export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

export const CUSTOM_FIELD_VISIBILITIES = ['public', 'gm_only'] as const;
export type CustomFieldVisibility = (typeof CUSTOM_FIELD_VISIBILITIES)[number];

export const CUSTOM_FIELD_TYPE_LABELS_CA: Record<CustomFieldType, string> = {
  text: 'Text curt',
  textarea: 'Text llarg',
  number: 'Número',
  boolean: 'Sí / No',
};

export interface StructuredCustomFieldEntry {
  _rolField: 1;
  label: string;
  type: CustomFieldType;
  value: string | number | boolean | null;
  visibility: CustomFieldVisibility;
  playerEditable: boolean;
}

export interface NormalizedCustomFieldItem {
  key: string;
  label: string;
  type: CustomFieldType;
  value: string | number | boolean | null;
  visibility: CustomFieldVisibility;
  playerEditable: boolean;
  isLegacy: boolean;
}

/**
 * Lowercased canonical names of official D&D 5e (2014) sheet sections and top-level
 * database/meta keys so custom fields never shadow or duplicate official fields.
 */
export const RESERVED_OFFICIAL_FIELD_KEYS = new Set<string>([
  'name',
  'generalinfo',
  'raceandclass',
  'abilities',
  'savingthrows',
  'skills',
  'proficiencies',
  'hitpoints',
  'armorclass',
  'initiative',
  'speed',
  'attacks',
  'inventory',
  'attunement',
  'currency',
  'traitsandfeatures',
  'spellcasting',
  'spells',
  'spellslotsused',
  'spellslotoverrides',
  'resourceusage',
  'customresources',
  'progression',
  'background',
  'gmnotes',
  'customfields',
  'fieldpermissions',
  'level',
  'totallevel',
  'xp',
  'experiencepoints',
  'hp',
  'ac',
  'ca',
]);

const CUSTOM_FIELD_KEY_REGEX = /^[a-zA-Z0-9_-]{1,60}$/;

export function isStructuredCustomField(val: unknown): val is StructuredCustomFieldEntry {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const obj = val as Record<string, unknown>;
  return (
    obj._rolField === 1 &&
    typeof obj.label === 'string' &&
    typeof obj.type === 'string' &&
    (CUSTOM_FIELD_TYPES as readonly string[]).includes(obj.type) &&
    typeof obj.visibility === 'string' &&
    (CUSTOM_FIELD_VISIBILITIES as readonly string[]).includes(obj.visibility) &&
    typeof obj.playerEditable === 'boolean'
  );
}

/**
 * Validates a custom field key against safe identifier rules and prevents shadowing
 * official sheet fields.
 */
export function validateCustomFieldKey(rawKey: string): string {
  const key = rawKey.trim();
  if (!CUSTOM_FIELD_KEY_REGEX.test(key) || key.startsWith('_')) {
    throw badRequest(
      'INVALID_CUSTOM_FIELD_KEY',
      'La clau del camp personalitzat només pot contenir lletres, números, guions i guions baixos (1–60 caràcters, sense començar per "_").'
    );
  }
  if (RESERVED_OFFICIAL_FIELD_KEYS.has(key.toLowerCase())) {
    throw badRequest(
      'CUSTOM_FIELD_DUPLICATES_OFFICIAL',
      `El nom "${key}" correspon a un camp oficial del sistema i no es pot duplicar com a camp personalitzat.`
    );
  }
  return key;
}

/**
 * Strictly validates a custom field value against its declared type.
 */
export function validateCustomFieldValueForType(
  type: CustomFieldType,
  value: unknown
): string | number | boolean | null {
  if (value === undefined || value === null) {
    return type === 'boolean' ? false : null;
  }

  switch (type) {
    case 'text': {
      if (typeof value !== 'string') {
        throw badRequest(
          'INVALID_CUSTOM_FIELD_VALUE',
          'El valor d’un camp de text curt ha de ser una cadena de text.'
        );
      }
      if (value.length > 300) {
        throw badRequest(
          'INVALID_CUSTOM_FIELD_VALUE',
          'El text curt no pot superar els 300 caràcters.'
        );
      }
      return value;
    }
    case 'textarea': {
      if (typeof value !== 'string') {
        throw badRequest(
          'INVALID_CUSTOM_FIELD_VALUE',
          'El valor d’un camp de text llarg ha de ser una cadena de text.'
        );
      }
      if (value.length > 2000) {
        throw badRequest(
          'INVALID_CUSTOM_FIELD_VALUE',
          'El text llarg no pot superar els 2.000 caràcters.'
        );
      }
      return value;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw badRequest(
          'INVALID_CUSTOM_FIELD_VALUE',
          'El valor d’un camp numèric ha de ser un número vàlid.'
        );
      }
      if (value < -1_000_000 || value > 1_000_000) {
        throw badRequest(
          'INVALID_CUSTOM_FIELD_VALUE',
          'El valor numèric ha d’estar entre -1.000.000 i 1.000.000.'
        );
      }
      return value;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') {
        throw badRequest(
          'INVALID_CUSTOM_FIELD_VALUE',
          'El valor d’un camp booleà ha de ser cert o fals.'
        );
      }
      return value;
    }
  }
}

function inferLegacyType(value: unknown): CustomFieldType {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'string' && value.length > 120) return 'textarea';
  return 'text';
}

function isKeyMarkedGmOnly(
  key: string,
  perms: NormalizedCharacterFieldPermissions
): boolean {
  const gmOnlySet = new Set(perms.gmOnlyFields);
  return gmOnlySet.has('*') || gmOnlySet.has('customFields') || gmOnlySet.has(`customFields.${key}`);
}

/**
 * Checks whether a non-GM player owner can edit the value of a custom field.
 * - `gm_only` visibility or presence in `perms.gmOnlyFields` always blocks the player.
 * - For structured fields, allows when `entry.playerEditable === true` OR when
 *   `customFields.<key>` is explicitly allowed in `perms.playerEditableFields`.
 * - For legacy scalar entries, relies strictly on `evaluatePlayerFieldAccess`.
 */
export function canPlayerEditCustomField(
  key: string,
  entry: unknown,
  perms: NormalizedCharacterFieldPermissions
): boolean {
  if (isKeyMarkedGmOnly(key, perms)) {
    return false;
  }

  if (isStructuredCustomField(entry)) {
    if (entry.visibility === 'gm_only') {
      return false;
    }
    if (entry.playerEditable) {
      return true;
    }
    return evaluatePlayerFieldAccess(`customFields.${key}`, perms).allowed;
  }

  if (entry === undefined) {
    return false;
  }

  return evaluatePlayerFieldAccess(`customFields.${key}`, perms).allowed;
}

/**
 * Removes GM-only custom fields (either `visibility === 'gm_only'` or listed in `gmOnlyFields`)
 * when returning character data to non-GM actors.
 */
export function sanitizeCustomFieldsForViewer(
  rawCustomFields: Record<string, unknown>,
  perms: NormalizedCharacterFieldPermissions,
  isGm: boolean
): Record<string, unknown> {
  const cloned = JSON.parse(JSON.stringify(rawCustomFields ?? {})) as Record<string, unknown>;
  if (isGm) {
    return cloned;
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(cloned)) {
    if (isKeyMarkedGmOnly(key, perms)) continue;
    if (isStructuredCustomField(entry) && entry.visibility === 'gm_only') continue;
    out[key] = entry;
  }
  return out;
}

/**
 * Normalizes both structured v1 custom fields and legacy scalar key/value pairs into a
 * uniform array for UI rendering while preserving backward compatibility.
 */
export function normalizeCustomFieldsList(
  rawCustomFields: Record<string, unknown>,
  perms: NormalizedCharacterFieldPermissions,
  isGm: boolean
): NormalizedCustomFieldItem[] {
  const items: NormalizedCustomFieldItem[] = [];
  for (const [key, entry] of Object.entries(rawCustomFields ?? {})) {
    const markedGmOnly = isKeyMarkedGmOnly(key, perms);
    if (isStructuredCustomField(entry)) {
      const effectiveVisibility: CustomFieldVisibility =
        markedGmOnly || entry.visibility === 'gm_only' ? 'gm_only' : 'public';
      if (!isGm && effectiveVisibility === 'gm_only') continue;
      items.push({
        key,
        label: entry.label,
        type: entry.type,
        value: entry.value,
        visibility: effectiveVisibility,
        playerEditable:
          effectiveVisibility === 'gm_only'
            ? false
            : entry.playerEditable || evaluatePlayerFieldAccess(`customFields.${key}`, perms).allowed,
        isLegacy: false,
      });
    } else {
      if (!isGm && markedGmOnly) continue;
      const scalarValue =
        typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean'
          ? entry
          : entry === null || entry === undefined
            ? null
            : JSON.stringify(entry);
      items.push({
        key,
        label: key,
        type: inferLegacyType(scalarValue),
        value: scalarValue,
        visibility: markedGmOnly ? 'gm_only' : 'public',
        playerEditable: markedGmOnly
          ? false
          : evaluatePlayerFieldAccess(`customFields.${key}`, perms).allowed,
        isLegacy: true,
      });
    }
  }
  return items;
}
