'use strict';

const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const nodemailer = require('nodemailer');
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const SENT_FOLDER_NAMES = [
  'sent', 'sent items', 'sent messages',
  'enviados', 'elementos enviados',
  '[gmail]/sent mail',
];

const STATE_FILE = path.join(__dirname, 'state.json');

// Pedido de volver a leer mensajes ya pasados (que el backend rechazó o que se
// saltearon), sin mover lastUid: { "INBOX": [267228, 270571] }. Se crea a mano
// (también por \\172.21.36.104\c$) y el puente lo atiende en el ciclo siguiente;
// lo que se ingresa o el backend rechaza sale de la lista, y al vaciarse se borra.
const REINGEST_FILE = path.join(__dirname, 'reingest.json');

// Tope de mensajes por ciclo. Evita mantener una conexión IMAP abierta durante
// horas al recuperar un atraso grande — el servidor la corta (ECONNRESET) y se
// pierde el lote entero. El resto continúa en el ciclo siguiente.
const MAX_MESSAGES_PER_CYCLE = 50;

// Ciclos que se reintenta un mismo UID antes de saltearlo. Sin este tope, un
// correo que falla siempre (mal formado, rechazado por el backend) trabaría la
// cola entera. Al saltearlo queda constancia en el log con ATENCIÓN.
const MAX_UID_RETRIES = 5;

// Revisión del buzón (ver _auditMailbox): tiempo máximo por ciclo, así el
// correo nuevo no espera mientras se revisa un rango largo (sigue en el
// ciclo siguiente desde donde quedó).
const AUDIT_BUDGET_MS = 4 * 60 * 1000;
// Revisión nocturna automática: desde las 3 (hora de Argentina), los últimos días.
const NIGHTLY_AUDIT_HOUR = 3;
const NIGHTLY_AUDIT_DAYS = 7;
// Carpetas que no se revisan: borradores, bandeja de salida, correo no deseado y
// la papelera (03/12/2026: la primera revisión trajo de "Elementos eliminados"
// pruebas de Outlook, avisos de "Sin entregar" y borradores descartados).
const AUDIT_SKIP_NAMES = ['borrador', 'draft', 'outbox', 'bandeja de salida', 'junk', 'no deseado', 'spam',
  'eliminad', 'deleted', 'papelera', 'trash'];

/** Fecha (AAAA-MM-DD) y hora en Argentina (UTC-3, sin horario de verano). */
function argentinaNow(offsetDays = 0) {
  const d = new Date(Date.now() - 3 * 3600 * 1000 + offsetDays * 86400 * 1000);
  return { date: d.toISOString().slice(0, 10), hour: d.getUTCHours() };
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    // non-fatal — will retry saving on next cycle
  }
}

function requestBackend(backendUrl, secret, method, path, payload) {
  return new Promise((resolve, reject) => {
    const body = payload ? JSON.stringify(payload) : null;
    const url = new URL(backendUrl + path);
    const lib = url.protocol === 'https:' ? https : http;

    const headers = { Authorization: `Bearer ${secret}` };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }

    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname,
        method,
        headers,
        timeout: 30000,
        rejectUnauthorized: false,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          resolve({ status: res.statusCode, body: data });
        });
      },
    );

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Backend request timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

