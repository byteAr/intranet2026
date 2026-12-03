# intranet2026 — Contexto Claude

Plataforma intranet institucional: chat, incidencias, reservas, correo, MTO, push, admin.

---

## ⚠️ REGLA OBLIGATORIA — Idioma

**Responder SIEMPRE en castellano.** El usuario solo entiende castellano: todas las respuestas, los avisos cortos entre pasos y el resumen final, también después de una tarea larga o de un resumen de contexto. Nunca en inglés.

---

## ⚠️ REGLA OBLIGATORIA — Workflow tras cada cambio

**SIEMPRE** al terminar cualquier edición de código:
1. `git add` + `git commit` + `git push origin <rama-actual>`
2. Dar comandos exactos para aplicar en el servidor remoto

**No hay Docker local. Todo corre en el servidor Debian `10.98.40.24`.**

```bash
ssh usuario@10.98.40.24
cd /usr/local/proyectos/intranet2026
git pull origin <rama>
# cambios backend (pase sin corte: levanta el nuevo al lado, espera /api/health y apaga el viejo):
scripts/rollout.sh backend -f docker-compose.yml -f docker-compose.prod.yml
# cambios frontend (sin reiniciar nginx: copia los archivos y, si cambió nginx.conf, "nginx -s reload"):
scripts/rollout-frontend.sh -f docker-compose.yml -f docker-compose.prod.yml
# solo si cambió el contenedor del frontend en el compose (puertos, volúmenes): corte breve.
# --no-deps es obligatorio: sin él, compose también reinicia el backend.
# docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build --no-deps frontend
```

### Pase sin corte (`scripts/rollout.sh`)
- El backend no tiene `container_name` ni puertos publicados en prod/staging: durante el pase conviven dos copias. nginx (servicio `frontend`) lo busca por nombre en el DNS de Docker en cada pedido (`resolver 127.0.0.11`) y, si una copia no responde, prueba la otra.
- El puerto 3000 del servidor (mail-bridge → `10.98.40.24:3000`) y `127.0.0.1:3001` (scripts) los publica ahora el `frontend`: un `server { listen 3000; }` de `nginx.conf` que reenvía todo al backend.
- Si la versión nueva no queda sana (`/api/health`: arrancó y llega a la base), el script la borra y la vieja sigue atendiendo.
- Los contenedores del backend se llaman `intranet2026-backend-N` (cambia N en cada pase): para logs, `docker compose -f docker-compose.yml -f docker-compose.prod.yml logs backend`.
- La copia nueva se crea con el compose y el `.env` actuales, así que el rollout también aplica cambios de variables. `nginx.conf` va con el frontend.
- Frontend (`scripts/rollout-frontend.sh`): copia los archivos nuevos al nginx que está corriendo sin borrar los viejos (las pestañas abiertas siguen encontrando sus chunks) e `index.html`/`ngsw.json` al final; `nginx.conf` con `nginx -t` + `nginx -s reload`. No corta conexiones.
- Los navegadores se actualizan solos (`AppVersionService`): detectan el ETag nuevo de `index.html` y recargan en un momento seguro (pestaña en segundo plano, cambio de sección, 3 min sin actividad), activando antes la versión nueva del service worker. Nunca con trabajo en curso: cada pantalla lo declara con `holdWhile()` (MTO, incidencia, reserva, parte, subida, PST) y tampoco si hay foco en un campo con texto. Solo tras 1 h sin momento seguro aparece un aviso con botón. Desde la 1.8.6 también **quien abre la intranet de cero con una copia vieja** (el service worker la sirve y baja la nueva por detrás; el ETag del servidor ya es el nuevo, así que la comparación no lo veía): `vigilarServiceWorker()` escucha `VERSION_READY`/`checkForUpdate()` y la recarga se aplica en el primer momento seguro, también en la pantalla de inicio de sesión (vacía: al instante; escribiendo: al tocar Ingresar). `AppVersionService.iniciar()` se llama desde `app.ts` (la raíz), no solo desde el layout. El aviso viejo `VersionCheckService` (franja azul "Hay una nueva versión", sondeaba `/version.json`) se quitó el 13/10/2026; `version.json` se sigue generando en el Dockerfile porque lo copia `rollout-frontend.sh`.

---

## Stack e infraestructura

- **Backend**: NestJS 11, puerto 3000 (prod: `127.0.0.1:3001`, solo interno, prefix `/api`)
- **Frontend**: Angular 20 standalone, puerto 4200 (prod: `8280` externo)
- **DB**: PostgreSQL 16, TypeORM (`synchronize=true` salvo con `NODE_ENV=production`; ⚠️ producción corre con `NODE_ENV=development`, así que sincroniza el esquema solo). Log SQL: solo errores, avisos y consultas > 2 s; todas con `DB_LOG_QUERIES=true`.
- **Auth**: AD/LDAP, dominio `iugnad.lan`, **dos controladores de dominio** (13/10/2026): `10.98.40.1` (primario) y `10.98.40.10` (secundario); hasta el 06/10/2026 era `10.98.40.22`. Se configuran en el `.env` de la VM, separados por coma y en orden de preferencia: `LDAP_URL=ldap://10.98.40.1:389,ldap://10.98.40.10:389` (backend: login, reseteo de contraseña, búsqueda de usuarios) y, si está, `AD_HOST=10.98.40.1,10.98.40.10` (ad-bridge: alta de usuarios, grupos, limpieza); sin `AD_HOST` se usa el valor por defecto de `docker-compose.yml` (ya trae los dos). ⚠️ El backend de **staging** lee `.env.staging` (`env_file` de `docker-compose.staging.yml`), no `.env`; producción, `.env`.
  - **Respaldo** (`LdapServersService`, `common/ldap-servers.service.ts`): cada 30 s prueba el puerto de cada uno y `urls()` da primero los que responden; ldapjs prueba la lista en orden (4 s por controlador). Si el primario no responde se usa el secundario y viceversa; cuando vuelve, de nuevo el primario. En el log: "El controlador de dominio X no responde" / "volvió a responder". El ad-bridge hace lo mismo (`get_ldap_connection()` y `net rpc password` prueban el siguiente si no hay conexión; los errores de contraseña no se reintentan).
  - ⚠️ La libreta de MTO (`10.201.0.7`, `LdapRecipientsService`, mail-bridge) es otra cosa: no usa esto.
- **Real-time**: Socket.IO — namespaces: `/chat`, `/incidents`, `/reservations`, `/mail`, `/draft-mail`
- **Deploy**: Docker Compose en `10.98.40.24`, path `/usr/local/proyectos/intranet2026`
- **PC dev**: Windows 10, Docker Engine corre en WSL (Ubuntu). Levantar con `docker compose` desde WSL.
- **Repo**: GitHub `byteAr/intranet2026`, rama principal `main`

---

## Decisiones arquitectónicas no obvias

### Auth y roles
- JWT payload: `{ id, username, roles }`, 8h. Frontend guarda en localStorage.
- Roles extraídos del `memberOf` del AD (CN de los grupos AD).
- `JwtAuthGuard` global; rutas públicas con `@Public()`.
- Rol legado `AYUDANTIA` mapea a `AYUDANTIADIREDTOS`.
- En el AD los grupos son `AYUDANTIA DIREDTOS` / `AYUDANTIA RECTORADO` (con espacio); Reservas usa los nombres juntos. El login agrega el alias (`ROLE_ALIASES` en `auth.service.ts`). Los tres grupos de ayudantía son categoría `especial`; los nombres juntos, `oculto` (no existen en el AD).
- ⚠️ **Correo repetido en el AD** (15/10/2026): `users.email` es único. A varios usuarios les pusieron en el AD el correo compartido de Ayudantía (`aytia-diredtos@iugna.edu.ar`): el primero que entraba se lo quedaba y los demás, con la contraseña bien (`AUTH_OK`), recibían un 500 al guardar sus datos (`duplicate key … UQ_97672ac88f789774dd47f7c8be3`) y la pantalla decía "No se pudo conectar". `UsersService.upsert()` ahora conserva el correo anterior si el nuevo ya es de otro (log: "El correo X que el AD tiene para Y ya es de Z") y busca el usuario sin distinguir mayúsculas. Ojo: Archivos compartidos usa el correo `@iugna.edu.ar` como cuenta de Google del usuario (Mis archivos, permisos): un correo compartido en el campo "Correo" del AD hace que esa persona opere como la cuenta compartida. Lo correcto es no poner el buzón compartido en el campo "Correo" de las personas.
- **Motivo del rechazo** (1.8.10, 15/10/2026): passport-ldapauth no lo pasa en `err` sino en `info.message`, con su texto en inglés. `LdapAuthGuard.getAuthenticateOptions()` le pide los códigos "data NNN" del AD (52e contraseña incorrecta, 525 no existe, 532 vencida, 533 deshabilitado, 701 cuenta vencida, 773 debe cambiarla, 775 bloqueado) y `AD_REASONS` los traduce: el log dice `[AUTH_FAIL] … reason=account_locked ad=775` y la pantalla de inicio muestra ese mensaje (antes mostraba siempre "Credenciales incorrectas", incluso el aviso del 773, que nunca llegó a verse). Un error del servidor del dominio (no responde, rechaza la cuenta de servicio) da 503 y `reason=ldap_error detail=…`.
  - Diagnóstico de los controladores sin mostrar contraseñas: `docker compose … exec -T backend node - <usuario> < scripts/diag-controladores.js` (cuenta de servicio y estado del usuario en cada DC: bloqueo, intentos fallidos, último cambio de contraseña). ⚠️ El AD **no** suma intentos fallidos si se escribe una de las 2 contraseñas anteriores: `intentosFallidos=0` con rechazos = está usando la contraseña vieja.
