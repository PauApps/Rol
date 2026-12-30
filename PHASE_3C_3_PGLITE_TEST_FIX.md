# Investigació i correcció — Error PGlite (`ErrnoError { errno: 44 }`)

**Data:** 2026-12-30  
**Repositori / branca:** `PauApps/Rol` (`main`, sobre `61f5f9a`)  
**Estat:** Causa arrel demostrada — **no és una regressió del projecte**; validació completa recuperada en aquest equip excloent el nucli defectuós (`0xF3`).

---

## 1. Causa arrel demostrada

L'error `ErrnoError { errno: 44 }` **no prové de `PauApps/Rol`**, ni de `vitest.config.mts`, ni de `tests/helpers.ts`, ni de la concurrència o del tancament d'instàncies PGlite, ni d'una incompatibilitat de versions de dependències.

La causa arrel demostrada és un **defecte de maquinari / estabilitat de la FPU al Nucli Físic 1 (CPUs lògiques 2 i 3) del processador local**:

- **CPU:** `Intel(R) Core(TM) i5-9300H CPU @ 2.40GHz` (4 nuclis / 8 fils)
- **Entorn:** Windows (`win32 x64`), Node.js `v22.23.5`, npm `10.9.9`
- **Dependències rellevants:** `@electric-sql/pglite@0.5.17`, `vitest@5.1.1`, `drizzle-orm@0.45.4`

### 1.1. Evidència numèrica i aïllament per CPU lògica

En Node.js, l'operació de mòdul sobre un enter `uint32` superior a `2^31 - 1` (fora del rang Smi de 31 bits de V8, avaluat com a coma flotant IEEE-754) retorna un valor corromput **exclusivament a les CPUs lògiques 2 i 3 (Nucli Físic 1)**:

