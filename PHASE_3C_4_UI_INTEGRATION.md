# Fase 3 — Increment 3C.4: Descansos, dau virtual, camps personalitzats i còpia selectiva

**Data:** 2026-12-30  
**Repositori / branca:** `PauApps/Rol` (`main`, sobre `61f5f9a`)  
**Estat:** Implementat i verificat amb proves automatitzades (`typecheck`, 15/15 fitxers · 54/54 proves Vitest amb `0xF3`, i `next build` en verd); **pendent de validació funcional manual**.

---

## 1. Funcionalitats implementades

### 1.1. Descans curt i descans llarg (`rests.ts`, `POST .../rest`, `RestModal.tsx`)
- Reutilitza íntegrament el motor pur existent `buildShortRestPatch()` i `buildLongRestPatch()`.
- **Descans curt:** selecció opcional de daus de cop per mida (`d6`, `d8`, `d10`, `d12`), tirades físiques opcionals o aleatòries al servidor (`crypto.randomInt`), **confirmació explícita** abans de gastar daus de cop, recuperació de PV amb topall al màxim, restabliment de Màgia de Pacte i recursos `short_rest`, i protecció de fitxes antigues sense desglossament per mida.
- **Descans llarg:** restauració de PV fins al màxim, neteja de PV temporals i salvacions contra la mort, recuperació oficial de daus de cop (`max(1, floor(nivell / 2))`) amb opció manual per mida si la fitxa disposa de desglossament, espais de conjur 1r–9è i Pacte, recursos `short_rest`/`long_rest`, recuperació `dawn` opt-in i preservació de recursos manuals `other`.
- **Seguretat i concurrència:** executat dins `db.transaction` amb `SELECT ... FOR UPDATE`, `expectedUpdatedAt` (`409 STALE_REST_STATE`), `updatedAt` monòton, auditoria (`character.short_rest` / `character.long_rest`) i resum detallat retornat pel servidor. Desactivat a la UI si hi ha canvis sense desar.

### 1.2. Dau virtual interactiu (`dice.ts`, `POST .../roll`, `VirtualDiceModal.tsx`)
- Exclusivament disponible quan `campaign.virtualDiceEnabled === true` (el servidor retorna `403 VIRTUAL_DICE_DISABLED` en cas contrari; els jugadors no el poden activar).
- Suporta `d4`, `d6`, `d8`, `d10`, `d12` i `d20`, quantitat (`1..20`), modificador (`-100..+100`), etiqueta opcional i dreceres que preomplen el modificador des de la fitxa (Iniciativa i 6 característiques).
- Avantatge/desavantatge restringits a tirades d’`1d20` (cancel·lació mútua D&D 5e 2014) i crític/fallada crítica exclusius de `checkType === 'attack'`.
- Resultats generats sempre al servidor amb `crypto.randomInt`; cap tirada no modifica mai la fitxa a la BD.
- Historial de tirades de la sessió actual mantingut en memòria al client (sense persistència innecessària a BD) amb botó per netejar-lo.

### 1.3. Camps personalitzats (`custom-fields.ts`, `POST/PATCH/DELETE .../custom-fields`, `CustomFieldsCard.tsx`)
- Integrat dins la pestanya **«Història i diari»** sense afegir una sisena pestanya ni duplicar camps oficials (claus reservades bloquejades amb `400 CUSTOM_FIELD_DUPLICATES_OFFICIAL`).
- El GM pot crear, editar (nom, tipus `text`/`textarea`/`number`/`boolean`, valor, visibilitat `public`/`gm_only`, permís d’edició del jugador) i eliminar amb confirmació en dos passos.
- Els jugadors propietaris només veuen camps públics (`sanitizeCustomFieldsForViewer` oculta `gm_only` i `gmOnlyFields` al servidor) i només poden actualitzar el `value` dels camps explícitament autoritzats, validat estrictament segons el tipus.
- Compatibilitat retroactiva total amb entrades escalars *legacy* existents a `characters.custom_fields`.
- Editar altres camps de la fitxa preserva intactes tots els camps personalitzats.