- Sockets: el JWT se verifica solo en el handshake → `scheduleSocketExpiry()` (`socket-token.util.ts`) los corta al vencer. El frontend detecta el corte (`io server disconnect`) en `/announcements` y va al login.
- Inactividad: `SESSION_IDLE_MINUTES` (default 30, vía `GET /api/auth/session-config`; en producción 480 = 8 h desde el 06/10/2026). Igual la sesión dura como mucho lo que el JWT (`JWT_EXPIRES_IN`, 8 h desde el login): no hay renovación. `IdleTimeoutService` avisa 15 s antes (anillo en `main-layout`) y hace logout. Última actividad en `localStorage` `pac_last_activity`, compartida entre pestañas; al reabrir el navegador pasado el límite, cierra aunque la cookie siga viva.
- AD Bridge interno (`http://ad-bridge:3002`) para ops de AD; Kerberos/GSSAPI; `svc-pac` debe ser Domain Admin.

### ldapjs 3.x — CRÍTICO
`entry.object` es `undefined`. Usar:
```js
const obj = {};
entry.pojo.attributes.forEach(a => obj[a.type] = a.values?.[0] ?? '');
```
Afecta: `ldap-search.service.ts`, `password-reset.service.ts`.

### Angular 20
- Componente raíz: `app.ts` (NO `app.component.ts`).
- Standalone components, sin NgModules.
- Tailwind CSS **3.4** (`tailwind.config.js` + directivas `@tailwind` en `styles.scss`; `@tailwindcss/postcss` v4 está instalado pero no se usa). Sin consultas de contenedor (`@container`, `@lg:`): escribirlas en CSS del componente.
- Indicador de carga estándar: `<app-comet-spinner>` (`shared/comet-spinner`), no `animate-spin`.
- **Modo oscuro** (`darkMode: 'class'`, 1.7.13): todo sale de `styles.scss`, que traduce las clases claras (`bg-white`, `text-gray-500`…) y las `dark:…-zinc-*` a una paleta de variables (`--d-page`/`--d-sunken`/`--d-surface`/`--d-raised*` para fondos, `--d-text-1…5` blancos, `--d-line*`). En CSS propio de un componente: `:host-context(.dark) .x { color: var(--d-text-2) }`, nunca un gris fijo. ⚠️ Las reglas `[style*="background:#fff"]` oscurecen cualquier estilo en línea que contenga ese texto (también `#ffff00`): para algo que debe quedar blanco o amarillo (hoja de un documento, resaltado) usar `background-color:` o una clase.
- Logos (`public/assets/images/diredtosintranetlogo*.png`): fondo transparente; el claro para tema claro, el oscuro (texto blanco) para tema oscuro.
- Versión visible: `APP_VERSION` en `frontend/src/app/app-version.ts`. Subirla en cada pase a producción con cambios visibles.

### Límites de archivo
- Avatar: 6MB (base64 en DB, servido en `/api/users/:id/avatar` — público)
- Chat adjuntos: 50MB (JPG, PNG, GIF, WebP, PDF, DOCX, XLS, y desde la 1.7.8 TXT y RAR — estos dos también por la extensión, porque Chrome en Windows manda los .rar sin tipo; el .rar se descarga directo, sin vista previa); hasta 10 en un mismo mensaje (1.5.4): se suben con `/api/chat/upload` y van juntos en `messages.attachments` (jsonb). El primero también en `attachmentUrl/Name/…`, que leen la lista de conversaciones y los mensajes viejos. El gateway solo acepta URLs `/api/chat/files/<uuid>` (`sanitizeChatAttachments`). Desde la 1.8.16 también se **arrastran y sueltan** sobre la conversación abierta (`onThreadDrop` → `addFiles()`, las mismas validaciones del clip; las carpetas se ignoran). En la burbuja (1.7.14) van en grilla, imágenes hasta 3 por fila y documentos (tarjeta con `app-file-icon`) hasta 2, con columnas `minmax(0, ancho)`: la burbuja mide lo que ocupan y nunca pasa del 70 %.
- Incidencias: 10MB (solo imágenes)
- Draft MTO — frontend: 5MB/archivo; backend multer: 20MB
- ⚠️ Adjuntos de draft-mail siempre vía blob+JWT (`responseType:'blob'`) — nunca `<a href>` directo (retorna 401)

---

## Módulo Mail — gotchas críticos

### Modo bridge vs IMAP directo
- Si `MAIL_BRIDGE_URL` está seteado → IMAP poller interno se deshabilita automáticamente.
- ⚠️ `MAIL_SMTP_FROM` es obligatorio en modo bridge — si está vacío, Postfix rechaza con `MAIL FROM:<>`.
- `docker compose restart` NO recarga `.env` → usar `docker compose up -d <servicio>`.
- nodemailer necesita `tls: { rejectUnauthorized: false }` para `smtp.mto.gna` (cert autofirmado).

### Clasificación de carpetas (prioridad)
```
FROM=DIREDTOS@MTO.GNA → TX
TO/CC=REDGEN@MTO.GNA  → REDGEN
TO=DIREDTOS@MTO.GNA   → EJECUTIVOS
TO=REDINSTITUTOS@MTO.GNA → EJECUTIVOS  (grupos de EXECUTIVE_GROUPS, solo en el Para)
CC=DIREDTOS@MTO.GNA   → INFORMATIVOS  (fallback también)
```
`EXECUTIVE_GROUPS` (`mail-parser.service.ts`, 09/10/2026): grupos de la libreta que incluyen a DIREDTOS. Al cambiar la lista, `reclassifyExecutiveGroups()` pasa a Ejecutivos los Informativos guardados que los traen en el Para (una vez por lista, marca `app_markers` `emails.executiveGroups`).

### mailCode — regex
`/\b([A-ZÁÉÍÓÚÑ]{2,5})[ \t]*(\d{1,4})[ \t]*\/[ \t]*(\d{2})\b/g`
- Primer código en los primeros ~150 chars del body → `mailCode` (null si empieza con "NOTA" u otro texto).
- Resto de códigos → `EmailReference[]`. Desde el 09/10/2026 también los **mal escritos** (`findCodeMentions`, `mail-code.util.ts`; ⚠️ copia idéntica en `frontend/src/app/features/mail/mail-code.ts`, que usa la pantalla para pintarlos verde/rojo): sin `/AA` con grupo fecha-hora (`SDQ 446 (07OCT26)` → año de la fecha), año de 4 cifras (`/2026`) y `MTO SDQ 446` sin año (candidatos año del MTO y anterior; se guarda el que existe). Palabras que nunca son prefijo: `NOT_A_PREFIX`. Lo ya guardado se completó con una pasada única que solo agrega (`addInferredReferences`, marca `emails.refs`).
- Formato normalizado: `PREFIX NUM/YY` (ej: `DE 130/19`).
- ⚠️ **Espacios raros** (13/10/2026): Outlook mete a veces un espacio duro (U+00A0) entre el prefijo y el número ("EFA 3329/26"); la regex solo aceptaba espacio y tab, así que el código no se reconocía y el MTO tomaba como propio el siguiente que citaba (EFA 3329/26 quedó como HD 696/26). `normalizeSpaces()` (`mail-code.util.ts`) los pasa a espacio común en `extractCodes` y `findCodeMentions` (uno por uno: no cambia las posiciones). Reparación única de lo guardado (`repairMailCodeSpaces`, marca `emails.mailcode` = `spaces:v1`): recalcula el código de los que tienen un espacio raro en los primeros 200 caracteres y, si cambia, corrige el código y las referencias que salen y llegan; el log lista cada corrección.

### Búsqueda full-text
- `search_vector` mantenido por trigger. Pesos: mailCode y asunto `A`, parte local del remitente `B`, cuerpo `D`.
- Config `es_unaccent` (= `simple` + `unaccent`): ignora tildes, sin stopwords — la `spanish` descartaba "ES", "DE", "AL" de los códigos. Si no se puede crear la extensión, cae a `simple`.
- Consulta: `websearch_to_tsquery` + `:*` en cada término (prefijo). Texto, mailCode (trigramas) y adjuntos (trigramas) se unen con `UNION`, no con `OR`.
- **Una sola palabra sin números** (1.7.5, `unitListing()`): si es el prefijo de algún código (2-5 letras: `SNF` → `"mailCode" LIKE 'SNF %'`) o el nombre de una casilla que mandó MTO (`DIRTICOM` → `upper(split_part("fromAddress",'@',1))`, índice `idx_emails_from_local` creado CONCURRENTLY), trae **todos los de eso, del más reciente al más antiguo** (si es las dos cosas, ambas); la respuesta lleva `listing` y la lista lo dice arriba. Si no es ninguna, búsqueda de texto normal.
- Orden: **con números** (`SNF 3411/26`, `2603`) mailCode exacto > `ts_rank_cd` > fecha; **sin números** (texto), por fecha, más reciente primero (1.7.5). Fragmento resaltado con `ts_headline` (marcadores U+0002/U+0003, el frontend escapa y los convierte en `<mark>`).
- ⚠️ El estado de lectura se carga aparte, sin JOIN: con JOIN + skip/take TypeORM pagina con DISTINCT y **descarta el ORDER BY**.
- Migración única en segundo plano (repara caracteres + reindexa ~300k correos, unos 5 min). La marca está en la tabla `app_markers` (`key='emails.fts'`, `value='fts:v3:<config>'`). Para forzar otra: `DELETE FROM app_markers WHERE key = 'emails.fts'` y reiniciar el backend. ⚠️ No usar el comentario de la tabla: la sincronización de TypeORM lo borra en cada arranque (así estuvo hasta el 05/10/2026 y se reindexaba siempre).