function postToBackend(backendUrl, secret, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const url = new URL(backendUrl + '/api/mail/bridge/ingest');
    const lib = url.protocol === 'https:' ? https : http;

    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${secret}`,
        },
        timeout: 30000,
        rejectUnauthorized: false,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { resolve(JSON.parse(data)); }
            catch { resolve({ ok: true }); }
          } else {
            // Se adjunta el status para que el llamador distinga un rechazo del
            // mensaje (4xx) de una falla de infraestructura (5xx).
            const err = new Error(`Backend responded ${res.statusCode}: ${data}`);
            err.statusCode = res.statusCode;
            reject(err);
          }
        });
      },
    );

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Backend request timeout')); });
    req.write(body);
    req.end();
  });
}

/**
 * Si una parte del correo pertenece al cuerpo y no es un adjunto del MTO:
 * - `related`: está dentro de multipart/related, junto al HTML (imágenes
 *   incrustadas, dibujos de Outlook image001.emz, logos de la firma). mailparser
 *   la marca así y avisa que no se ofrezca para descargar.
 * - incrustada con Content-ID (`cid:`) y disposición inline;
 * - imagen inline o con Content-ID (la regla anterior, se mantiene).
 * Los adjuntos que alguien agregó vienen en multipart/mixed con disposición
 * "attachment": esos pasan siempre.
 */
function isBodyPart(att) {
  if (att.related) return true;
  const inline = att.contentDisposition === 'inline';
  if (att.cid && inline) return true;
  const isImage = (att.contentType || '').startsWith('image/');
  return isImage && (inline || !!att.cid);
}

class ImapPoller {
  constructor(config, logger) {
    this.config = config;
    this.log = logger;
    this.timer = null;
    this.running = false;
    this.state = loadState();
    this.log(`Loaded UID state: ${JSON.stringify(this.state)}`);
  }

  start() {
    this.running = true;
    this.log('IMAP poller starting...');
    this._poll();
  }

  stop() {
    this.running = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
  }

  _schedule() {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this._poll();
    }, this.config.pollIntervalMs);
  }

  async _poll() {
    // Procesar envíos pendientes primero (no requiere conexión IMAP)
    await this._pollPendingSends();

    const client = new ImapFlow({
      host: this.config.imap.host,
      port: this.config.imap.port,
      secure: this.config.imap.tls,
      auth: { user: this.config.imap.user, pass: this.config.imap.password },
      tls: { rejectUnauthorized: false },
      logger: false,
    });

    // ImapFlow emite 'error' de forma asíncrona. Sin un listener, Node tumba el
    // proceso entero (ej. ECONNRESET si el servidor corta la conexión). Se loguea
    // acá y el try/catch de abajo se encarga del rechazo de la operación en curso.
    client.on('error', (err) => {
      this.log(`IMAP client error: ${err.message}`);
    });

    try {
      await client.connect();
      await this._fetchFromMailbox(client, 'INBOX', false);
      await this._fetchFromSent(client);
      await this._reingestRequested(client);
      await this._nightlyAudit(client);
      await client.logout();
    } catch (err) {
      // imapflow informa cualquier NO/BAD del servidor como "Command failed":
      // el motivo real está en estos campos. executedCommand no se registra
      // entero porque en un LOGIN incluye la contraseña; solo su nombre.
      const detalle = [
        err.authenticationFailed && 'LOGIN RECHAZADO: revisar usuario/contraseña de la cuenta en el .env',
        err.responseStatus && `estado: ${err.responseStatus}`,
        err.responseText && `servidor: ${err.responseText}`,
        err.serverResponseCode && `código: ${err.serverResponseCode}`,
        err.executedCommand && `comando: ${String(err.executedCommand).split(' ')[1] || '?'}`,
      ].filter(Boolean).join(' | ');
      this.log(`IMAP poll error: ${err.message}${detalle ? ` | ${detalle}` : ''} | stack: ${err.stack}`);
      try { await client.logout(); } catch { /* ignore */ }
    }

    this._schedule();
  }

  async _pollPendingSends() {
    try {
      const res = await requestBackend(
        this.config.backendUrl,
        this.config.secret,
        'GET',
        '/api/mail/bridge/next-send',
        null,
      );

      if (res.status !== 200) return;

      let pending;
      try { pending = JSON.parse(res.body); } catch { return; }
      if (!pending || !pending.id) return;

      this.log(`Processing pending send id=${pending.id} subject="${pending.subject}"`);

      try {
        const transporter = nodemailer.createTransport({
          host: this.config.smtp.host,
          port: this.config.smtp.port,
          secure: false,
          auth: { user: this.config.smtp.user, pass: this.config.smtp.password },
          tls: { rejectUnauthorized: false },
        });

        const attachments = (pending.attachments || []).map((a) => ({
          filename: a.filename,
          contentType: a.contentType,
          content: Buffer.from(a.base64, 'base64'),
        }));

        const info = await transporter.sendMail({
          from: pending.fromAddr,
          to: pending.to.join(', '),
          cc: pending.cc?.length ? pending.cc.join(', ') : undefined,
          bcc: pending.bcc?.length ? pending.bcc.join(', ') : undefined,
          subject: pending.subject,
          text: pending.bodyText,
          html: pending.bodyHtml || undefined,
          attachments,
        });

        this.log(`Sent id=${pending.id} → messageId: ${info.messageId}`);

        await requestBackend(
          this.config.backendUrl,
          this.config.secret,
          'POST',
          '/api/mail/bridge/send-done',
          { id: pending.id, messageId: info.messageId },
        );
      } catch (err) {
        this.log(`SMTP send error id=${pending.id}: ${err.message}`);
        await requestBackend(
          this.config.backendUrl,
          this.config.secret,
          'POST',
          '/api/mail/bridge/send-done',
          { id: pending.id, error: err.message },
        ).catch(() => {});
      }
    } catch (err) {
      this.log(`_pollPendingSends error: ${err.message}`);
    }
  }

  async _fetchFromSent(client) {
    try {
      const list = await client.list();
      const sentBox = list.find((m) => {
        const name = (m.path || m.name || '').toLowerCase();
        return SENT_FOLDER_NAMES.some((s) => name.includes(s));
      });
      if (!sentBox) return;
      await this._fetchFromMailbox(client, sentBox.path || sentBox.name, true);
    } catch (err) {
      this.log(`Sent folder error: ${err.message}`);
    }
  }

  async _reingestRequested(client) {
    let pedido;
    try {
      pedido = JSON.parse(fs.readFileSync(REINGEST_FILE, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      if (err.code !== 'ENOENT') this.log(`reingest.json ilegible (${err.message}) — se ignora`);
      return;
    }

    const quedan = {};
    if (Array.isArray(pedido?.sinTexto) && pedido.sinTexto.length) {
      await this._reingestWithoutText(client, pedido.sinTexto);
    }
    // { "revisar": { "desde": "2026-04-28", "hasta": "2026-12-03" } }
    if (pedido?.revisar && typeof pedido.revisar === 'object') {
      const r = pedido.revisar;
      const res = await this._auditMailbox(client, r.desde, r.hasta || argentinaNow().date, r.avance, 'Revisar');
      if (!res.done) quedan.revisar = { desde: r.desde, hasta: r.hasta, avance: res.avance };
    }
    for (const [mailbox, uids] of Object.entries(pedido || {})) {
      if (mailbox === 'sinTexto' || mailbox === 'revisar' || !Array.isArray(uids) || !uids.length) continue;
      let lock;
      try {
        lock = await client.getMailboxLock(mailbox);
      } catch (err) {
        this.log(`Releer: no se pudo abrir ${mailbox} (${err.message}) — se descarta el pedido`);
        continue;
      }
      try {
        for (const uid of uids.map(Number)) {
          // El INBOX se archiva en pocos días: si el mensaje ya no está, no se
          // puede releer desde acá (habría que buscarlo con "sinTexto").
          // Con FETCH y no con SEARCH: este servidor no responde los SEARCH.
          const existe = await client.fetchOne(String(uid), { uid: true }, { uid: true });
          if (!existe) {
            this.log(`Releer uid=${uid} de ${mailbox}: ya no está en esa carpeta (¿archivado?) — se descarta`);
            if (this.state.__retries) delete this.state.__retries[`${mailbox}:${uid}`];
            continue;
          }
          const resultado = await this._processMessage(client, uid, mailbox !== 'INBOX');
          if (resultado === 'infra') {
            (quedan[mailbox] = quedan[mailbox] || []).push(uid);
            this.log(`Releer uid=${uid} de ${mailbox}: falla de infraestructura, se reintenta en el próximo ciclo`);
            continue;
          }
          this.log(`Releer uid=${uid} de ${mailbox}: ${resultado === 'ok' ? 'listo' : resultado === 'dup' ? 'ya estaba en la intranet' : 'el backend lo rechazó de nuevo (ver el error de arriba)'}`);
          if (this.state.__retries) delete this.state.__retries[`${mailbox}:${uid}`];
        }
      } finally {
        lock.release();
      }
    }

    saveState(this.state);
    try {
      if (Object.keys(quedan).length) fs.writeFileSync(REINGEST_FILE, JSON.stringify(quedan), 'utf8');
      else fs.unlinkSync(REINGEST_FILE);
    } catch (err) {
      this.log(`No se pudo actualizar reingest.json: ${err.message}`);
    }
  }

  /**
   * { "sinTexto": ["2026-09-02"] }: busca en TODAS las carpetas (salvo
   * borradores y correo no deseado) los mensajes de ese día que no tienen parte
   * de texto —los que el backend rechazaba antes del 27/10/2026— y los ingresa.
   * Sirve aunque ya se hayan archivado (el UID del INBOX ya no existe). Lo que
   * ya está en la base se saltea solo (Message-ID). Se hace una sola vez: si algo
   * falla queda en el log y se vuelve a pedir.
   */
  async _reingestWithoutText(client, fechas) {
    let carpetas;
    try {
      carpetas = (await client.list()).filter((m) =>
        !(m.flags && m.flags.has && m.flags.has('\\Noselect')) &&
        !['\\Drafts', '\\Junk'].includes(m.specialUse));
    } catch (err) {
      this.log(`Buscar sin texto: no se pudieron listar las carpetas (${err.message})`);
      return;
    }

    for (const fecha of fechas) {
      // El día en hora de Argentina (fecha de llegada, INTERNALDATE).
      const desde = new Date(`${fecha}T00:00:00-03:00`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(desde.getTime())) {
        this.log(`Buscar sin texto: fecha inválida "${fecha}" (usar AAAA-MM-DD) — se descarta`);
        continue;
      }
      const hasta = new Date(desde.getTime() + 24 * 3600 * 1000);
      let revisados = 0;
      let encontrados = 0;
      let falla = false;

      for (const carpeta of carpetas) {
        const nombre = carpeta.path;
        const esEnviados = SENT_FOLDER_NAMES.some((s) => nombre.toLowerCase().includes(s));
        let lock;
        try {
          lock = await client.getMailboxLock(nombre);
        } catch {
          continue;
        }
        try {
          // Este servidor no responde los SEARCH (imapflow lo devuelve como
          // "ningún resultado"): se recorre la fecha de llegada de cada mensaje.
          const uids = [];
          if (client.mailbox && client.mailbox.exists > 0) {
            for await (const m of client.fetch('1:*', { uid: true, internalDate: true })) {
              if (m.internalDate >= desde && m.internalDate < hasta) uids.push(m.uid);
            }
          }
          for (const uid of uids) {
            revisados++;
            const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
            if (!msg?.source) { falla = true; continue; }
            const parsed = await simpleParser(msg.source);
            if ((parsed.text || '').trim()) continue;
            encontrados++;
            this.log(`Buscar sin texto ${fecha}: ${nombre} uid=${uid} "${parsed.subject || '(sin asunto)'}" ${parsed.messageId || '(sin Message-ID)'}`);
            const resultado = await this._processMessage(client, uid, esEnviados);
            if (resultado === 'infra') falla = true;
          }
        } catch (err) {
          this.log(`Buscar sin texto ${fecha}: error en ${nombre} (${err.message})`);
          falla = true;
        } finally {
          lock.release();
        }
      }

      this.log(`Buscar sin texto ${fecha}: ${revisados} mensaje(s) de ese día revisados en ${carpetas.length} carpeta(s), ${encontrados} sin texto${falla ? ' — hubo fallas (ver arriba): volver a pedirlo' : ''}`);
    }
  }

  /**
   * Revisión del buzón: recorre TODAS las carpetas (salvo borradores, bandeja
   * de salida y no deseado), toma los mensajes que llegaron entre esas fechas
   * (hora de Argentina) y le pregunta a la intranet cuáles no tiene
   * (POST /api/mail/bridge/missing, con Message-ID, asunto, remitente y fecha).
   * Solo esos se bajan completos y se ingresan.
   *
   * Por qué (03/12/2026): el puente solo mira el INBOX y Enviados por UID. Un
   * MTO que se archiva antes de que el puente lo lea, o que la intranet
   * descartó (Message-ID repetido: UOM 1443/26), se perdía sin que nadie lo
   * notara. Esto los encuentra estén donde estén.
   *
   * Trabaja como mucho AUDIT_BUDGET_MS por ciclo; `avance` dice dónde sigue:
   * { hechas: [carpetas terminadas], carpeta, uid: último revisado }.
   * Devuelve { done, avance }.
   */
  async _auditMailbox(client, desdeStr, hastaStr, avance, etiqueta) {
    const valida = (f) => typeof f === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f);
    if (!valida(desdeStr) || !valida(hastaStr)) {
      this.log(`${etiqueta}: fechas inválidas (usar AAAA-MM-DD en "desde" y "hasta") — se descarta el pedido`);
      return { done: true };
    }
    const desde = new Date(`${desdeStr}T00:00:00-03:00`);
    const hasta = new Date(new Date(`${hastaStr}T00:00:00-03:00`).getTime() + 86400 * 1000);
    const limite = Date.now() + AUDIT_BUDGET_MS;
    const prog = {
      hechas: Array.isArray(avance?.hechas) ? [...avance.hechas] : [],
      carpeta: avance?.carpeta || null,
      uid: Number(avance?.uid) || 0,
      revisados: Number(avance?.revisados) || 0,
      faltaban: Number(avance?.faltaban) || 0,
      ingresados: Number(avance?.ingresados) || 0,
    };
    if (!prog.hechas.length && !prog.carpeta) {
      this.log(`${etiqueta}: empieza la revisión del buzón del ${desdeStr} al ${hastaStr}`);
    }

    let carpetas;
    try {
      carpetas = (await client.list()).filter((m) => {
        if (m.flags && m.flags.has && m.flags.has('\\Noselect')) return false;
        if (['\\Drafts', '\\Junk', '\\Trash'].includes(m.specialUse)) return false;
        const nombre = (m.path || '').toLowerCase();
        return !AUDIT_SKIP_NAMES.some((s) => nombre.includes(s));
      });
    } catch (err) {
      this.log(`${etiqueta}: no se pudieron listar las carpetas (${err.message}) — sigue en el próximo ciclo`);
      return { done: false, avance: prog };
    }

    const direccion = (lista) => {
      const a = Array.isArray(lista) ? lista[0] : null;
      return (a && (a.address || a.name)) || '';
    };

    for (const carpeta of carpetas) {
      const nombre = carpeta.path;
      if (prog.hechas.includes(nombre)) continue;
      const esEnviados = SENT_FOLDER_NAMES.some((s) => nombre.toLowerCase().includes(s));
      const desdeUid = prog.carpeta === nombre ? prog.uid : 0;
      let lock;
      try {
        lock = await client.getMailboxLock(nombre);
      } catch {
        prog.hechas.push(nombre);
        continue;
      }
      try {
        // Este servidor no responde los SEARCH: se recorre la fecha de llegada.
        const uids = [];
        if (client.mailbox && client.mailbox.exists > 0) {
          for await (const m of client.fetch('1:*', { uid: true, internalDate: true })) {
            if (m.uid > desdeUid && m.internalDate >= desde && m.internalDate < hasta) uids.push(m.uid);
          }
        }
        uids.sort((a, b) => a - b);

        for (let i = 0; i < uids.length; i += 200) {
          if (Date.now() > limite) {
            this.log(`${etiqueta}: pausa (tiempo del ciclo) en ${nombre} — sigue en el próximo ciclo. Hasta acá: ${prog.revisados} revisados, ${prog.ingresados} ingresados`);
            return { done: false, avance: prog };
          }
          const tanda = uids.slice(i, i + 200);
          const sobres = [];
          for await (const m of client.fetch(tanda.join(','), { uid: true, envelope: true }, { uid: true })) {
            sobres.push(m);
          }
          sobres.sort((a, b) => a.uid - b.uid);
          const items = sobres.map((m) => ({
            messageId: m.envelope?.messageId || null,
            subject: m.envelope?.subject || '(sin asunto)',
            fromAddress: direccion(m.envelope?.from),
            date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : null,
            isSentFolder: esEnviados,
          }));
          const res = await requestBackend(this.config.backendUrl, this.config.secret, 'POST', '/api/mail/bridge/missing', { items });
          if (res.status === 404) {
            this.log(`${etiqueta}: la intranet todavía no tiene la revisión (falta actualizar el backend) — se reintenta más tarde`);
            return { done: false, avance: prog, sinEndpoint: true };
          }
          if (res.status < 200 || res.status >= 300) throw new Error(`la intranet respondió ${res.status} a la revisión`);
          const faltan = (JSON.parse(res.body).missing || []).map(Number);
          prog.revisados += sobres.length;

          for (const idx of faltan) {
            const m = sobres[idx];
            if (!m) continue;
            prog.faltaban++;
            this.log(`${etiqueta}: no está en la intranet → ${nombre} uid=${m.uid} "${items[idx].subject}" de ${items[idx].fromAddress} (${items[idx].date || 'sin fecha'}) ${items[idx].messageId || '(sin Message-ID)'}`);
            const resultado = await this._processMessage(client, m.uid, esEnviados);
            if (resultado === 'infra') throw new Error(`falla al ingresar uid=${m.uid}`);
            if (resultado === 'ok') prog.ingresados++;
          }
          prog.carpeta = nombre;
          prog.uid = tanda[tanda.length - 1];
        }
        prog.hechas.push(nombre);
        prog.carpeta = null;
        prog.uid = 0;
      } catch (err) {
        this.log(`${etiqueta}: error en ${nombre} (${err.message}) — sigue en el próximo ciclo desde ahí`);
        return { done: false, avance: prog };
      } finally {
        lock.release();
      }
    }

    this.log(`${etiqueta}: terminada la revisión del ${desdeStr} al ${hastaStr}: ${prog.revisados} mensaje(s) en ${carpetas.length} carpeta(s); faltaban ${prog.faltaban}, ingresados ${prog.ingresados}${prog.faltaban > prog.ingresados ? ' (los demás ya estaban o el backend los rechazó: ver arriba)' : ''}`);
    return { done: true, avance: prog };
  }

  /**
   * Revisión nocturna: una vez por día, desde las 3 (hora de Argentina),
   * revisa los últimos NIGHTLY_AUDIT_DAYS días de todas las carpetas. Si un MTO
   * se archivó antes de que el puente lo viera, entra a más tardar esa noche.
   */
  async _nightlyAudit(client) {
    const ahora = argentinaNow();
    if (ahora.hour < NIGHTLY_AUDIT_HOUR) return;
    const estado = this.state.__revisionNocturna || {};
    if (estado.fecha === ahora.date && estado.terminada) return;

    const enCurso = estado.fecha === ahora.date ? estado.avance : null;
    const desde = argentinaNow(-NIGHTLY_AUDIT_DAYS).date;
    const res = await this._auditMailbox(client, desde, ahora.date, enCurso, 'Revisión nocturna');
    // Sin la revisión en el backend (todavía no actualizado): no se insiste hasta mañana.
    this.state.__revisionNocturna = {
      fecha: ahora.date,
      terminada: res.done || !!res.sinEndpoint,
      avance: res.done ? undefined : res.avance,
    };
    saveState(this.state);
  }

  async _fetchFromMailbox(client, mailbox, isSentFolder) {
    const lock = await client.getMailboxLock(mailbox);
    try {
      const lastUid = this.state[mailbox] || 0;
      const uidRange = `${lastUid + 1}:*`;

      const uids = [];
      for await (const msg of client.fetch(uidRange, { uid: true }, { uid: true })) {
        // Algunos servidores IMAP, cuando el rango "N:*" empieza por encima del UID
        // más alto existente, devuelven igual el último mensaje en vez de nada.
        // Se descarta acá para no re-procesar el mismo mensaje en cada ciclo.
        if (msg.uid > lastUid) uids.push(msg.uid);
      }

      if (uids.length === 0) return;

      uids.sort((a, b) => a - b);
      this.log(`Found ${uids.length} new message(s) in ${mailbox} (lastUid=${lastUid})`);

      if (uids.length > MAX_MESSAGES_PER_CYCLE) {
        this.log(`Procesando ${MAX_MESSAGES_PER_CYCLE} de ${uids.length} en este ciclo; el resto sigue en el próximo`);
        uids.length = MAX_MESSAGES_PER_CYCLE;
      }

      // El UID solo avanza hasta el último mensaje subido con éxito. Un fallo
      // corta el lote acá y se retoma en el ciclo siguiente, en vez de darlo por
      // procesado y perderlo para siempre.
      if (!this.state.__retries) this.state.__retries = {};

      let processedUpTo = lastUid;
      for (const uid of uids) {
        const retryKey = `${mailbox}:${uid}`;
        const resultado = await this._processMessage(client, uid, isSentFolder);

        // Falla de infraestructura (backend caído, red, IMAP): se corta el lote y se
        // reintenta indefinidamente. NO cuenta como intento — si contara, una caída
        // prolongada del backend descartaría todo el correo que llegue mientras dure.
        if (resultado === 'infra') {
          this.log(`Deteniendo lote de ${mailbox} en uid=${uid} — falla de infraestructura, se reintentará sin límite`);
          break;
        }

        // El backend rechazó el mensaje (4xx): el problema es del correo en sí.
        // Se reintenta unas veces y, si insiste, se saltea para no trabar la cola.
        if (resultado === 'bad') {
          const intentos = (this.state.__retries[retryKey] ?? 0) + 1;

          if (intentos >= MAX_UID_RETRIES) {
            this.log(`ATENCIÓN: el backend rechazó uid=${uid} de ${mailbox} ${intentos} veces — se saltea para no trabar la cola`);
            delete this.state.__retries[retryKey];
            processedUpTo = uid;
            this.state[mailbox] = processedUpTo;
            saveState(this.state);
            continue;
          }

          this.state.__retries[retryKey] = intentos;
          saveState(this.state);
          this.log(`Deteniendo lote de ${mailbox} en uid=${uid} (rechazo ${intentos}/${MAX_UID_RETRIES}) — se reintentará en el próximo ciclo`);
          break;
        }

        delete this.state.__retries[retryKey];
        processedUpTo = uid;
        // Se persiste el avance mensaje a mensaje: si el proceso se cae a mitad de
        // un lote largo, al reiniciar retoma desde acá en vez de rehacerlo entero.
        this.state[mailbox] = processedUpTo;
        saveState(this.state);
      }

      if (processedUpTo !== lastUid) {
        this.log(`Updated lastUid for ${mailbox}: ${processedUpTo}`);
      }
    } finally {
      lock.release();
    }
  }

  async _processMessage(client, uid, isSentFolder) {
    try {
      const rawResult = await client.fetchOne(String(uid), { source: true }, { uid: true });
      if (!rawResult?.source) {
        // Pasa cuando la conexión está degradada. NO es un éxito: darlo por
        // procesado saltea el correo para siempre.
        this.log(`fetchOne uid=${uid} no devolvió contenido — se reintentará`);
        return 'infra';
      }

      const parsed = await simpleParser(rawResult.source);
      const internetMessageId = parsed.messageId || `uid-${uid}-${Date.now()}`;

      const from = this._extractAddress(parsed.from);
      const toList = this._extractAddressList(parsed.to);
      const ccList = this._extractAddressList(parsed.cc);

      // Solo los adjuntos propios del MTO: lo que va dentro del cuerpo (imágenes y
      // dibujos de Outlook como image001.emz, logos de la firma) no es un adjunto.
      const bodyParts = (parsed.attachments || []).filter(isBodyPart);
      if (bodyParts.length) {
        this.log(`uid=${uid}: ${bodyParts.length} parte(s) del cuerpo omitidas como adjunto: ${bodyParts.map((a) => a.filename || a.contentType).join(', ')}`);
      }
      const attachments = (parsed.attachments || [])
        .filter((att) => !isBodyPart(att))
        .map((att) => ({
          filename: att.filename || 'attachment',
          contentType: att.contentType || 'application/octet-stream',
          base64: att.content.toString('base64'),
        }));

      const payload = {
        internetMessageId,
        subject: parsed.subject || '(sin asunto)',
        fromAddress: from,
        toAddresses: toList,
        ccAddresses: ccList,
        bodyText: parsed.text || '',
        bodyHtml: parsed.html || undefined,
        date: (parsed.date || new Date()).toISOString(),
        isSentFolder,
        attachments,
      };

      const respuesta = await postToBackend(this.config.backendUrl, this.config.secret, payload);
      // La intranet lo da por repetido: decirlo así (hasta el 03/12/2026 se
      // anotaba "Ingested" igual y un MTO descartado parecía ingresado).
      if (respuesta && respuesta.skipped) {
        this.log(`Ya estaba en la intranet uid=${uid} "${payload.subject}" <${internetMessageId}>`);
        return 'dup';
      }
      this.log(`Ingested uid=${uid} <${internetMessageId}>`);
      return 'ok';
    } catch (err) {
      this.log(`processMessage uid=${uid} error: ${err.message}`);
      // Solo un rechazo explícito del backend (4xx) es atribuible al mensaje.
      // Todo lo demás — red, timeouts, 5xx, IMAP — es infraestructura y debe
      // reintentarse indefinidamente: si no, una caída del backend hace perder
      // todos los correos que lleguen mientras dure.
      const esDelMensaje = err.statusCode >= 400 && err.statusCode < 500;
      return esDelMensaje ? 'bad' : 'infra';
    }
  }

  _extractAddress(from) {
    if (!from) return '';
    const addr = Array.isArray(from) ? from[0] : from;
    if (!addr) return '';
    const first = addr.value?.[0];
    return first?.address || first?.name || '';
  }

  _extractAddressList(field) {
    if (!field) return [];
    const list = Array.isArray(field) ? field : [field];
    return list.flatMap((g) =>
      (g.value || []).map((a) => a.address || a.name || '').filter(Boolean),
    );
  }
}

module.exports = { ImapPoller };
