@AGENTS.md

# Rol — instruccions de treball

Plataforma web (PWA, en català) perquè GM i jugadors gestionin campanyes de rol **presencials**. No és un videojoc ni un VTT. Sistema inicial: **D&D 5e 2014** (mai regles de 2024), amb arquitectura oberta a altres sistemes.

Requisits complets a `DOCUMENT_MESTRE.md`; detall tècnic a `ARCHITECTURE.md`, `DATABASE.md` i `SECURITY.md`. Consulta'ls només quan la tasca ho demani. Si un document i el codi es contradiuen, mana el codi: avisa'n.

## Manera de treballar

- Respon en català, breu. Sènior, pragmàtic i crític: si una proposta és dolenta, digues-ho i dona una alternativa.
- **Mai commit ni push sense autorització expressa.** Comprova `git status` abans de començar; no descartis canvis locals ni toquis fitxers aliens a la tasca.
- Implementa només el que es demana: ni refactors, ni funcionalitats futures, ni documentació o informes `PHASE_*.md` nous si no es demanen.
- Si falta una decisió **funcional** important, pregunta-la abans de suposar-la, d'una en una. Els detalls tècnics ordinaris, decideix-los tu.
- Pressupost de tokens limitat: res d'exploracions o auditories generals per a canvis concrets.
- Evita migracions i dependències noves sense justificació. Mantén la compatibilitat amb dades existents.
- No diguis que has provat res que no hagis executat. No t'inventis regles de D&D.

## Ordres

A PowerShell, usa `npm.cmd` / `npx.cmd`.

- `npm run typecheck` · `npx vitest run tests/<fitxer>.test.ts` (el més habitual) · `npm test` (tot, ~1 min; només si hi ha risc real)
- `npm run db:generate` després de canviar `src/db/schema.ts`
- Vercel executa `db:migrate` i `build` a cada desplegament: **una migració publicada s'aplica a la BD de producció**.

## Arquitectura

Ruta API prima (`src/app/api`: Zod + `getServerAuthContext` + `handleApiError`) → servei (`src/server/services`: permisos, transacció, auditoria) → domini pur (`src/domain`: regles, sense BD) → Drizzle (`src/db`).

- Autorització: `assertCampaignAccess` / `assertCampaignGm` a `src/server/auth/policies.ts`. Actors: compte (`user`) o convidat (`guest`, sense compte).
- Regles D&D a `src/domain/systems/dnd5e-2014/`; busca-hi abans d'escriure cap càlcul. Errors de negoci amb `AppError` (`src/domain/errors.ts`), missatges en català.
- BD: PGlite en local i proves (`createTestDb()`), Neon via `pg` en producció, on PGlite està prohibit.
- UI: components a `src/components`, primitives a `ui/`, colors via variables `--rol-*`, icones Lucide (mai emojis). Responsive i tàctil.

## Invariants

- Permisos i validació sempre al servidor. Els jugadors veuen totes les fitxes de la campanya, però només editen la seva i els camps autoritzats.
- Mai enviar a un no-GM `gmNotes`, `fieldPermissions`, camps `gmOnlyFields` ni activitat interna. Filtra **abans** de calcular `computed`.
- Els valors derivats (`computed`) no es desen ni s'accepten del client; els overrides oficials estan protegits.
- L'inventari és la font única de les armes equipades. Els PE són acumulatius i no es gasten en pujar de nivell.
- `sheet_data` és JSONB validat amb Zod (`schemaVersion` 2) i normalitzat des de v1: un camp nou necessita valor per defecte segur, normalització i validació, no una migració.
- Tota escriptura de personatge: transacció amb `SELECT ... FOR UPDATE`, control d'`expectedUpdatedAt` quan s'envia, i `recordCharacterRevisionBatch` + `recordAuditLog` **dins la mateixa transacció**.
- L'historial no es reescriu: restaurar crea una revisió nova. Vincular un convidat a un compte preserva titularitat i autoria, sense membres duplicats.
- Còpia entre campanyes selectiva: mai inventari, PE, progressió, recursos consumits ni historial.
- Tokens d'invitació i sessió: només se'n desa el hash; mai a logs ni auditories.
- Campanyes eliminades: paperera recuperable durant 30 dies.

## Estat

- Fases 1–3, 4A (revisions i auditories) i 4B (historial, restauració i activitat): completades.
- **4C** (infraestructura i biblioteca de manuals PDF) i **4D** (cercador i interfície): pendents. **No començar 4C fins que es demani expressament.**
- Per a 4C: `src/server/storage/storage-provider.ts` només té implementació de disc local i encara no s'usa enlloc; el disc de Vercel no és persistent, cal triar un proveïdor extern.

Actualitza aquesta secció quan es tanqui una fase.