### Texto de los correos
Outlook declara `iso-8859-1` pero manda `windows-1252`: los bytes 0x80-0x9F (comillas “ ”, raya –, …) quedan como controles C1 y se ven como □. `normalizeMailText()` (`mail-text.util.ts`) los convierte al ingresar, en bridge, IMAP y PST. Además (08/10/2026):
- **Quoted-printable sin decodificar** (`decodeQpResidue`): el aviso de confidencialidad que agrega el servidor llega codificado sin declararlo ("electr=F3nico"). Si hay al menos dos bytes altos `=[89A-F][0-9A-F]`, cada tira se decodifica como UTF-8 si lo es y si no como windows-1252; un `=E1` suelto no se toca.
- **"�" (U+FFFD)** (`replaceLostSpaces`): eran espacios duros de Outlook (0xA0) en correos que decían ser UTF-8 (alinean "FDO:", "BT:", "TX:"). Se vuelven espacio, salvo pegados después de una letra ("est�"): ahí faltaba una letra con tilde y se deja.
- Reparación única de lo ya guardado en segundo plano al arrancar (`repairEncodingResidue`, marca `app_markers` `emails.encoding` = `qp-fffd:v1`); el trigger reindexa cada correo reparado.

### winmail.dat (TNEF) — adjuntos dentro de un paquete
Si el remitente manda desde Outlook en "Texto enriquecido", los adjuntos no viajan sueltos: van todos dentro de un `winmail.dat` (`application/ms-tnef`). Outlook lo abre solo; la intranet mostraba el paquete y los archivos (muchas veces encriptados `.~00`) no se veían (159 MTO del 31/03 al 08/10/2026). `tnef.util.ts` (`parseTnef`/`expandTnef`, lector propio: firma 0x223E9F78, atributos de nivel 2 `attAttachRendData`/`attAttachTitle`/`attAttachData` y nombre largo de las propiedades MAPI) los saca: al ingresar (`MailIngestService`) se guardan los archivos de adentro. Si el paquete solo trae el formato del texto o **objetos pegados** (OLE, `PR_ATTACH_METHOD` = 6: el escudo de Gendarmería), el `winmail.dat` **no se muestra** (no hay nada para descargar y confundía); si trae algún adjunto que no se supo leer, se conserva junto a lo que sí salió (`inspectTnef().unreadable`). Reparación única de lo guardado (`repairTnefAttachments`, marca `emails.tnef` = `tnef:v2`, `pg_try_advisory_lock`): crea los adjuntos nuevos y quita el `winmail.dat` de la lista (el archivo queda en el disco). Resultado del 08/10/2026: 128 paquetes con 213 archivos; 15 solo con el escudo y 16 solo con formato. La hace **producción**: staging tiene los adjuntos de solo lectura y la saltea.

### Solo los adjuntos propios del MTO (13/10/2026)
Lo que va dentro del cuerpo **no** es un adjunto y no se guarda: `isBodyPart()` en `mail-bridge/imap-poller.js` (copia en `outlook-drawing.util.ts` para el lector IMAP interno: tocar las dos). Es parte del cuerpo si mailparser la marca `related` (está en multipart/related junto al HTML: imágenes incrustadas, `image001.emz`, logos de firma), si tiene Content-ID y disposición inline, o si es imagen inline o con Content-ID. Los adjuntos agregados al crear el MTO (multipart/mixed, "attachment") pasan siempre, aunque traigan Content-ID (Outlook se lo pone). El log del bridge anota "parte(s) del cuerpo omitidas como adjunto". ⚠️ El bridge se actualiza desde `feature/mail-bridge` (ver Mail Bridge).

### Dibujos de Outlook (`image001.emz`)
Outlook manda dentro del correo metarchivos comprimidos (`image001.emz`, `.wmz`) para dibujar el cuerpo (líneas, logos). No son adjuntos, pero llegan con un tipo que no es `image/` y el filtro de incrustadas del mail-bridge los dejaba pasar: la intranet los mostraba en MTO sin adjuntos (FGI 2757/26). `isOutlookDrawing()` (`outlook-drawing.util.ts`, solo el nombre exacto `imageNNN.emz/wmz`) los descarta al ingresar (bridge/IMAP y PST). Limpieza de lo guardado en cada arranque (`removeOutlookDrawings`, una consulta; sin marca para que también limpie lo que guardó un backend viejo mientras se probaba en staging): borra las filas de `attachments`; el archivo queda en el disco.

### Importar PST (TICOM, `pst-import.service.ts`, `pst-admin.component.ts`)
- **Subir no es importar**: la barra al 100 % y "subido" solo dejan el archivo en `/app/storage/pst`; los MTO entran recién al tocar **Importar** en su fila (27/10/2026: `backup2018.pst` estaba subido y nunca se importó; el "Completado" que se veía era el del reproceso). Desde la 1.8.20 cada archivo muestra su estado (Sin importar / Importando / Importado el … · N nuevos / Falló → Reintentar / Subida incompleta si pesa 0 B) y el recién subido queda marcado en amarillo.
- **Subida cortada** (1.8.22, 18/11/2026): `2019.pst` llegó con 8,19 de 8,84 GB (la subida se cortó y lo recibido quedaba con el nombre final) y la pantalla dejaba importarlo: fallaba con `findBtreeItem Unable to find node: 97` (Outlook guarda los índices al final). Ahora se sube como `<nombre>.pst.part-<hora>` y se renombra recién al terminar; las `.part` que llevan 15 min sin crecer se borran al listar. `checkPstFile()` (`pst-file-check.util.ts`) compara el tamaño que dice la cabecera (`ibFileEof`) con el real: la subida lo rechaza si está cortado (ya estaba así en la PC), la lista lo marca "Subida incompleta: faltan N" sin botón Importar e importar lo rechaza. El error del lector se traduce (`explainPstError`).
- **Disco lleno** (1.8.23, 19/11/2026): el disco de la VM llegó al 100 % (1,9 GB libres: 84 GB de PST ya importados + ~60 GB de imágenes y caché de Docker de los pases) y la subida de `2019.pst` se cortaba con "Error al subir el archivo". Ahora el panel muestra el espacio libre (`GET …/pst/space`), la pantalla y `PstUploadSpaceGuard` (por `Content-Length`, 507) rechazan antes de empezar lo que no entra dejando 5 GB de margen (`common/disk-space.util.ts`), cada fila tiene un tacho para **borrar el PST del servidor** (`DELETE …/pst/files/:filename`, no mientras se importa; el historial queda) y un fallo anterior a la última subida del archivo ya no se muestra como "Falló" (`logFor`).
- La importación y el reproceso corren **dentro del backend**: un pase los corta. Latido cada minuto en `pst_import_logs."updatedAt"`; sin latido hace 5 min se marcan `failed` ("Se cortó…") y se puede reintentar (lo ya importado se saltea por Message-ID). Un archivo ya importado completo no se vuelve a importar (`alreadyImported`).
- **Avance** (1.8.21): antes de leer, el lector suma `contentCount` de todas las carpetas (`countItems`, < 1 s en un PST de 12 GB) y lo guarda en `pst_import_logs."totalItems"`; la pantalla muestra "N de M", porcentaje y tiempo que falta, en vivo o, si se entró después o se perdió la conexión, desde el historial cada 10 s. Ritmo medido: ~400 MTO por minuto (`backup2018.pst`, 53.670 elementos). Diagnóstico de un PST sin tocar la base: `docker compose … exec -T backend node - <archivo.pst> < scripts/diag-pst.js`.

### No leídos
`MAIL_UNREAD_SINCE` (ISO 8601): lo ingresado antes cuenta como leído para todos. Lo importado desde PST nunca cuenta como no leído.

### No leídos (1.8.1)
Botón "No leídos" arriba de la lista: solo los no leídos de la carpeta abierta (`GET /api/mail/emails?unread=true`), con el mismo criterio que los números de las carpetas (`getUnreadCounts`: año actual, sin PST, desde el corte del usuario). Filtra con `NOT EXISTS` sobre `email_read_status`, no con un JOIN (ver attachReadStatuses). Queda puesto al cambiar de carpeta; se apaga en Históricos.

### Marcar todo leído, banderita, Ctrl+P, Ejecutivos (1.7.0)
- **Marcar todo leído** (botón en la columna de carpetas, `POST /api/mail/mark-all-read`): guarda en `mail_read_marks` la fecha del usuario; lo ingresado antes cuenta como leído **para él** (`cutoffFor()` = el más nuevo entre `MAIL_UNREAD_SINCE` y su marca), sin crear filas en `email_read_status` (no ensucia "Visto por").
- **Banderita** (`mail_flags`, una por MTO: quién y cuándo): solo **TICOM** la ve y la pone (`POST/DELETE …/emails/:id/flag`, `@Roles('TICOM')`); es compartida entre ellos, como en el Outlook de DIREDTOS (el de turno marca hasta dónde leyó). Llega como `flag` en la lista y el detalle solo si el usuario es TICOM. **En vivo** (1.7.7): al ponerla o sacarla, el controller emite `mail_flag` `{emailId, flag}` por `/mail` a la sala `role:ticom` (se une al conectar si el JWT trae el rol TICOM); el frontend actualiza lista, MTO abierto y vista agrupada (`flagChanges`).
- **Ctrl+P** con un MTO abierto imprime con el formato de Outlook (`printEmail()`), no la página.
- **Ejecutivos** (son para cumplimentar): etiqueta **roja** llena y punto rojo en la carpeta. La fila es como las demás (se distingue leído/no leído); mientras no se abrió, la etiqueta **late** (`.badge-pulse`) y se detiene al abrirlo (1.7.2; en la 1.7.0-1.7.1 la fila entera iba coloreada y no se veía si estaba leído). Sin aviso en el detalle.
- Tablas `mail_read_marks` y `mail_flags` sin entidad: las crea `MailService.ensureMarkTables()` al arrancar.

