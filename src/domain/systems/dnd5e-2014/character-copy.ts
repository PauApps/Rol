import { canonicalizeClassReference, getClassEntry } from './catalog';
import type { Dnd5e2014SheetData } from './schema';
import type { Dnd5e2014SheetPatchInput } from './validation';

export interface SelectiveCharacterCopySections {
  identity: boolean;
  raceAndSubrace: boolean;
  initialClass: boolean;
  background: boolean;
  abilities: boolean;
  storyAndAppearance: boolean;
}

export const SELECTIVE_COPY_SECTION_LABELS_CA: Record<keyof SelectiveCharacterCopySections, string> = {
  identity: 'Nom i identitat bàsica',
  raceAndSubrace: 'Raça i subraça',
  initialClass: 'Classe i configuració inicial',
  background: 'Antecedents i personalitat',
  abilities: 'Característiques bàsiques',
  storyAndAppearance: 'Descripció i història personal',
};

/**
 * Pure builder for selective character copying across campaigns (D&D 5e 2014).
 *
 * Strictly EXCLUDES (never copied automatically):
 * - experiencePoints (reset to 0)
 * - current totalLevel / multiclass levels (forced to target campaign `startingLevel`)
 * - inventory, currency, attuned items
 * - consumed resources, customResources, hitPoints, deathSaves
 * - spells, spellSlotsUsed, spellSlotOverrides, attacks
 * - sessionNotes (journal), additionalNotes, levelHistory, abilityScoreImprovements
 * - gmNotes, customFields, and any official-calculation overrides
 */
export function buildSelectiveCharacterCopyPatch(
  sourceSheet: Dnd5e2014SheetData,
  targetStartingLevel: number,
  sections: SelectiveCharacterCopySections,
  resolvedName: string
): Dnd5e2014SheetPatchInput {
  const safeLevel = Math.min(20, Math.max(1, Math.floor(targetStartingLevel)));

  const patch: Dnd5e2014SheetPatchInput = {
    generalInfo: {
      name: resolvedName.trim(),
    },
    hitPoints: {
      hitDiceUsed: 0,
      hitDiceUsedByDie: {},
    },
    progression: {
      totalLevel: safeLevel,
      experiencePoints: 0,
      inspiration: false,
      abilityScoreImprovements: [],
      levelHistory: [],
    },
  };

  if (sections.identity) {
    patch.generalInfo = {
      ...patch.generalInfo,
      playerName: sourceSheet.generalInfo.playerName ?? null,
      alignment: sourceSheet.generalInfo.alignment ?? null,
      faith: sourceSheet.generalInfo.faith ?? null,
      age: sourceSheet.generalInfo.age ?? null,
      size: sourceSheet.generalInfo.size ?? null,
      senses: sourceSheet.generalInfo.senses ?? null,
    };
  }

  if (sections.raceAndSubrace) {
    patch.raceAndClass = {
      ...patch.raceAndClass,
      race: sourceSheet.raceAndClass.race ?? null,
      subrace: sourceSheet.raceAndClass.subrace ?? null,
    };
  }

  if (sections.initialClass && sourceSheet.raceAndClass.classes.length > 0) {
    const primaryClass = sourceSheet.raceAndClass.classes[0];
    const canon = canonicalizeClassReference(primaryClass.classId, primaryClass.customClassName);
    const classMeta = getClassEntry(canon.classId);
    const keepSubclass =
      classMeta !== undefined ? classMeta.subclassLevel <= safeLevel : safeLevel >= 3;

    patch.raceAndClass = {
      ...patch.raceAndClass,
      classes: [
        {
          classId: canon.classId,
          customClassName: canon.customClassName,
          subclassId: keepSubclass ? (primaryClass.subclassId ?? null) : null,
          customSubclassName: keepSubclass ? (primaryClass.customSubclassName ?? null) : null,
          level: safeLevel,
        },
      ],
    };
  }

  if (sections.background) {
    patch.background = {
      ...patch.background,
      backgroundName: sourceSheet.background.backgroundName ?? null,
      personalityTraits: sourceSheet.background.personalityTraits ?? '',
      ideals: sourceSheet.background.ideals ?? '',
      bonds: sourceSheet.background.bonds ?? '',
      flaws: sourceSheet.background.flaws ?? '',
    };
  }

  if (sections.abilities) {
    patch.abilities = {
      str: sourceSheet.abilities.str ?? null,
      dex: sourceSheet.abilities.dex ?? null,
      con: sourceSheet.abilities.con ?? null,
      int: sourceSheet.abilities.int ?? null,
      wis: sourceSheet.abilities.wis ?? null,
      cha: sourceSheet.abilities.cha ?? null,
    };
  }

  if (sections.storyAndAppearance) {
    patch.generalInfo = {
      ...patch.generalInfo,
      appearanceNotes: sourceSheet.generalInfo.appearanceNotes ?? '',
    };
    patch.background = {
      ...patch.background,
      backstory: sourceSheet.background.backstory ?? '',
    };
  }

  return patch;
}