### 1.4. Còpia selectiva entre campanyes (`character-copy.ts`, `POST .../copy`, `CopyCharacterModal.tsx`)
- Permet copiar selectivament: identitat bàsica, raça/subraça, classe inicial (ajustada al `startingLevel` de la campanya destí i sense subclasse si no correspon), antecedents/personalitat, característiques bàsiques i descripció/història personal.
- **MAI no copia:** punts d’experiència (a 0), nivell actual de la font, inventari, monedes, recursos consumits, espais/conjurs gastats, atacs, PV, historial de sessions, camps personalitzats ni notes privades del GM.
- Delega la creació a `createCharacterBase()`, aplicant obligatòriament `creationConfig` i `maxCharactersPerPlayer` de la campanya destí.
- Requereix autorització tant a la campanya origen (GM o propietari) com a la de destinació (`assertCampaignAccess`), del mateix sistema de rol.

### 1.5. Integració global
- `CharacterHeader.tsx` exposa **Descans curt**, **Descans llarg**, **Dau virtual** (només si actiu pel GM) i **Copiar a campanya** (si existeixen campanyes destí compatibles).
- `CharacterSheetClient.tsx` sincronitza immediatament capçalera, esborrany i les 5 pestanyes després de cada descans o actualització de camps personalitzats.

---

## 2. Fitxers nous i modificats

### Nous
- `src/domain/systems/dnd5e-2014/custom-fields.ts`
- `src/domain/systems/dnd5e-2014/character-copy.ts`
- `src/app/api/campaigns/[id]/characters/[characterId]/rest/route.ts`
- `src/app/api/campaigns/[id]/characters/[characterId]/roll/route.ts`
- `src/app/api/campaigns/[id]/characters/[characterId]/custom-fields/route.ts`
- `src/app/api/campaigns/[id]/characters/[characterId]/copy/route.ts`
- `src/components/characters/RestModal.tsx`
- `src/components/characters/VirtualDiceModal.tsx`
- `src/components/characters/CustomFieldsCard.tsx`
- `src/components/characters/CopyCharacterModal.tsx`
- `tests/phase3c4-rests-dice-custom-copy.test.ts`
- `PHASE_3C_4_UI_INTEGRATION.md`

### Modificats
- `src/domain/systems/dnd5e-2014/dice.ts`
- `src/domain/systems/dnd5e-2014/validation.ts`
- `src/domain/systems/dnd5e-2014/index.ts`
- `src/server/services/character-service.ts`
- `src/app/campaigns/[id]/characters/[characterId]/page.tsx`
- `src/components/characters/types.ts`
- `src/components/characters/CharacterHeader.tsx`
- `src/components/characters/CharacterSheetClient.tsx`
- `src/components/characters/story/StoryAndJournalTab.tsx`
- `ROADMAP.md`

---

## 3. Decisions arquitectòniques

- **Zero migracions SQL:** totes les funcionalitats utilitzen exclusivament les columnes JSONB i taules existents (`characters.sheet_data`, `characters.custom_fields`, `characters.field_permissions`, `campaigns.virtual_dice_enabled`, `audit_logs`).
- **Aleatorietat segura al servidor:** descansos automàtics i tirades del dau virtual fan servir `crypto.randomInt` al servidor; el client no pot imposar mai resultats.
- **Compatibilitat retroactiva en `custom_fields`:** les definicions estructurades s’emmagatzemen amb marcador `_rolField: 1` coexistint sense trencar parells clau/valor *legacy* existents.
- **Historial de dau virtual efímer en memòria:** es conserva durant la sessió oberta a `CharacterSheetClient` sense crear taules ni escriure tirades informatives a la BD.

---

## 4. Revisió correctiva — Fals positiu `409 STALE_REST_STATE` per precisió de microsegons a `updated_at`