### Seguir un MTO y "Mis alertas" (1.8.0, `mail-alerts.service.ts`, `features/mail/mail-alerts.component.ts`)
- **Seguir** (megáfono al lado de Compartir, cada usuario los suyos, tabla `mail_follows`): avisa en la campanita cuando llega un MTO que lo cita (referencia resuelta) o una corrección con el mismo `mailCode` (SVC). El que llega queda seguido también (`manual=false`): así se sigue la cadena de respuestas.
- **Mis alertas** (botón en la columna de carpetas, tabla `mail_alert_terms`): términos (DNI, nombre, expediente, frases) que se buscan en el asunto, el cuerpo y **dentro de los adjuntos** de cada MTO nuevo (desde la 1.8.5, `attachment-text.util.ts`: PDF con `pdftotext` —paquete `poppler-utils` del Dockerfile—, Word/Excel/odt/rtf con LibreOffice de a uno —Excel pasa a HTML para traer todas las hojas—, .txt/.csv directo; hasta 25 MB y 15 adjuntos; un PDF escaneado sin texto no se puede leer). El aviso dice dónde apareció ("en el asunto", "en el texto del MTO", "en el adjunto «X»"). Los cifrados `.~NN` solo por el nombre; los desencriptados y SIENA **no** se revisan (avisar ya revelaría su contenido a quien no los puede ver) (`mail-alert-match.util.ts`: sin tildes ni mayúsculas, números sin puntos — 29465318 = 29.465.318 —; frase tal cual o, con `allWords`, todas las palabras en cualquier orden; mínimo 3 caracteres, hasta 50 por usuario). La misma ventana lista los MTO que sigue.
- ⚠️ **Staging no recibe MTO** (el mail-bridge entrega a producción): ahí las alertas nunca se disparan solas. Para probarlo se usó un botón temporal "Probar con el MTO abierto" (09/10/2026, ya quitado, commit `35673b2`).
- Lo dispara `MailIngestService` con cada MTO que entra (bridge/IMAP; no el PST ni lo ya guardado). Una notificación por usuario (tipo `mto`, que está en `NOTIFIED_TYPES`), con los motivos; al tocarla abre `/correo?mto=<id>`. El detalle del MTO trae `following`.

### Vista previa de adjuntos (1.8.2, `shared/attachment-preview-modal/`)
- Sin espera artificial: hasta el 11/10/2026 la animación duraba **4 s fijos** (`MIN_LOADING_MS`) aunque el archivo llegara al instante; ahora 250 ms.
- ⚠️ Se probó (11/10/2026) mostrar Word/Excel de los MTO con el visor de Google dentro de la ventana y **se descartó**: necesita copiar el adjunto al Drive del usuario y que el navegador tenga abierta la sesión de Google y permita sus cookies dentro de otra página (en incógnito no anda; el inicio de sesión no se puede mostrar adentro). Queda solo el visor propio. Si quedó la tabla `mail_google_previews` o la carpeta "Intranet - Vista previa de MTO (se borra sola)" en algún Drive, se pueden borrar.
- **Visor tipo Excel** (`excel-view.ts`, exceljs, cargado solo al abrir una planilla): cuadrícula con letras y números, anchos/altos, fuentes, rellenos, bordes, alineación, celdas combinadas y pestañas abajo; arma todo con `textContent` (nunca HTML del archivo); tope 3000 filas × 150 columnas. El `.xls` viejo (exceljs no lo lee) sigue con SheetJS. Word: `docx-preview`.

### Visto por (1.6.2, `features/mail/mto-viewers.component.ts`)
- Debajo del asunto: fotos encimadas de quienes abrieron el MTO (las 5 últimas, más "+N") y "N vistos"; al tocar, un cuadro con cada uno y la fecha y hora (Argentina) de la primera vez. Lo ve cualquiera que abra el MTO.
- Sale de `email_read_status` (`readAt` = primera apertura): `GET /api/mail/emails/:id/viewers` (sin la foto en base64: `hasAvatar` y se pide a `/api/users/:id/avatar`).
- El frontend llama a `POST …/read` **cada vez** que se abre un MTO (también los que ya contaban como leídos —anteriores a `MAIL_UNREAD_SINCE`, históricos— y los que se abren desde una referencia); el backend no duplica. Hasta la 1.6.1 solo se llamaba si figuraba como no leído, así que los vistos se cuentan desde esa versión.

### Compartir un MTO (1.5.0, `features/mail/mto-share.component.ts`)
- Botón "Compartir" junto a "Imprimir": WhatsApp Web (`web.whatsapp.com/send?text=`, asunto/De/Fecha/nombres de adjuntos + cuerpo recortado a 3500 caracteres; los adjuntos no viajan), por la intranet (elegir varias personas → un mensaje por persona en Conversaciones vía `ChatService.sendMessage`; a quien nunca entró se lo da de alta con `ensureUser`) y copiar enlace. El mensaje es `[nota\n\n]Te compartí el MTO <título>\n<enlace>` (hasta la 1.7.13 con 📨 delante) y Conversaciones lo muestra como tarjeta con el sobre (`MTO_SHARE_RE` en `chat.component.ts`): no cambiar el formato sin tocar las dos puntas.
- Enlace: `/correo?mto=<id>`; `MailComponent` lo lee de `queryParamMap`, abre el MTO y limpia el parámetro.
- El chat muestra los enlaces clicables (`shared/linked-text`): los de la intranet navegan adentro y el de un MTO se ve como "Abrir el MTO". Nunca interpreta HTML.

### Árbol de referencias
CTE recursiva con límite de profundidad < 10 + tracking de path para evitar ciclos infinitos.

### Endpoints bridge en backend (`mail.controller.ts`)
- `POST /api/mail/bridge/ingest` — `@Public()` + `BridgeSecretGuard` (timingSafeEqual).
- `GET /api/mail/bridge/recipients?q=` — JWT normal. Autocompletado de destinatarios de MTO: el backend consulta **directo** la libreta LDAP (`10.201.0.7`, `LdapRecipientsService`) con `DIREDTOS` (misma contraseña que los MTO). La contraseña se cambia desde Admin → Configuración (actualiza el mail-bridge y la libreta) y queda en `app_markers` (`key='mail.ldapBindPassword'`, cifrada con una clave derivada del JWT secret); si no hay, `BRIDGE_LDAP_BIND_PASSWORD` del `.env`. ⚠️ Hasta el 06/10/2026 solo quedaba en memoria: tras cada reinicio la libreta daba "Invalid Credentials" y el autocompletado no sugería nada.

---

## Mail Bridge (PC `172.21.36.104`)

Puente entre servidor de correo (`10.201.2.37`) e intranet. VLANs separadas por FortiGate.
- Stack: Plain Node.js. Archivos: `mail-bridge/` en el repo.
- Ruta en la PC: `C:\intranet2026\mail-bridge\`
- Auto-start: Windows Scheduled Task como SYSTEM via `start.bat` (loop reinicio cada 20s). El bat ya está en el repo.
- Git en esa PC: rama `feature/mail-bridge`, repo en `C:\intranet2026`. Se actualiza **sin Escritorio Remoto** desde DEI-003 (13/10/2026): `git -c safe.directory=* -C \\172.21.36.104\c$\intranet2026 pull --ff-only origin feature/mail-bridge` y reiniciar con `schtasks /End /S 172.21.36.104 /TN "mail-bridge"; schtasks /Run /S 172.21.36.104 /TN "mail-bridge"`. Los cambios se commitean en `feature/mail-bridge` y el mismo archivo se copia a develop.

### IMAP poller — comportamiento
- **NO marca `\Seen`** — no interferir con Outlook (misma cuenta `DIREDTOS@MTO.GNA`).
- UID tracking por carpeta en `state.json` (`{ "INBOX": 1542, ... }`). Busca UIDs > lastUid.
- Idempotency: `internetMessageId` unique constraint en DB.
- ⚠️ **Message-ID repetido entre MTO distintos** (03/12/2026): el Outlook de algunas unidades arma IDs `<!&!AAAA…@MTO.GNA>` que se repiten. El UOM 1443/26 (01/12/2026) traía el mismo que el UOM 1643/25 (importado de PST): la intranet lo dio por repetido, no lo guardó y el puente anotó "Ingested" igual (estaba en Outlook y no en la intranet). Ahora (`message-identity.util.ts`, `resolveMessageId`, en el ingreso y en el PST) un ID conocido solo se descarta si es el mismo mensaje (fecha a menos de 36 h y mismo asunto, o mismo remitente y casi la misma hora); si es otro, se guarda como `<id>#<hash>` (siempre igual para el mismo mensaje) y el log dice "Message-ID repetido con otro MTO". El puente anota "Ya estaba en la intranet" cuando el backend responde `skipped`. Lo importado de PST antes de esto pudo perder MTO de la misma forma.
- **Revisión del buzón** (03/12/2026, `_auditMailbox`): recorre **todas** las carpetas (salvo borradores, bandeja de salida y no deseado), manda Message-ID/asunto/remitente/fecha de cada mensaje del rango a `POST /api/mail/bridge/missing` (`MailIngestService.findMissing`, mismo criterio que el ingreso) y baja e ingresa solo los que faltan. **Cada noche desde las 3** revisa los últimos 7 días (`state.json` `__revisionNocturna`): un MTO archivado antes de que el puente lo leyera entra a más tardar esa noche. A pedido: `reingest.json` con `{"revisar":{"desde":"2026-04-28","hasta":"2026-12-03"}}`; trabaja 4 min por ciclo y guarda el avance en el mismo archivo; el log dice "Revisar: no está en la intranet → …" por cada uno y "terminada la revisión" al final.
- TLS: `rejectUnauthorized: false` (cert del servidor no incluye IP en SAN).
- `fetchOne` requiere `{ uid: true }` como tercer argumento para usar UIDs reales.
- **Volver a leer UID ya pasados** (27/10/2026): crear `C:\intranet2026\mail-bridge\reingest.json` con `{"INBOX":[267228,270571]}` (también por `\\172.21.36.104\c$`); en el ciclo siguiente los reingresa sin mover `lastUid`, anota "Releer uid=… : listo" y borra el archivo. Lo que ya está en la base se saltea (Message-ID). Si el mensaje ya se archivó fuera del INBOX, el log dice "ya no está en esa carpeta": entonces `{"sinTexto":["2026-09-02"]}` revisa ese día en **todas** las carpetas (salvo borradores y no deseado) e ingresa los que no tienen parte de texto. ⚠️ El servidor de correo **no responde los SEARCH de IMAP** e imapflow lo devuelve como "sin resultados" (sin error): usar FETCH (`fetchOne` para ver si un UID existe, `fetch('1:*', {internalDate})` para buscar por fecha).
- Un MTO **sin parte de texto** (solo HTML o solo adjuntos) se rechazaba con 400 "bodyText should not be empty" y se perdía (uid 267228 del 02/09 y 270571 del 28/09/2026). Desde el 27/10/2026 `bodyText` es opcional y `MailIngestService` lo saca del HTML (`htmlToPlainText`).

