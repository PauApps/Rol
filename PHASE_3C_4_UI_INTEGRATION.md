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

## 5. Revisió correctiva — Assignació i recuperació dels daus de cop per classe

### Causa arrel identificada
`RestModal.tsx` mostra `Disponibles: 1` a partir de `totalLevel - totalUsed` (`1`) i el missatge «Aquest personatge no té classes assignades amb reserva de daus de cop.» quan `computed.combat.hitDicePool.byDie` és buit. S’han trobat i corregit quatre causes concretes:
1. **Resolució incompleta d’àlies de classe (`src/domain/systems/dnd5e-2014/catalog.ts`):** `CLASS_ALIAS_MAP` només cobria etiquetes parentitzades per a `sorcerer` i `warlock`, no per a la resta (p. ex. `Guerrer (Fighter)`, `Mag (Wizard)`, `Guerrer (d10)`, `Guerrer / Fighter`). Quan la campanya o l’usuari usaven noms bilingües, l’assistent els marcava com a `classId: 'custom'`, deixant `byDie: []`.
2. **Manca de canonicalització en normalització i validació (`schema.ts` i `validation.ts`):** `normalizeDnd5e2014Sheet` deixava intactes `classId` no canònics o `{ classId: 'custom', customClassName: 'Guerrer (Fighter)' }`, de manera que `getClassEntry()` retornava `undefined`.
3. **Estat fantasma a `CharacterIdentityConfigModal.tsx`:** per a personatges creats amb `classes: []`, el modal inicialitzava l’estat local a `[{ classId: 'fighter', level: 1 }]` i el mostrava bloquejat al jugador com si fos un Guerrer de nivell 1 sense desar-lo mai a BD.
4. **Fitxes v1 amb `hitPoints.hitDice` explícit i `classes: []` (`schema.ts` i `rules.ts`):** no s’aprofitaven fórmules explícites i inequívoques (com `"1d10"`) que coincideixen amb `totalLevel`.

### Fitxers modificats
- `src/domain/systems/dnd5e-2014/catalog.ts`: `normalizeMatchText` col·lapsa espais; ampliat `CLASS_ALIAS_MAP`; `resolveClassId()` resol formats bilingües/parentitzats i metadades (`(d10)`, `(nivell 1)`) de manera conservadora sense inventar classes homebrew; afegit `canonicalizeClassReference()`; `getClassEntry()` resol àlies oficials.
- `src/domain/systems/dnd5e-2014/schema.ts`: afegit `parseExplicitHitDicePool()`; canonicalització de `raceAndClass.classes` i `progression.levelHistory` (inclosa validació/resolució de subclasse); ampliació segura de `inferHitDiceUsedByDieFromClasses()` per a fórmules `hitDice` explícites amb una sola mida.
- `src/domain/systems/dnd5e-2014/rules.ts`: `computeHitDiceSummary()` i `buildHitDiceDisplay()` recuperen de forma segura fórmules `hitPoints.hitDice` explícites que coincideixen amb `totalLevel` quan `totalsBySize` és buit, sense inventar dades.
- `src/domain/systems/dnd5e-2014/validation.ts`: `preprocessOfficialClassAlias` a `dnd5e2014ClassEntrySchema` i `dnd5e2014LevelHistoryEntrySchema` (canonicalitza àlies oficials reconeguts, però continua rebutjant `classId` invàlids).
- `src/components/characters/creation/wizard-state.ts`: `createInitialWizardState()` usa `resolveClassId()` sobre `allowedClasses`; `buildSheetPatchFromWizard()` canonicalitza classes oficials introduïdes en mode personalitzat i hi aplica PV, tirades de salvació i trets oficials.
- `src/domain/systems/dnd5e-2014/character-copy.ts`: canonicalitza la classe principal copiada i inicialitza `hitPoints: { hitDiceUsed: 0, hitDiceUsedByDie: {} }`.
- `src/components/characters/CharacterIdentityConfigModal.tsx`: elimina el `Guerrer 1` fantasma quan `classes` és buit i mostra un avís honest amb instrucció clara per assignar la classe.
- `tests/phase3c4-hit-dice-assignment.test.ts`: nova suite de regressió amb 4 blocs que cobreixen els 8 casos obligatoris (Guerrer 1 `1d10`, Mag 1 `1d6`, multiclasse, descans curt sense/amb despesa, descans llarg, recuperació segura de fitxes antigues i còpies, i concurrència/doble consum).

---

## 6. Revisió correctiva — Còpia selectiva amb incorporació automàtica del propietari

### Causa arrel identificada
`copyCharacterToCampaign()` (`src/server/services/character-service.ts`) cridava `createCharacterBase()` **sense resoldre ni passar `memberId`** i registrava l’auditoria fora de la transacció:
- Quan un GM copiava el personatge d’un jugador a una altra campanya pròpia, `createCharacterBase()` deixava `memberId: null` (assignant la còpia com a personatge del GM).
- No existia cap helper reutilitzable per garantir la pertinença d’un compte registrat a una campanya sense passar per una invitació manual (la lògica estava incrustada dins `acceptPlayerInvitation` en mode `login`).
- Tampoc es bloquejava explícitament el cas en què un usuari és GM a la campanya d’origen però només jugador a la campanya de destinació en copiar el personatge d’un altre jugador.