### Causa arrel reproduïda
1. **Truncament de microsegons de PostgreSQL `timestamptz` a mil·lisegons de JS `Date`:** en PostgreSQL natiu (p. ex. Neon a producció), `characters.updated_at` generat per `DEFAULT now()` desa precisió de microsegons (`2026-12-30 11:20:00.123456+00`). Quan `node-pg` / Drizzle llegeix la fila com a `Date`, V8 trunca els sub-mil·lisegons (`2026-12-30T11:20:00.123Z`). La comprovació JS `expectedUpdatedAt` passava, però l’`UPDATE` SQL comparava `eq(characters.updatedAt, existing.updatedAt)` (`.123456` vs `.123000`), retornava `0` files i llançava `409 STALE_REST_STATE` («S’ha detectat una actualització concurrent sobre aquest personatge. Torna a intentar el descans.»). *(A PGlite WASM `now()` acabava en `.000`, per això no havia aparegut abans.)*
2. **Remuntatge prematur de `RestModal`:** `CharacterSheetClient.tsx` usava `key={`rest-${restModalType}-${character.id}-${character.updatedAt}`}`, cosa que desmuntava i remuntava el modal en actualitzar `character.updatedAt` després d’un descans o d’un `onSyncFromServer()`, esborrant el resum de recursos recuperats o el missatge d’error.

### Correcció aplicada (sense relaxar `FOR UPDATE` ni la concurrència)
- **`src/server/services/character-service.ts`:**
  - Afegits `matchesExpectedUpdatedAt()` (valida i compara timestamps en mil·lisegons) i `matchesCurrentUpdatedAtSql()` (`date_trunc('milliseconds', characters.updated_at) = date_trunc('milliseconds', ...)`), aplicats tant a `applyCharacterRest` com a `updateCharacterBase`. Es mantenen intactes `db.transaction`, `SELECT ... FOR UPDATE` i l’avenç monòton de `updatedAt` (`>= +1 ms`).
  - `createCharacterBase` passa explícitament `createdAt: now, updatedAt: now` (alineats a mil·lisegons) en inserir nous personatges.
- **`src/components/characters/CharacterSheetClient.tsx`:** `key={`rest-${restModalType}-${character.id}`}` perquè `<RestModal>` conservi `appliedSummary` i els missatges d’error mentre la fitxa i el seu `updatedAt` se sincronitzen en segon pla.
- **`tests/phase3c4-rests-dice-custom-copy.test.ts`:** afegida prova de regressió per a timestamps amb microsegons (`.123456+00` i `.999999+00`), descansos consecutius, concurrència real (`Promise.allSettled`: exactament 1 èxit i 1 `409 STALE_REST_STATE`) i modificació externa seguida de reintent sincronitzat.

---

## 5. Proves executades i resultats reals

1. `npm.cmd run typecheck` → **0 errors (`ExitCode = 0`)**.
2. `npm.cmd test` *(executat en aquest equip amb màscara d’afinitat CPU `0xF3` segons `PHASE_3C_3_PGLITE_TEST_FIX.md`)* → **15 fitxers passats (15/15), 55 proves passades (55/55) (`ExitCode = 0`, `59.22s`)**, incloent la prova de regressió de microsegons i concurrència real a `tests/phase3c4-rests-dice-custom-copy.test.ts`.
3. `npm.cmd run build` → **Next.js 16.4.6 (Turbopack) compilat correctament (`ExitCode = 0`)** amb les 4 noves rutes API registrades.

---

## 6. Limitacions pendents

- **Nivell de cansament (*exhaustion*):** el model `Dnd5e2014SheetData` actual no inclou un camp `exhaustionLevel` (s’ha evitat alterar l’esquema `.strict()` existent per no trencar compatibilitat). El modal de descans llarg ho indica explícitament; si s’hi vol donar suport, requerirà una ampliació dedicada del model de domini.
- **Historial de dau virtual no persistent:** les tirades es perden en recarregar la pàgina (per disseny, sense persistència innecessària en aquesta fase).
- **Còpia entre campanyes:** només s’ofereixen campanyes actives del mateix sistema (`dnd5e-2014`) on l’usuari té accés; no es copien objectes, conjurs ni classes secundàries de multiclasse.
- **Validació funcional manual pendent:** tant l’Increment 3C.3 com l’Increment 3C.4 resten pendents de validació manual al navegador abans de donar la Fase 3 per tancada.