### LDAP del bridge (LIBRETALDAP.GNA)
- Host: `10.201.0.7:389` ⚠️ (NO `10.201.2.37` — ese es IMAP/correo).
- Bind: `DIREDTOS` sin dominio (`DIREDTOS@gendarmeria.local` falla).
- Base DN: `OU=MTO,DC=gendarmeria,DC=local`.
- "Size Limit Exceeded" = límite suave → devuelve resultados parciales (no es error).
- Windows Firewall en `172.21.36.104` bloquea TCP/389 saliente para `node.exe` por defecto → agregar regla manual.

---

## Módulo Draft-Mail / MTO

### Flujo de estados
```
draft → pending_review → approved → sent
              ↓               ↓
        needs_correction   cancelled (ticom_cancel)
              ↑
           (editar y reenviar a revisión)
```

### sendMode (elegido por el creador, afecta vista TICOM)
| Valor | Efecto |
|-------|--------|
| `normal` | Envío estándar |
| `sass` | TICOM puede agregar texto antes del bloque FDO/BT/TX |
| `siena` | Botón enviar bloqueado; TICOM descarga y usa SIENA externo |
| `pon` | TICOM puede eliminar adjuntos y subir versiones encriptadas |

### Formato del body enviado
`{mailCode}.- {body}\n\nFDO: {approvedAt}     BT: {hashEnteredAt}     TX: {rank} {apellido}`
- ZOPR: `DDHHMMMONYR` (ej: `302003MAR26`), vacío hasta aprobar. **En hora de Argentina** (`argentinaParts`, `common/argentina-time.ts`; en el front, `shared/date-group.ts`): el contenedor corre en UTC, nunca usar `getHours()`/`getDate()` para fechas que se muestran. Hasta 1.4.1 salía en UTC (3 h adelantado).
- Placeholder `DEI  /YY` en body se reemplaza por `mailCode` definitivo al enviar.
- Hash: 8 chars alfanuméricos únicos, generado al aprobar, impreso en papel físico para verificación.
- PROMOTOR siempre `DIREDTOS@MTO.GNA`.

### Respaldo de MTO en Google Drive (1.8.17, 27/10/2026, `mto-backup/`)
- Cada madrugada de **1:00 a 6:30** (hora de Argentina) sube a `Respaldo MTO` en el Drive de **`MTO_BACKUP_ACCOUNT`** (por defecto `telematicodiredtos@iugna.edu.ar`, vía la delegación de dominio de Archivos compartidos) los MTO que falten, **de los más nuevos a los más viejos**: los del día entran siempre y el resto se va completando. ⚠️ De a uno salían **~6.200 por madrugada** (~3 s cada MTO, casi todo esperando a Drive; 16/11/2026: 123 mil de 408 mil, sin errores): desde el 16/11 van **3 MTO en paralelo** de madrugada y, mientras falten más de 10 mil (`CATCH_UP_THRESHOLD`; también después de importar un PST), **también de día** de 7:00 a 0:45 con 2 en paralelo (`catchUp()`, cron cada 30 min: retoma solo tras un pase). Las carpetas del día y los nombres repetidos se crean de a uno (`withKeyLock`) para que el paralelo no las duplique.
- Estructura: `AAAA / MM - Mes / DD / Ejecutivos | Informativos | Redgen | Enviados | Encriptados/PON | Encriptados/SIENA` (día en hora de Argentina; un encriptado va **solo** a Encriptados). Cada MTO en **su carpeta** con el nombre del código (`DBE 123/26`: Drive acepta la barra; sin código, el asunto; repetido el mismo día, ` (2)`), con `DBE 123/26.msg` (`MailService.exportMsg`) y sus **desencriptados y SIENA** (nombre real). Los desencriptados que TICOM sube después se agregan en la madrugada siguiente.
- Estado en tablas sin entidad: `mto_backups` (MTO → carpeta, `.msg`), `mto_backup_files` (desencriptados/SIENA subidos), `mto_backup_folders` (ruta → id de carpeta en Drive); última corrida en `app_markers` `mtoBackup.lastRun`. Nunca duplica y retoma donde quedó. Reintenta los 403/429/5xx de Drive con espera creciente y pausa ~350 ms entre escrituras; 20 errores seguidos lo frenan hasta la noche siguiente. `pg_try_advisory_lock` (dos backends durante un pase).
- ⚠️ Solo corre con **`MTO_BACKUP_ENABLED=true`** (solo en el `.env` de **producción**): staging comparte la base pero no tiene los desencriptados en su disco.
- Administración → **Respaldo MTO** (TICOM): avance, última corrida y enlace a la carpeta (`GET /api/mto-backup/status`). La prueba manual "Probar ahora (20 MTO)" (`POST /api/mto-backup/run`) se quitó en la 1.8.18.
- Los desencriptados quedan en claro en ese Drive: lo ve quien tenga acceso a esa cuenta.
- **Restaurar desde Drive**: `docker compose … exec -T backend node dist/mto-backup/restore.js [--desde=AAAA] [--hasta=AAAA] [--probar]` (`restore.ts` + `restore-msg.util.ts`, lee el .msg con `@kenjiuno/msgreader`). Reingresa cada MTO por `/api/mail/bridge/ingest` con **`restore: true`** (sin avisos ni "Mis alertas", y `createdAt` = fecha del MTO para no aparecer como no leído), repone desencriptados/SIENA y llena `mto_backups`/`mto_backup_files`/`mto_backup_folders` para que el respaldo no los vuelva a subir. Idempotente. Ida y vuelta verificada (asunto, Para/CC, fecha, Message-ID, cuerpo, HTML y adjuntos byte a byte).
- **Plan de contingencia completo**: `docs/plan-de-contingencia.md` (restaurar la VM desde Proxmox, servidor nuevo desde cero, MTO desde Drive, puente de correo). La configuración y los secretos van en el **kit cifrado** de `scripts/kit-contingencia.sh`, que se guarda fuera del servidor. El `start.bat` del puente está en `mail-bridge/` (también en `feature/mail-bridge`).

### Descargar un MTO como .msg (1.8.15, 26/10/2026, solo TICOM)
Botón ".msg" junto a Imprimir: `GET /api/mail/emails/:id/msg` (`@Roles('TICOM')`) arma un .msg de Outlook para reenviar el MTO como adjunto a unidades que usan Outlook (solo abren el reenvío si es .msg). `msg-writer.util.ts` escribe MS-OXMSG a mano sobre un archivo compuesto con la librería `cfb` (SheetJS): `__properties_version1.0` + `__substg1.0_PPPPTTTT` por propiedad MAPI (asunto, remitente, `PR_DISPLAY_TO/CC`, fecha, `PR_BODY`, `PR_HTML` con `PR_INTERNET_CPID` 65001, Message-ID, encabezados), un `__recip_version1.0_#N` por destinatario (Para=1, CC=2), un `__attach_version1.0_#N` por adjunto original (los `.~NN` tal cual; **nunca** los desencriptados) y `__nameid_version1.0` vacío. No hay copia del correo original: se arma con lo que guarda la intranet. Verificado con `@kenjiuno/msgreader` (adjuntos idénticos byte a byte). Se baja por blob con JWT.