### Correcció i regles de seguretat aplicades (sense migracions SQL)
- **Helper compartit de membresia (`src/server/services/player-invitation-service.ts`):**
  - Extret i exportat `ensureRegisteredCampaignMembership(tx, { campaignId, user })`, amb `SELECT ... FOR UPDATE` sobre `campaign_members` per reutilitzar membres actius (`'existing'`), reactivar membres revocats (`'reactivated'`) o crear-ne un de nou (`'created'`) com a `memberType: 'registered'` i `status: 'active'`, aprofitant l’índex únic parcial `(campaign_id, user_id) WHERE user_id IS NOT NULL`.
  - `acceptPlayerInvitation` (mode `login`) reutilitza aquest mateix helper mantenint la comprovació `ALREADY_MEMBER`.
- **Còpia i incorporació atòmiques en una sola transacció (`src/server/services/character-service.ts`):**
  - Refactoritzat internament `createCharacterBase()` en `prepareCharacterBaseWrite()`, `insertPreparedCharacterInTx()` i `formatCreatedCharacterResponse()` (sense duplicar lògica ni crear transaccions niades).
  - `copyCharacterToCampaign()` exigeix `targetAccess.accessRole === 'gm'` quan el personatge no pertany a l’actor (`403 TARGET_CAMPAIGN_GM_REQUIRED`), conserva la validació de `creationConfig` i `maxCharactersPerPlayer`, bloqueja el personatge original amb `FOR SHARE` sense modificar-lo mai, i dins d’una **mateixa transacció**:
    - Si el propietari és un compte registrat actiu i no és `admin` ni el GM de destinació: crida `ensureRegisteredCampaignMembership()`, registra `campaign_member.auto_joined_from_copy` si és nou o reactivat, i assigna el nou personatge al `member.id` resultant.
    - Si el propietari és un convidat sense compte registrat (`userId === null` o `memberType !== 'registered'`): rebutja amb `400 OWNER_ACCOUNT_REQUIRED`.
    - Si el compte del propietari està bloquejat/desactivat o és `admin`: rebutja amb `403 OWNER_ACCOUNT_INVALID`.
    - Si el propietari és el GM de la campanya de destinació o el personatge original no té jugador: la còpia queda sense `memberId` (personatge del GM).
    - Qualsevol fallada durant la inserció o validació de límit fa rollback complet, sense deixar cap membre incorporat parcialment ni cap registre d’auditoria orfe.
  - Retorna `ownerAssignment` (`status`, `userId`, `memberId`, `displayName`).
- **Interfície (`src/app/campaigns/[id]/characters/[characterId]/page.tsx` i `src/components/characters/CopyCharacterModal.tsx`):**
  - Filtra `copyTargetCampaigns` per `(character.isMine || c.roleInCampaign === 'gm')`.
  - Informa clarament el GM abans de copiar i mostra el resultat real de l’assignació/incorporació del propietari després de crear la còpia.

### Fitxers modificats i creats
- `src/server/services/player-invitation-service.ts`
- `src/server/services/character-service.ts`
- `src/app/campaigns/[id]/characters/[characterId]/page.tsx`
- `src/components/characters/CopyCharacterModal.tsx`
- `tests/phase3c4-copy-owner-membership.test.ts` (nova suite de regressió)

---

## 7. Proves executades i resultats reals

1. `npm.cmd run typecheck` → **0 errors (`ExitCode = 0`)**.
2. `npm.cmd test` *(executat en aquest equip amb màscara d’afinitat CPU `0xF3` segons `PHASE_3C_3_PGLITE_TEST_FIX.md`)* → **17 fitxers passats (17/17), 61 proves passades (61/61) (`ExitCode = 0`, `71.78s`)**, incloent `tests/phase3c4-copy-owner-membership.test.ts` (2/2) que cobreix tots els casos obligatoris (incorporació automàtica, reutilització sense duplicats, reactivació de membre revocat, accés i permisos del jugador, privacitat de `gmNotes`/`fieldPermissions`/`gm_only`, rollback transaccional complet amb fallada real de BD `CHECK`, preservació del personatge original, integritat dels permisos del GM, rebuig de GM no autoritzat, convidat sense compte i compte bloquejat).
3. `npm.cmd run build` → **Next.js 16.4.6 (Turbopack) compilat correctament (`ExitCode = 0`)**.

---

## 8. Limitacions pendents

- **Propietaris convidats sense compte registrat:** no s’incorporen automàticament a altres campanyes (la còpia es bloqueja amb `OWNER_ACCOUNT_REQUIRED` fins que el convidat vinculi el seu accés a un compte registrat).
- **Membres revocats a destinació:** si el GM copia un personatge d’un compte registrat que tenia un membre `revoked` a la campanya de destinació, aquest membre es reactiva automàticament (`assigned_reactivated_member`) mantenint una sola fila.

- **Nivell de cansament (*exhaustion*):** el model `Dnd5e2014SheetData` actual no inclou un camp `exhaustionLevel` (s’ha evitat alterar l’esquema `.strict()` existent per no trencar compatibilitat). El modal de descans llarg ho indica explícitament; si s’hi vol donar suport, requerirà una ampliació dedicada del model de domini.
- **Historial de dau virtual no persistent:** les tirades es perden en recarregar la pàgina (per disseny, sense persistència innecessària en aquesta fase).
- **Còpia entre campanyes:** només s’ofereixen campanyes actives del mateix sistema (`dnd5e-2014`) on l’usuari té accés; no es copien objectes, conjurs ni classes secundàries de multiclasse.
- **Validació funcional manual pendent:** tant l’Increment 3C.3 com l’Increment 3C.4 resten pendents de validació manual al navegador abans de donar la Fase 3 per tancada.