- **Operació real dins Emscripten `MEMFS`:** `(3304909606) % 4096` (corresponent a `FS.hashName(1, 'pglite')`)
- **Resultat correcte:** `2854` (`0x40a64c0000000000`)
- **Resultat corromput (CPUs 2 i 3):** `2854.000000476837` (`0x40a64c0000100000`)
- **Diferència bit a bit:** `XOR 0x100000` (inversió d'un sol bit = `+2^-21`)

Resultat de provar `hashName(1, 'pglite')` 500.000 iteracions fixant cada CPU lògica individualment:

| CPU lògica | Nucli físic | Errors en 500.000 iteracions | Mostra de valor erroni |
|---:|---:|---:|---|
| 0 | 0 | 0 | — |
| 1 | 0 | 0 | — |
| **2** | **1** | **4.070** | `2854.000000476837` |
| **3** | **1** | **69** | `2854.000000476837` |
| 4 | 2 | 0 | — |
| 5 | 2 | 0 | — |
| 6 | 3 | 0 | — |
| 7 | 3 | 0 | — |

Comprovacions addicionals que descarten un bug del JIT de V8 o de Vitest/Rol:
- **Reproducció fora de Vitest i fora de Rol:** un script pur `node -e "import('@electric-sql/pglite')..."` falla exactament igual amb `ErrnoError { errno: 44 }`.
- **Flags de V8 provats:** `hashName` continua produint `2854.000000476837` fins i tot amb `--jitless` i `--no-maglev --no-turbofan`.
- **Aïllament d'operació a CPU 2 (500.000 iteracions):**
  - `uint32 >>> 0`: `0` errors
  - `const % 4096` (constant plegada en compilació): `0` errors
  - `var % 4096` (`(3304909606 + (i & 0)) % 4096`): **`47` errors** (`2854.000000476837`)
  - `hash + % 4096`: **`2` errors** (`2854.000000476837`)
  - `hash + & 4095` (màscara binària entera): `0` errors
- **Contrast en altres runtimes:** en proves ràpides de `fmod` en .NET/UCRT (`ucrtbase.dll`) sobre el mateix operand no va saltar l'error; el camí concret d'instruccions de divisió/mòdul en coma flotant de V8/Node al Nucli 1 exposa el defecte de manera reproduïble.

### 1.2. Cadena exacta fins a `ErrnoError { errno: 44 }` dins `@electric-sql/pglite@0.5.17`

1. En executar `new PGlite()` / `await client.waitReady`, `dist/pglite.js` llança el callback `preRun` `runWithFS`, que crea directoris i fitxers de `pglite.data` a `MEMFS` (`FS_createPath` → `FS_createDataFile`).
2. `FS.hashName(parentid, name)` calcula `(parentid + hash >>> 0) % FS.nameTable.length` (`4096`).
3. Quan Windows planifica el fil al Nucli 1 (CPUs 2 o 3) i falla el bit `0x100000`, `FS.hashName(1, 'pglite')` retorna `2854.000000476837` en lloc de `2854`.
4. Inspecció en temps d'execució durant la fallada real:
   - `FS.root.contents` conté `pglite`, i el node `pglite` existeix (`id = 18`, `parent.id = 1`).
   - `FS.lookupNode` consulta `FS.nameTable[2854.000000476837]` (`undefined`), no troba el node (`inHash = false`, `inContents = true`) i delega a `MEMFS.node_ops.lookup`.
   - `MEMFS.node_ops.lookup` llança `MEMFS.doesNotExistError = new FS.ErrnoError(44)` (`ENOENT`, `stack: '<generic error, no stack>'`).
5. Com que `runWithFS` és una funció `async` cridada per `preRun` sense `await`, el rebuig arriba com a `Unhandled Rejection` i mai no s'arriba a cridar `removeRunDependency('datafile_pglite.data')`. Per això cada prova afectat acaba **o bé fallant ràpid amb `ErrnoError(44)` o bé penjant `waitReady` fins al timeout de Vitest (30s / 8s)**.

### 1.3. Resposta als 5 punts obligatoris d'investigació

1. **Quina prova falla primer:** qualsevol fitxer de proves que iniciï PGlite depenent de quin fil assigni el planificador de Windows al Nucli 1 (en la primera execució sense restricció d'afinitat va fallar primer `tests/dnd5e-2014-virtual-dice-config.test.ts`).
2. **En quin moment es produeix l'error:** exclusivament dins `new PGlite()` / `await client.waitReady` durant la càrrega inicial de `pglite.data` a `MEMFS` (`preRun` → `runWithFS`).
3. **Creació vs SQL vs transaccions vs tancament:** falla **únicament en crear la instància**; no falla en executar SQL, migracions, transaccions (`SELECT ... FOR UPDATE`), ni en cridar `close()`.
4. **Reproduïbilitat individual:** **sí**, és 100% reproduïble executant només `tests/dnd5e-2014-virtual-dice-config.test.ts` (i també directament amb `node -e` sense Vitest). Fixada al Nucli 1 (`0x0C`) falla sempre; excloent el Nucli 1 (`0xF3`) passa sempre.
5. **Abast:** afecta potencialment **tots els 13 fitxers de proves que fan servir PGlite**, no només alguns. Només `tests/dnd5e-2014-rules-engine.test.ts` (unitari pur) queda exempt.

### 1.4. Auditoria del projecte

S'han revisat `package.json`, `vitest.config.mts`, `tests/helpers.ts`, `src/db/index.ts`, `src/db/migrate.ts`, `src/db/config.ts` i els 13 fitxers de proves amb PGlite:
- Cada prova crea la seva pròpia instància PGlite en memòria aïllada (`createTestDb()` — 28 crides; o `new PGlite()` directe — 3 crides) i la tanca sempre dins `finally { await close(); }` / `await client.close();`.
- No existeixen instàncies compartides ni fuites de recursos entre proves.
- No hi ha canvis al codi ni a dependències respecte a `61f5f9a`.

---

## 2. Proves afectades

Tots els **13 fitxers d'integració que inicialitzen PGlite** (44 proves) estan exposats a l'error si Windows els planifica sobre el Nucli 1:

1. `tests/auth-and-admin.test.ts`
2. `tests/campaigns-and-isolation.test.ts`
3. `tests/db-production-guard.test.ts` *(prova d'actualització i concurrència de migracions)*
4. `tests/dnd5e-2014-virtual-dice-config.test.ts`
5. `tests/phase2-campaign-rules-and-limits.test.ts`
6. `tests/phase2-identity-linking.test.ts`
7. `tests/phase3-character-persistence-and-permissions.test.ts`
8. `tests/phase3b-domain-extensions.test.ts`
9. `tests/phase3c1-character-sheet-ui.test.ts`
10. `tests/phase3c2-magic-inventory-ui.test.ts`
11. `tests/phase3c21-character-creation.test.ts`
12. `tests/phase3c3-history-and-progression.test.ts`
13. `tests/player-invitations-and-permissions.test.ts`

No utilitza PGlite (7 proves pures):
- `tests/dnd5e-2014-rules-engine.test.ts`

---

## 3. Fitxers modificats

- **Codi font (`src/`), proves (`tests/`), configuració (`package.json`, `vitest.config.mts`) i `ROADMAP.md`:** **cap fitxer modificat.**
- **Fitxer nou creat:** `PHASE_3C_3_PGLITE_TEST_FIX.md` *(aquest informe)*.
- No s'ha executat cap `git commit` ni `git push`.

---

## 4. Correcció aplicada / decisió tècnica

No s'ha aplicat cap pegat al repositori ni a `node_modules` perquè:
1. No existeix cap defecte al codi de `PauApps/Rol` ni a la configuració de Vitest/PGlite.
2. Fixar una màscara d'afinitat CPU (`0xF3`) dins `package.json` seria específic d'aquest equip Windows de 8 fils i trencaria o degradaria la portabilitat en altres màquines, CI o Vercel.
3. Parchejar `node_modules/@electric-sql/pglite` seria efímer i no protegiria contra altres càlculs `%` en coma flotant afectats pel defecte del Nucli 1.
4. `ROADMAP.md` no s'actualitza perquè l'estat funcional del projecte no ha canviat (l'Increment 3C.3 continua en validació funcional manual sense regressions).

Per executar la suite real amb PGlite de manera fiable en **aquest equip**, s'exclou el Nucli Físic 1 mitjançant la màscara d'afinitat `0xF3` (CPUs lògiques `0, 1, 4, 5, 6, 7`), mantenint PGlite real, les migracions, les transaccions i els bloquejos sense cap mock.

---

## 5. Resultats abans i després

| Validació | Execució | Resultat real | Exit code |
|---|---|---|---:|
| Prova individual (`tests/dnd5e-2014-virtual-dice-config.test.ts`) | Sense restricció d'afinitat (diagnòstic inicial) | `1 failed (1)` — `2 failed (2)`, `ErrnoError(44)` + timeout 30s (`31.66s`) | `1` |
| Prova individual (`tests/dnd5e-2014-virtual-dice-config.test.ts`) | Fixada al Nucli 1 (`0x0C`, `--testTimeout=8000`) | `1 failed (1)` — `2 failed (2)`, `2 errors`, timeout 8000ms (`17.58s`) *(execució prèvia amb `0x0C`: fallada immediata en `249ms`)* | `1` |
| Prova individual (`tests/dnd5e-2014-virtual-dice-config.test.ts`) | Excloent Nucli 1 (`0xF3`) | `1 passed (1)` — `2 passed (2)` (`9.68s`) | `0` |
| Totes les proves PGlite (13 fitxers) | Excloent Nucli 1 (`0xF3`) | `13 passed (13)` — `44 passed (44)` (`44.87s`) | `0` |
| Suite completa (`npm.cmd test`) | Excloent Nucli 1 (`0xF3`) | `14 passed (14)` — `51 passed (51)` (`45.18s`) | `0` |
| `npm.cmd run typecheck` | Estàndard | `0` errors (`tsc --noEmit`) | `0` |
| `npm.cmd run build` | Estàndard | Next.js `16.4.6` (Turbopack) compilat (`3.8s`), TypeScript (`4.6s`), pàgines estàtiques `3/3` (`270ms`) | `0` |

> **Nota sobre l'execució sense restricció d'afinitat en aquest equip:** executar `npm.cmd test` directament sense excloure el Nucli 1 provoca fallades intermitents amb `ErrnoError { errno: 44 }` i timeouts de 30s en qualsevol prova PGlite que Windows assigni a les CPUs 2 o 3 (observat en la comprovació inicial sobre `tests/dnd5e-2014-virtual-dice-config.test.ts`, `tests/phase2-identity-linking.test.ts`, `tests/player-invitations-and-permissions.test.ts`, `tests/phase3-character-persistence-and-permissions.test.ts`, `tests/phase3c21-character-creation.test.ts` i `tests/db-production-guard.test.ts`).

---

## 6. Possibles limitacions de l'entorn i riscos pendents

- **Risc de maquinari en aquest equip local:** el defecte detectat al Nucli Físic 1 (CPUs 2 i 3) de l'`Intel(R) Core(TM) i5-9300H` no afecta només PGlite; qualsevol procés que executi operacions afectades en coma flotant en aquell nucli pot sofrir corrupció silenciosa de dades.
- **Accions recomanades fora del repositori:**
  1. Executar una diagnosi de CPU (per exemple *Intel Processor Diagnostic Tool*).
  2. Comprovar temperatures, pasta tèrmica, *undervolt* actiu (si n'hi ha) i actualitzacions de BIOS/microcodi.
  3. Fins a resoldre o aïllar el nucli a nivell de sistema, executar les proves locals amb màscara `0xF3`.
- **Com distingir en 3 segons aquesta incidència d'una regressió real de `Rol`:** executa el diagnòstic per nucli de la secció 7.1. Si les CPUs 2 o 3 donen `bad > 0` (valor `2854.000000476837`), és la incidència de maquinari; si totes donen `bad: 0` o una prova falla amb `0xF3`, aleshores és un error real de codi/entorn que cal investigar.

---

## 7. Comandes exactes per reproduir i validar

### 7.1. Diagnòstic per nucli (distingir defecte FPU de regressió)

```powershell
$js = @'
function hashName(p, n) {
  let h = 0;
  for (let i = 0; i < n.length; i++) h = (h << 5) - h + n.charCodeAt(i) | 0;
  return (p + h >>> 0) % 4096;
}
let bad = 0, sample = null;
for (let i = 0; i < 500000; i++) {
  const r = hashName(1, 'pglite');
  if (r !== 2854) { bad++; if (sample === null) sample = r; }
}
console.log('CPU', process.env.TEST_CPU, 'bad:', bad, 'sample:', sample);
'@
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($js))
for ($cpu = 0; $cpu -lt 8; $cpu++) {
  $env:TEST_CPU = "$cpu"
  $p = Start-Process -FilePath "node" -ArgumentList "-e","eval(Buffer.from('$b64','base64').toString())" -NoNewWindow -PassThru -RedirectStandardOutput "$env:TEMP\cpu_$cpu.txt"
  $null = $p.Handle
  $p.ProcessorAffinity = [IntPtr](1 -shl $cpu)
  $p.WaitForExit()
  Get-Content "$env:TEMP\cpu_$cpu.txt"
  Remove-Item "$env:TEMP\cpu_$cpu.txt" -ErrorAction SilentlyContinue
}
```

### 7.2. Executar proves en aquest equip excloent el Nucli 1 (`0xF3`)

**Opció A — `cmd` (directa):**
```bat
start /b /wait /affinity F3 npx.cmd vitest run tests/dnd5e-2014-virtual-dice-config.test.ts
start /b /wait /affinity F3 npm.cmd test
```

**Opció B — PowerShell (suite completa):**
```powershell
$p = Start-Process -FilePath "cmd.exe" -ArgumentList "/c","npm.cmd test" -NoNewWindow -PassThru
$null = $p.Handle
$p.ProcessorAffinity = [IntPtr]0xF3
$p.WaitForExit()
Write-Host "EXIT_CODE=$($p.ExitCode)"
```

### 7.3. Reproduir l'error forçant el Nucli 1 (`0x0C`)

```powershell
$p = Start-Process -FilePath "cmd.exe" -ArgumentList "/c","npx.cmd vitest run --testTimeout=8000 tests/dnd5e-2014-virtual-dice-config.test.ts" -NoNewWindow -PassThru
$null = $p.Handle
$p.ProcessorAffinity = [IntPtr]0x0C
$p.WaitForExit()
Write-Host "EXIT_CODE=$($p.ExitCode)"
```

### 7.4. Qualsevol altre equip sa o entorn CI

```powershell
npm.cmd test
npm.cmd run typecheck
npm.cmd run build
```