### Adjuntos encriptados recibidos (`.~NN`) — permisos
- **También `._NN`** (26/10/2026, `encrypted-attachment.util.ts`): algún sistema del camino cambia la tilde por guion bajo (DEB 2671/26 trajo `LUNA25_1._00`) y no se reconocía como encriptado. La regla `/\.[~_]\d{2}$/` está en el backend y copiada en `mail.component.ts` (`isEncryptedFile`) y `file-icon.component.ts`: tocar las tres.
- **Encriptados dentro de un .rar/.zip** (1.8.19, 27/10/2026, `archive-names.util.ts`): ES 4167/26 mandó `LIBRA.part2.rar` con los `.~00` adentro y el texto mal escrito ("MEDIANTE33/96"). Al ingresar (bridge/IMAP y PST) se leen solo los encabezados del comprimido (RAR 5, RAR 4, partes de un multivolumen, ZIP) y si trae algún `.~NN` el adjunto queda con `attachments.encryptedInside = true`: se trata igual que un `.~00` (candado gris, TICOM sube los desencriptados, ENCRIPTADO los ve; `isEncrypted(att)` en el backend y `mail.component.ts`). Si el RAR cifra también los nombres (`-hp`) no se puede saber. Pasada única sobre lo guardado (`markEncryptedArchives`, marca `attachments.encryptedInside` = `archives:v1`, solo producción).
- Original cifrado: lo ve y descarga cualquier usuario logueado (ilegible sin la clave).
- Desencriptado (`decrypted_attachments`, se desencripta fuera y se sube): sube/borra solo **TICOM**; lo ven y descargan solo **ENCRIPTADO y TICOM** (TICOM para revisar si se equivocó, desde la 1.5.1). Los datos (`decryptedFiles`: id, nombre, quién lo subió, cuándo) solo los reciben ellos. SIENA (`siena_files`): igual.
- **Qué es un MTO por SIENA** (`SienaFileService.isSiena(asunto, cuerpo)`): "SOFTWARE/SISTEMA/PLATAFORMA SIENA" o el enlace `siena.gna.gob.ar` en el cuerpo, o "SIENA" en el asunto. Hasta el 09/10/2026 solo "SOFTWARE SIENA" y se escapaban los "CIFRADO MEDIANTE SISTEMA SIENA" (IFM 839/26): sin eso no aparece la sección para subir los SIENA.
- SIENA (1.5.4): también varios a la vez (`POST …/siena-files`, campo `files`); ícono de su tipo con **"SIENA" celeste** en la esquina (`lock="siena"`) en lugar del candado verde.
- **Varios por adjunto** (1.5.2): un `.rar` encriptado trae varios documentos. TICOM elige varios a la vez (`POST …/decrypted`, campo `files`), se suman a los que hay; si se equivocó, borra ese (✕, `DELETE …/decrypted/:did`). Descarga: `GET …/decrypted/:did` (sin `:did`, el primero).
- **Subir: un solo botón o arrastrar** (1.5.5 arrastrar; 1.8.9 botón "Subir desencriptados/SIENA", solo TICOM y solo en MTO con adjuntos `.~NN` o por SIENA, `canDropFiles()`): se eligen o se sueltan todos los archivos juntos y `distributeFiles()` reparte: cada uno va al encriptado con el mismo nombre sin extensión (`CONTRO~1.DOC` → `CONTRO~1.~00`); si hay un solo destino posible, todo va ahí; si no, un cuadro pregunta a cuál va cada uno (incluye "Archivos SIENA" si el MTO es por SIENA), proponiendo SIENA o un encriptado distinto sin desencriptado para cada archivo. Un pedido por destino (`uploadDropped`). Las carpetas se ignoran. ⚠️ Hasta la 1.8.8 había además un botón "↑ subir" por adjunto y otro "+ Subir archivos SIENA": con el del primer adjunto se subieron los dos PDF de DFP 5707/26 a MAR-00.~00 y MAR-01.~00 quedó "sin desencriptado". Se quitaron.
- **Cifrados con el archivo en un enlace** (1.8.12, 16/10/2026, `encrypted-link.util.ts`): cuando el archivo es demasiado grande para Outlook, el MTO dice "MEDIANTE PON 33/96" y trae un enlace de SaaS (`saas.gna.gob.ar`) con contraseña, sin `.~NN` adjunto (BAE 2182/26). `isEncryptedByLink()` = mención "PON NN/NN" + un enlace http(s) + ningún `.~NN`. El detalle trae `externalFilesKind: 'enlace'` (o `'siena'`) y `sienaFiles`: se reutilizan la tabla `siena_files` y sus endpoints (por MTO, mismos permisos), pero la pantalla los muestra como "Archivos desencriptados" con candado verde y "Todavía no se cargó el desencriptado" mientras no hay ninguno. Se suben con el mismo botón o arrastrando.
- **Nombre real** (1.5.3, `decrypted-name.util.ts`): el programa de PON devuelve el nombre corto de DOS (`CONTRO~1.DOC`); el verdadero está en el cuerpo (`ADJUNTO ARCHIVO "CONTROL09" (DOCX)`). Si el subido es un nombre corto y un único nombre entre comillas empieza igual, se muestra y se descarga como ese (`displayName`), con la extensión según lo que es por dentro (zip → .docx/.xlsx, OLE → .doc/.xls). Si no, el subido. En la base queda el nombre subido.
- Se muestra como tarjeta con el **ícono de su tipo (WORD, EXCEL, PDF…) y un candado abierto verde en la esquina** (`<app-file-icon lock="open">`), con "por <usuario TICOM>" y la fecha; abre el mismo visor que los adjuntos. TICOM ve el original (candado cerrado gris) y los desencriptados. **ENCRIPTADO ve solo los desencriptados**; mientras no hay ninguno, ve el original con "Todavía no se cargó el desencriptado" (`showOriginalAttachment()`).
- Se guardan en los volúmenes `decrypted_attachments` y `siena_files`. ⚠️ Hasta el 06/10/2026 no estaban en un volumen y se perdían al recrear el backend (se perdieron 5 desencriptados). `hasDecrypted` solo es verdadero si el archivo existe en disco.
- Pendiente de definir con la institución: registro de descargas, cifrado en disco, plazo de conservación.

### Detección encriptación
Regex PON en body → `requiresEncryption = true` automático. Override manual con `toggle-encryption`.

---

## Módulo Admin

### Creación de usuario — orden crítico
1. Crear en **Google Workspace** (si falla → stop, no continuar). El teléfono de recuperación (opcional) se normaliza antes (`recovery-phone.util.ts`: `011 15 1234-5678`, `+54 11…` → `+549` + 10 dígitos) y si está incompleto se rechaza con un mensaje claro: Google lo rechazaba con "Invalid recovery phone" y no se creaba el usuario.
2. Crear en **AD** vía bridge con `pwdLastSet=0` (fuerza cambio de contraseña).
3. Si AD falla → rollback automático en Google Workspace.
4. Crear stub en DB con `recoveryEmail` (evita pedirlo en el primer login).
5. Enviar email de bienvenida (no-bloqueante; si SMTP falla, el usuario igual se crea).

### Username
`primera_letra_nombre + apellido` (ej: `mlopez`). Si existe → segundo nombre (`mmlopez`). Mismo en AD y `@iugna.edu.ar`.

### Módulos configurables por grupo
`chat`, `incidencias`, `reservas`, `correo`, `redactar-mto`, `parte-diario`, `carpetas`
- Sin config explícita → acceso total (backward compatible).
- Items TICOM (PST import, Para enviar, Autorizadores, Admin) no son configurables.

### Cron limpieza (`@Cron('0 2 * * *')`)
- Inactivo >7 meses → deshabilita AD. Inactivo >8 meses + ya deshabilitado → elimina de AD.
- Usa `lastLogonTimestamp` del AD (fallback: `whenCreated`).
- Excluye: `administrator`, `guest`, `krbtgt`, `svc-pac`.

### Google Workspace
- JSON key en `/run/secrets/google-workspace-key.json`: montado archivo por archivo en `docker-compose.yml` (`./secrets/google-workspace-key.json:...:ro`). Hasta el 05/10/2026 no estaba montado en producción. Staging lo monta en `/run/google/` con su propio `GOOGLE_SERVICE_ACCOUNT_PATH`.
- Email ya existente en Google → error 409 bloqueante (puede ser de otro usuario).
- Email de bienvenida: imágenes inline (CID) pasos 1-7 desde `backend/assets/sfainstruction/`.

---

## ⚠️ Funcionalidades nuevas — etiqueta NUEVO

Toda funcionalidad nueva visible lleva la etiqueta **NUEVO** una semana desde su pase a producción: registrarla en `frontend/src/app/shared/new-badge/new-features.ts` (clave + fecha) y poner `<app-new-badge feature="...">` donde aparece (`[dot]="true"` en el menú contraído). Se oculta sola.

**Burbuja que la explica** (1.8.3, `shared/feature-tip/`): al pasar el mouse (o llegar con el teclado) aparece al instante una burbuja con los colores de la intranet, el título, la explicación, puntos cortos y NUEVO mientras dure. Agregar el texto en `feature-tips.ts` con la misma clave y poner `appFeatureTip="<clave>"` (opcional `tipPlacement="top"`) en el botón; sacarle el `title` (si no, sale también el globo gris del navegador). Se dibuja en `<body>` con `position: fixed` (ningún panel la corta) y sus estilos son globales (`.ft-*` en `styles.scss`). No aparece en pantallas táctiles ni sobre botones deshabilitados (el navegador no les manda el hover).

---

## Notificaciones — campanita (`notifications/`)

- Tabla `notifications`, una fila por destinatario (`username` en minúsculas), tipos `announcement` y `share`. Se borran a los 90 días.
- `NotificationsService.notify()` guarda, entrega en vivo por el namespace `/notifications` (sala `user:<username>`) y manda push. El service worker (`sw-custom.js`) solo muestra la push si la intranet no está a la vista; al tocarla abre `/cuenta?notificacion=<id>` (anuncio → modal) o `/archivos?compartido=<shareId>&notificacion=<id>`.
- **Quién envía** "Enviar anuncio" y "Mensaje a todos" (1.8.11, 15/10/2026): mlopez siempre, y los que él habilite en **Administración → Anuncios** (pestaña solo para mlopez, `features/admin/broadcast-senders.component.ts`). Tabla `broadcast_senders` sin entidad (`BroadcastSendersService`, módulo global `broadcast-senders/`): `GET /api/broadcast-senders/me` → `{canSend, canManage}` (el menú muestra los botones según eso), `GET/POST/DELETE /api/broadcast-senders` solo mlopez. `POST /api/announcements/broadcast` y `POST /api/chat/broadcast-dm` consultan `canSend()`. A quien se agrega o quita le cambia el menú al recargar o volver a entrar.
- Los anuncios llegan a todos los usuarios activos. **Cartel naranja** (`AnnouncementsService`, en `main-layout`): en vivo a quien está conectado y, desde la 1.8.4, **al entrar** a quien tiene un anuncio sin leer de los últimos 7 días (`NotificationsService.pendingAnnouncement`, una vez por sesión, el más nuevo). Al cerrarlo con la X queda leído en la campanita (`markReadById`) y no vuelve a salir. Respeta los renglones (`whitespace-pre-line`) y si es largo se desplaza adentro (máx. 65 % de la pantalla).
- ⚠️ **Solo se notifican los anuncios y los avisos de MTO (`mto`: seguir un MTO, "Mis alertas")** (09/10/2026, `NOTIFIED_TYPES` en `notifications.service.ts`): compartir, subir a la oficina (`upload`) y los escaneos (`scan`) siguen llamando a `notify()` pero no generan nada (ni campanita, ni en vivo, ni push), y la lista y el contador muestran solo esos tipos (las viejas quedan en la tabla hasta la purga de 90 días). Para volver a prender un tipo, agregarlo a `NOTIFIED_TYPES`.
- **Avisos en vivo sin campanita** (`NotificationsService.signal()` a todas las sesiones / `signalTo()` a usuarios; en el front, `notifications.signals`): no se guardan ni suenan, solo actualizan una pantalla abierta. `scan_arrived` {groupName, scanId} (pestaña Escaneos, que además se revisa cada 30 s a la vista: antes había que apretar F5) y `drive_uploaded` {groupName, folderId, files} (Archivos, solo a la oficina porque lleva nombres). ⚠️ Lo que va por `signal()` lo recibe cualquiera: nada privado en el payload.
- ⚠️ `NOTIFICATIONS_ONLY_TO` (staging): limita a quién se notifica. Staging comparte la base con producción, incluidas las suscripciones push.
- Sonido: "ding" generado con Web Audio en `notifications.service.ts`.

