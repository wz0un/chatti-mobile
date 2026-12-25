# Próximos pasos operativos (handoff 2026-12-01)

Documento operativo de traspaso basado en `origin/dev` (`3c3c06998ae0f41df8d5d0a82a48cf7510a370ab`) y `origin/master` (`c5610c9f9add5d1cb6a3a645c1ffaf4066b87267`).

> **Reglas vinculantes (`AGENTS.md`):**
> - No commitear ni hacer push directo a `master`; tampoco trabajar directamente sobre `dev` para tareas nuevas.
> - No modificar `App.js`, `src/`, `index.js`, `app.json` ni `eas.json` sin aprobación explícita de Staff y rama dedicada.
> - Nada se marca como **DONE** ni se cierra en GitHub/Trello sin ambos sign-offs: **QA** + **CTO/Staff**.

---

## 1. Prioridad 1 — Desbloquear y resolver el conflicto de PR #68

- **PR:** [#68](https://github.com/wz0un/chatti-mobile/pull/68) (`docs/mobile16-traceability-postmerge` → `dev`)
- **Head actual en `origin`:** `b88c13ff398aa8b958602249052bc2a9def4aa72` (toca únicamente 5 archivos documentales).
- **Estado actual:**
  - Checks de Cloudflare en verde sobre `b88c13ff`: `Workers Builds: chatti-workers` (`0119168f-a05a-49bd-b3eb-67075a80f266`) y `Workers Builds: chatti-web` (`095ec0af-beb5-4bc1-ae51-a2c5778f4593`).
  - Dos revisiones CTO independientes emitieron **PASS** documental sobre `b88c13ff` (OpenCode Beam Free y OpenCode Big Pickle). Big Pickle dejó 3 observaciones menores no bloqueantes: encabezados duplicados en `.mece/WAVE-3.md` y `.mece/cells/MOBILE-16-RECONNECT/TASK.md`, una línea en presente en `.mece/WAVE-3.md:80` ya superada, y referencias cruzadas apuntando a `§15.13`/`§11.5` en lugar de `§15.14`/`§11.6`.
  - **Bloqueo actual:** GitHub marca el PR como `conflicting` (`behindBy: 2`) porque `origin/dev` recibió después `446770d` (Dependabot) y `3c3c069` (`SECURITY-REVIEW.md` + punto `8. Security review (2026-11-23)` en `docs/STATUS.md`).

### Instrucciones exactas

1. Usar un checkout limpio de `docs/mobile16-traceability-postmerge` (por ejemplo `/home/mohsine/.codex/worktrees/a7b8/chatti-mobile-docs`, que actualmente está en `6bd7113`, 2 commits detrás de `origin`) y sincronizarlo sin reescribir historia:
   ```bash
   git fetch origin
   git checkout docs/mobile16-traceability-postmerge
   git pull --ff-only origin docs/mobile16-traceability-postmerge
   git merge origin/dev
   ```
   *(No usar `git rebase` ni `git push --force` sobre historia publicada, según `AGENTS.md`.)*
2. Resolver el conflicto en `docs/STATUS.md` conservando **ambos** cambios:
   - La reconciliación completa de `#16` y los builds de Cloudflare de `PR #68`.
   - El punto `8. Security review (2026-11-23)` introducido por `3c3c069`.
   - Actualizar el punto `7. Ramas` para reflejar `origin/dev` en `3c3c069`, `PR #68` abierto y `PR #63` abierto.
3. *(Opcional)* Limpiar las 3 observaciones no bloqueantes señaladas por Big Pickle si Staff prefiere cerrarlas en el mismo merge; si se modifican los documentos, registrar el nuevo commit.
4. Verificar `git diff --check`, hacer `git push origin docs/mobile16-traceability-postmerge`, pasar revisión CTO documental del merge commit y fusionar **PR #68** en `dev`.
5. **No** cerrar `#16` ni promover `dev` → `master` al fusionar PR #68 (es solo reconciliación documental).

---

## 2. Prioridad 2 — Decisión Staff y desbloqueo de QA móvil para #16

- **Issue:** [#16](https://github.com/wz0un/chatti-mobile/issues/16) — sigue **OPEN / IN PROGRESS** (`NO-GO` para promoción a `master`).
- **Código:** el fix está fusionado en `dev` ([PR #66](https://github.com/wz0un/chatti-mobile/pull/66), commit `5a0e1ae57377a7fde1945f3252efc3b4391c4184`), pero **no** está en `master` (`c5610c9`).
- **Alcance de la evidencia existente:**
  - El **PASS** funcional histórico de QA (run ordinal 7) aplica únicamente a estos hashes exactos: fuente `ddbc8af979ce94491d80297e5d0024dbda98c9307f1406bc93d0b22d58b4c457`, diff `4d1df4f339f60f11ed8dc3d43dd578c0fc01814840127a711ff2a23c7a716986` y APK `2868e8cbaeb4b89288d1dc2577509f6044d5a69a0e32f89087c577cd29907c74`.
  - El retest móvil sigue **BLOCKED** (comprobado el `2026-12-01` vía `device_list`: sin Android SDK / `ANDROID_HOME`, sin simuladores iOS y sin dispositivos conectados).

### Instrucciones exactas

1. **Decisión de Staff (elegir una vía):**
   - **Vía A (retest móvil):** configurar `ANDROID_HOME` / Android SDK (o conectar un dispositivo/emulador disponible en Device Hub), ejecutar un nuevo QA funcional de `#16` contra `dev` (`>= 5a0e1ae`), documentar evidencia/hashes nuevos y recabar ambos sign-offs (**QA** + **CTO/Staff**).
   - **Vía B (aceptación explícita del histórico):** Staff documenta formalmente si el PASS histórico (ordinal 7) junto con la revisión técnica CTO es suficiente como puerta de cierre para `#16`.
2. **Actualizar Trello:** sincronizar la tarjeta `tOgvZhsN` (`[MOBILE-P0-16]`) con el estado de `b88c13ff` y la decisión tomada desde una sesión con acceso a Trello (las sesiones recientes no tuvieron herramienta de Trello disponible).
3. Solo cuando existan **QA + CTO/Staff sign-offs**, cerrar `#16` y evaluar promoción `dev` → `master` vía PR revisado.

---

## 3. Prioridad 3 — Remediar los 4 hallazgos HIGH de `SECURITY-REVIEW.md`

`origin/dev` (`3c3c069`) incorporó `SECURITY-REVIEW.md` (fecha `2026-11-23`) con **4 vulnerabilidades HIGH de autorización** pendientes de implementación en `backend/`:

| # | Archivo | Línea | Hallazgo |
|---|---|---|---|
| 1 | `backend/src/index.js` | `630` | Eliminación de cuenta usa `userId` enviado por el cliente sin verificación de identidad o contraseña |
| 2 | `backend/src/index.js` | `264` | Salas privadas/con contraseña no se validan antes de unirse o leer datos |
| 3 | `backend/src/DirectMessage.js` | `82` | Conversaciones DM sin autorización de participantes en HTTP, intercambio de claves y WebSocket |
| 4 | `backend/src/index.js` | `830` | Registro y eliminación de push tokens usan identidades de cliente sin autenticación |

*(Nota: `SECURITY-REVIEW.md` menciona `bugfix/security-patches` para el parche de dependencias `446770d` ya integrado en `dev`; los 4 hallazgos de autorización siguen abiertos).*

### Instrucciones exactas

1. Crear una rama `bugfix/security-authz` (o una rama por bloque) desde `dev`.
2. Implementar las 4 remediaciones recomendadas en `SECURITY-REVIEW.md`, verificando compatibilidad con `web/` y el cliente móvil (el contrato compartido no debe romper `web/` ni `qa:regression`).
3. Ejecutar la suite de backend (`pnpm --dir backend test` / `pnpm test` en `backend/`) y las pruebas de regresión de `web/` afectadas.
4. Abrir PR hacia `dev`, completar **QA** + **CTO/Staff** sign-offs y actualizar `docs/STATUS.md` y `SECURITY-REVIEW.md` antes de marcar como corregido o desplegar `chatti-workers`.
5. Revisar también [PR #63](https://github.com/wz0un/chatti-mobile/pull/63) (Dependabot hacia `master`, con checks en fallo; `446770d` ya está aplicado en `dev`) para decidir si se cierra como supersedido por la futura promoción `dev` → `master`.

---

## 4. Prioridad 4 — Secuencia móvil P0 (`#15` → `#14`)

Existe `STAFF-APPROVAL` previa en `.mece/cells/MOBILE-P0-PLAN/TASK.md` para `#14`–`#16`, manteniendo ejecución **estrictamente secuencial** (`.mece/WAVE-3.md`):

- **No ejecutar `#15` y `#14` en paralelo:** `#16` y `#15` tocan `src/services/ChatService.js`; `#15` y `#14` tocan `src/services/ChatHistoryService.js`.
- **Paso siguiente móvil (cuando Staff dé luz verde tras el gate de `#16`):**
  1. Abrir rama dedicada `bugfix/mobile-15-room-history` desde `dev` (que ya contiene `5a0e1ae` de `#16`).
  2. Implementar y validar `#15` (`[P0] Corregir persistencia de historial de salas y evento saved_history`) con pruebas unitarias + QA móvil + CTO/Staff antes de abrir `#14`.
  3. Solo tras cerrar el gate de `#15`, abrir `bugfix/mobile-14-local-crypto` desde `dev` para `#14` (`[P0] Sustituir cifrado XOR de historial local por cifrado autenticado`, manteniendo intacto el cifrado DM E2E en `src/services/EncryptionService.js`).

---

## 5. Prioridad 5 — Pendientes de Wave 2 / producción (`docs/STATUS.md`)

1. **Task 22 Web Push (`#45`):** ejecutar la prueba manual de entrega en navegador real contra producción (`sw-2` live) siguiendo `docs/QA-PR27-TASK22.md` §9.6 + sign-off de Staff/CTO.
2. **Purga en KV de producción (Staff):** eliminar las **45 cuentas `bug01qa_*`** del probe pre-despliegue.
3. **Contrato de `history` en DM WebSocket (decisión Staff):** definir si el backend debe emitir `history` al `join` (recomendación `(a)` de `BE-AUTH-CLOSE`); no duplicar eventos sin cerrar el contrato porque el móvil no deduplica.
4. **Staging (`chatti-web-staging`):** redesplegar si se necesita staging funcional para Web Push (`BUG-NEW-02`: `/sw.js` devuelve HTML).

---

## 6. Higiene de worktrees locales (no descartar sin revisar)

En la máquina local quedaron varios worktrees de sesiones previas de `#16`:

- `/home/mohsine/Proyectos/chatti-mobile` (rama `bugfix/mobile-16-session-reconnect` sobre `dd3d72c`): contiene cambios locales de un **borrador antiguo y superado** de `src/services/ChatService.js` (anterior a los fixes F1–F4 que ya se fusionaron en `dev` vía `5a0e1ae`) y archivos `.mece/` sin trackear. **No commitear ni fusionar este borrador sobre `dev`.** Cuando Staff confirme que no hace falta rescatar nada, limpiar o mover a respaldo fuera del árbol activo.
- `/home/mohsine/.codex/worktrees/89b3/chatti-mobile` (rama `bugfix/mobile-16-session-reconnect-android-qa`, `d393477`): cambios locales en `.mece/cells/MOBILE-16-RECONNECT/REPORT.md` y `.mece/cells/QA-MOBILE-16-RECONNECT/REPORT.md` ya reconciliados hacia PR #68.
- `/home/mohsine/.codex/worktrees/a7b8/chatti-mobile` (`HEAD` detached en `d393477`): cambios locales en `.mece/cells/QA-MOBILE-16-RECONNECT/REPORT.md`.
- `/home/mohsine/.codex/worktrees/a7b8/chatti-mobile-docs` (rama `docs/mobile16-traceability-postmerge`, `6bd7113`): árbol limpio, 2 commits detrás de `origin/docs/mobile16-traceability-postmerge` (`b88c13f`); apto para hacer `git pull --ff-only` y resolver el conflicto de PR #68.