---

## Módulo Archivos compartidos (`shared-folders/`, ruta `/archivos`; `/carpetas` redirige)

- En el menú va justo debajo de los ítems de MTO. "Correo" se llama ahora **MTO's** (Mensajes de Tráfico Oficial); el módulo de permisos sigue siendo `correo`.

- Una **unidad compartida** de Google Drive por oficina (grupo AD con `category='oficina'`), nombre `Intranet - <GRUPO>`. Se crea al primer acceso; tabla `office_drives` (se crea sola al arrancar aunque `synchronize` esté apagado).
- Dueña/organizadora: `GOOGLE_DRIVE_OWNER_EMAIL` (o `GOOGLE_WORKSPACE_ADMIN_EMAIL`). Restricción `domainUsersOnly`.
- Miembros = integrantes **habilitados del grupo en el AD** (vía `AdminService.listAdUsers()`) con cuenta Google activa, rol `fileOrganizer`. Cron cada 30 min + `POST /api/shared-folders/sync` (TICOM). Los `organizer` no se tocan.
- Cuenta Google de un usuario: su `mail` del AD si es `@iugna.edu.ar`, si no `username@iugna.edu.ar`.
- Las operaciones se hacen **en nombre del usuario** (delegación de dominio) para que Drive registre al autor; si no tiene cuenta o Drive le niega acceso, se reintenta como la cuenta dueña. La intranet valida siempre oficina + que el archivo pertenezca a la unidad (`driveId`).
- Docs/Sheets/Slides nativos se descargan exportados (docx/xlsx/pptx; límite de export de Google: 10 MB).
- **Espacio por oficina** (1.2.0): 2 GB por integrante habilitado del grupo en el AD (todos, tengan o no cuenta de Google), mínimo 10 y tope 40 (`SHARED_FOLDERS_GB_PER_MEMBER`/`_MIN_GB`/`_MAX_GB`). `office_drives.memberCount` lo actualiza la sincronización de miembros (cron 30 min). TICOM puede fijar un valor a mano desde Mi cuenta ("Ajustar espacio", `PATCH /usage/:group`, `office_drives.quotaBytes`; null = automático). Uso = suma de `quotaBytesUsed` de la unidad **con papelera incluida** (así cuenta Google), guardado en `office_drives.usedBytes/trashedBytes`; se recalcula a los 10 min, en el cron de 30 min y tras borrar una carpeta, y entre medio se suma/resta lo que pasa por la intranet. Subir por la intranet sin lugar → 413 "No hay espacio…". Lo compartido cuenta para la oficina dueña. Lo subido directo en Drive solo lo frena el límite de unidades compartidas de la consola de Google: configurado el 05/10/2026 en la unidad organizativa **intranet unidades** (la raíz tiene 100 GB por unidad). Como es un único valor por unidad organizativa, va el **tope (40 GB)** como techo; el límite justo de cada oficina lo controla la intranet. ⚠️ Las unidades nuevas se crean en la raíz: al abrirse una oficina nueva hay que moverla a mano a "intranet unidades" (Drive y Documentos → Gestionar unidades compartidas → Cambiar unidad organizativa). Barra en Mi cuenta (TICOM ve todas: `GET /usage/all`) y en Archivos.
- ⚠️ **Eliminar es definitivo** (`files.delete` como la cuenta dueña: en una unidad compartida solo un administrador puede): la papelera seguiría ocupando espacio 30 días. No se puede recuperar.
- ⚠️ **La papelera de las unidades se vacía sola**: cada recálculo del uso que encuentra algo en la papelera (lo borrado desde Drive) llama a `files.emptyTrash({ driveId })`. Abrir Archivos pide el uso con `?fresh=1`, y antes de rechazar una subida se recalcula. Lo borrado desde Drive tampoco se puede recuperar pasados unos minutos.
- **Ámbito de acceso** (`AccessScope`): toda la unidad (`/shared-folders/:office/...`) o algo compartido (`/shared-folders/shares/:shareId/...`), con las mismas rutas. En lo compartido se verifica subiendo por `parents` que el archivo esté dentro de lo compartido; se opera como la cuenta dueña.
- **Compartir** es permiso de la intranet, no de Drive: tabla `shared_items` (`sharedWith` = username en minúsculas, rol `reader`/`writer`, `seenAt` para el badge). No se puede compartir con alguien de la misma oficina. Lo compartido en sí no se renombra ni borra desde quien lo recibe. Si quien recibe tiene cuenta `@iugna.edu.ar`, el permiso se replica en Drive (`drivePermissionId`, reader/writer) para que pueda abrirlo en Google; al quitarlo se revoca.
- **Editar en Google**: Word/Excel/PowerPoint se abren en modo de edición de Office (`rtpof=true`, sin convertir) y los nativos en su editor; la URL lleva `authuser=<cuenta @iugna>` (`googleEditUrl()` en `preview.util.ts`). ⚠️ Google escribe el `.docx/.xlsx` al cerrar el documento o al rato: mientras alguien edita, la vista previa y la descarga muestran la versión anterior (verificado en staging; la vista previa lo avisa).
- **Mis archivos** (1.4.0): espacio personal en una carpeta "Intranet - Mis archivos" del Drive ("Mi unidad") de cada usuario, creada la primera vez y operada en su nombre; no cuenta para la oficina. Se guarda en `office_drives` con `kind='personal'`, `groupName='@usuario'`, `driveId` = id de la carpeta y `ownerEmail`. En las rutas va `~mis-archivos` en lugar de la oficina (`scopeByKey`). 10 GB por persona (`SHARED_FOLDERS_PERSONAL_GB`; `quotaBytes` lo pisa). Uso = recorrido de la carpeta sin papelera (la del usuario no se toca). Sin cuenta @iugna.edu.ar → aviso para pedirla. Se puede compartir: los permisos de Drive los da el dueño de la carpeta (`grantorOf`) y quien recibe opera como él. ⚠️ `syncAll`/`syncMembers` ignoran los personales (tocar sus permisos le quitaría el acceso al dueño).
- **Archivos grandes** (> 100 MB, hasta 100 GB desde la 1.6.1 — antes 10 —, `SHARED_FOLDERS_MAX_FILE_GB`; el navegador lo recibe en `GET /offices` como `maxFileBytes`; igual manda el espacio libre de la oficina, y Google acepta hasta 750 GB por día y por cuenta): no pasan por el servidor. `POST /upload-session` valida acceso, tamaño y espacio y abre una subida reanudable en Drive (en nombre del usuario, con `Origin` para CORS); el navegador manda el archivo directo a Google en partes de 16 MB por XHR (`drive-direct-upload.ts`, reintenta y pregunta hasta dónde llegó) y cierra con `POST /upload-complete` (suma el espacio y avisa). Lo chico sigue por multer (200 MB máx.).
- **Descargas con enlace** (`folder-download.service.ts`): `POST …/files/:id/download-link` valida y firma un JWT de 2 min con secreto propio (`jwt.secret` + sufijo: no sirve como sesión); `GET /api/shared-folders/dl/:token` (`@Public`) revalida el acceso del usuario y baja el archivo, o la carpeta entera en .zip armado al vuelo (`archiver`, de a un archivo, Docs convertidos a Office, nombres repetidos con " (2)"). El navegador lo baja solo (sin blob en memoria). `ngsw-config.json` excluye `/api/**` de la navegación del service worker.
- **Mover** (1.8.8, arrastrar dentro de la lista): un archivo o carpeta se suelta sobre otra carpeta de la lista o sobre una carpeta de más arriba en la ruta. `PATCH …/files/:id/move` {targetId} (`SharedFoldersService.move`, Drive `files.update` con `addParents`/`removeParents`): los dos tienen que estar en el mismo ámbito (unidad, Mis archivos o lo compartido con permiso de edición); lo compartido en sí no se mueve; una carpeta no puede ir dentro de sí misma ni de una subcarpeta (`assertNotInside`). En el navegador el arrastre interno usa el tipo `application/x-intranet-file`, así no se confunde con los archivos de la computadora (que se suben).
- **Subir carpetas** (arrastrar): el navegador las recorre (`webkitGetAsEntry`), crea la estructura con `POST /folders` (nombre repetido arriba → " (2)"), sube en tandas de 20 archivos o ~100 MB con `?quiet=1` y al final pide un único aviso (`POST /uploaded` con lo que quedó a la vista y el total de archivos). Hasta 1000 archivos por vez.
- **Vista previa** (`preview.util.ts`): PDF/imágenes/video en línea, texto como `text/plain` (nunca HTML/SVG en línea), Docs de Google exportados a PDF, Office convertido con LibreOffice (perfil temporal propio por conversión). Máx. 100 MB. Usa el mismo visor que los adjuntos de MTO.
- El ítem del menú aparece también para quien solo recibió algo compartido; badge con lo no visto (consulta cada 60 s).
- Requiere el scope `https://www.googleapis.com/auth/drive` en la delegación de dominio y la Drive API habilitada en el proyecto de la cuenta de servicio.
- Módulo `carpetas`: siempre disponible para todos (`MINIMAL_MODULES` en `admin.service.ts`), como chat/incidencias/reservas.

---

## Escaneos de impresoras (1.6.0, `scans/`, pestaña "Escaneos" de Archivos)

Reemplaza las carpetas de `\\serverad2`. Las impresoras escanean a una **bandeja por oficina** (grupos con categoría `oficina` y, desde el 09/10/2026, también `especial`, como AYUDANTIA: `SCAN_CATEGORIES`; un especial solo tiene bandeja si TICOM le creó el acceso — ENCRIPTADO, CIVILES… son grupos de permisos y no escanean —; no tienen unidad en Archivos y solo guardan en Mis archivos; `GET /api/scans/mine` da las bandejas de cada usuario) en la VM; lo que llega lo ven solo los integrantes de esa oficina. **No va a Drive** (no ocupa espacio) y se borra a los **90 días** (`SCANS_RETENTION_DAYS`).

- **Contenedor `scan-inbox`** (`scan-inbox/`): Samba (SMB2/3, sin SMB1) en el 445 y vsftpd en el 21 + pasivo 30000-30009 (`pasv_address` = `SCAN_PUBLIC_IP`, default `10.98.40.24`). Lee `accounts.conf` (`usuario<TAB>contraseña<TAB>carpeta`) del volumen `scan_config` cada 15 s: crea los usuarios `esc-<carpeta>`, una carpeta compartida `[escaneo-<carpeta>]` por oficina (`valid users` = solo ese usuario, `browseable = no`) y recarga; quita a los que ya no están. FTP: cada usuario encerrado en su carpeta.
- **En la impresora**: carpeta de red `\\10.98.40.24\escaneo-<carpeta>` con el usuario y la contraseña de la oficina (dominio vacío o WORKGROUP). Las que no soportan SMB2/3 (HP LaserJet Pro M521dn) van por FTP. Impresora compartida entre oficinas → un destino por oficina en su libreta.
- **Backend** (`ScansService`): la base es la que manda; cada 10 s reescribe `accounts.conf` si cambió, y cada **2 s** revisa `scan_inbox/<carpeta>/` (también subcarpetas). Un PDF o JPG se toma apenas está completo (`%%EOF` / `FFD9`, `looksComplete`) y no cambió entre dos vueltas; lo demás, tras 8 s sin cambiar. Medido el 09/10/2026: la impresora conecta al 445 al instante (no intenta el 139); la demora de ~30 s era la espera de la intranet (antes 10 s de vuelta + 15 s fijos). Los `.xml` que el Centro de digitalizaciones de Lexmark deja junto a cada escaneo (datos del trabajo) se borran de la bandeja sin mostrarlos (`IGNORED_EXT`). Al tomarlo pasa al volumen `scans`, tabla `scans` (nombre `Escaneo DD-MM-AAAA HH.MM.SS.pdf`, hora de Argentina), y avisa a la oficina (notificación `scan` → `/archivos?escaneos=<oficina>&escaneo=<id>`). Solo lo hace el backend que tiene montada la bandeja (producción): staging monta `scans` de solo lectura y no toma ni borra.
- **Staging** (comparte la base): tiene bandeja, cuentas y almacén propios; cada ambiente lista y borra solo los escaneos cuyo archivo tiene en su disco. Su `scan-inbox` va con perfil `escaneos` porque usa los mismos puertos que el de producción (SMB no admite otro puerto en las impresoras): **solo uno de los dos puede estar prendido**.
- **Accesos** (`scan_accounts`): contraseña cifrada con `secret-box.util.ts` (propósito `scan-inbox-password`) usando `BRIDGE_SECRET` (`secrets/bridge_secret.txt`, igual en staging y producción: los accesos creados al probar en staging sirven en producción), sin caracteres confusos para tipear en el panel. TICOM los crea / regenera desde la pestaña Escaneos → "Configurar impresoras" (`GET/POST /api/scans/admin/accounts`).
- **La oficina**: ver (mismo visor), descargar, renombrar (conserva la extensión), borrar (definitivo) y **Guardar en Archivos** → copia en la unidad de la oficina (ocupa su espacio, avisa como una subida) o en Mis archivos (`SharedFoldersService.upload`, que borra el archivo que recibe: se le pasa una copia). El escaneo sigue en la bandeja.
- **FortiGate**: permitir del grupo "Impresoras" a `10.98.40.24` TCP 445, 21 y 30000-30009 (relevamiento del 07/10/2026: 12 impresoras, VLAN 50 `172.21.27.0/24` y 53 `172.21.36.0/24`; la VM está en la DMZ, VLAN 51).

---

## Módulo Reservas — reglas de negocio

- Equipo compartido entre `piso_8` y `piso_6`.
- Margen de 30 min al cambiar de piso (equipo compartido).
- Bloquear período → cancela automáticamente reservas activas solapadas.
- `AYUDANTIADIREDTOS` → gestiona `piso_8`; `AYUDANTIARECTORADO` → `piso_6`.
- **Ayudantía pide sin aprobarse a sí misma** (1.8.13, 19/10/2026): todos pueden crear reservas (antes Ayudantía no tenía "Nueva"). Si quien pide es del grupo que aprueba ese piso (`selfApprovingGroup()`), la reserva nace en `pendiente_ticom` con la aprobación a su nombre; los correos son "registrada y aprobada" al solicitante y el aviso a TICOM. Para el otro piso, aprobación normal. Ayudantía ve su piso y además sus propias reservas (`orCreatorId`).
- **Avisos de videoconferencias** (`reservations-email.service.ts`): a las **20:00 del día anterior** y a las **6:30 del mismo día**, hora de Argentina (`@Cron(..., { timeZone: ZONA_ARGENTINA })`, todos los días; si no hay reservas no se envía nada). ⚠️ Hasta el 19/10/2026 era `@Cron('30 6 * * 1-5')` sin zona: el contenedor corre en UTC y llegaba a las 3:30. Destinatarios: la lista que carga TICOM en **Administración → Avisos de reservas** (`app_markers` `reservations.reminderEmails`, `GET/PUT /api/reservation-reminders`) recibe todas; si está vacía, como antes (TICOM todas, cada Ayudantía su piso). Quien pidió cada una recibe además las suyas.

---

## Docker — gotchas

- **Rebuild necesario** cuando se agregan archivos `.ts` nuevos (dist de Docker no se actualiza solo).
- ⚠️ **Índices creados a mano** (GIN, expresiones, `CREATE INDEX` en un servicio): declararlos en la entidad con `@Index('nombre', { synchronize: false })`. Si no, la sincronización de TypeORM (producción la tiene prendida) **los borra en cada arranque** y el servicio los vuelve a crear: con ~300k correos el de `search_vector` tarda minutos y el 09/10/2026 hizo fallar el pase sin corte (180 s). Además, la búsqueda se prepara en segundo plano (`MailService.prepareSearch()`): el backend atiende sin esperar los índices.
- **NUNCA `docker compose down -v`** en producción — elimina todos los volúmenes (adjuntos + BD).
- ⚠️ **Disco de la VM** (313 GB, todo en `/dev/sda1`; 19/11/2026 llegó al 100 %): `rollout.sh` y `rollout-frontend.sh` llaman al final a `scripts/docker-cleanup.sh` (imágenes sin nombre + caché de compilación de más de 7 días, y avisa si el disco pasa del 90 %). En la intranet, TICOM ve una franja roja arriba si el disco pasa del 90 % o quedan menos de 20 GB (`GET /api/health/disk`, cada 15 min desde `main-layout`). Lo grande: `mail_attachments` (65 GB) y `mail_pst` (los PST subidos; se borran desde Importar PST).
- `postgres:16-alpine` falla (arch mismatch) → usar `postgres:16`.
- Frontend: nginx escucha en puerto 80 (mapeado a 4200 en dev, 8280 en prod).
- Volúmenes prod en `/var/lib/docker/volumes/intranet2026_*/`.
- Prefijo de volumen: `intranet2026_` (nombre del directorio del proyecto).

---

## Variables de entorno — solo las no obvias

```bash
# ⚠️ Obligatorio en modo bridge (Postfix rechaza MAIL FROM:<> si está vacío):
MAIL_SMTP_FROM=DIREDTOS@MTO.GNA

# Activa bridge mode y deshabilita IMAP poller interno:
MAIL_BRIDGE_URL=http://172.21.36.104:3002
MAIL_BRIDGE_SECRET=<min-32-chars, compartido con el bridge>

# Google Workspace (service account con delegación en todo el dominio):
GOOGLE_SERVICE_ACCOUNT_PATH=/run/secrets/google-workspace-key.json
GOOGLE_WORKSPACE_ADMIN_EMAIL=mlopez@iugna.edu.ar
GOOGLE_WORKSPACE_DOMAIN=iugna.edu.ar

# LDAP: prod usa sAMAccountName, dev (OpenLDAP) usa uid:
LDAP_SEARCH_FILTER=(sAMAccountName={{username}})

# JWT mín 64 chars:
JWT_SECRET=<min-64-chars>
```

---

## Workflow de desarrollo

```bash
cd backend && npm run start:dev
cd frontend && npm start

# Deploy rápido frontend (sin rebuild Docker):
cd frontend && npx ng build
docker cp dist/frontend/browser/. intranet_frontend:/usr/share/nginx/html/

# Rebuild backend (cuando hay archivos .ts nuevos):
docker compose build backend && docker compose up -d backend

# Testuser dev: username=testuser / password=TestPass123 / role=admin
```
