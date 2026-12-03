import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as path from 'path';
import * as fs from 'fs';
import { Worker } from 'worker_threads';
import { Email, MailFolder } from '../entities/email.entity';
import { Attachment } from '../entities/attachment.entity';
import { EmailReference } from '../entities/email-reference.entity';
import { PstImportLog, PstImportStatus } from '../entities/pst-import-log.entity';
import { MailParserService } from '../mail-parser.service';
import { MailGateway } from '../mail.gateway';
import { normalizeMailText } from '../mail-text.util';
import { isOutlookDrawing } from '../outlook-drawing.util';
import { archiveHasEncrypted } from '../archive-names.util';
import { checkPstFile, explainPstError } from './pst-file-check.util';
import { resolveMessageId } from '../message-identity.util';

/** Data shape sent from the worker thread for each PST message */
interface WorkerMessageData {
  internetMessageId: string | null;
  descriptorNodeId: number;
  subject: string;
  bodyText: string;
  bodyHtml: string | null;
  fromAddress: string;
  toAddresses: string[];
  ccAddresses: string[];
  date: Date;
  isSentFolder: boolean;
  attachments: Array<{ filename: string; mimeTag: string; data: Buffer }>;
}

/**
 * Inline worker script — runs in a separate V8 thread so PST I/O never
 * blocks the main event loop (HTTP server stays responsive).
 */
const WORKER_SCRIPT = `
const { workerData, parentPort } = require('worker_threads');
const { PSTFile, PSTMessage } = require('pst-extractor');

let nextResolve = null;
parentPort.on('message', function(msg) {
  if (msg === 'next' && nextResolve) {
    var r = nextResolve; nextResolve = null; r();
  }
});

function waitNext() {
  return new Promise(function(resolve) { nextResolve = resolve; });
}

async function send(data) {
  parentPort.postMessage({ type: 'message', data: data });
  await waitNext();
}

function splitAddr(raw) {
  if (!raw || !raw.trim()) return [];
  return raw.split(/[;,]/).map(function(s) { return s.trim(); }).filter(Boolean);
}

async function processFolder(folder, isSentParent) {
  var name = (folder.displayName || '').toLowerCase();
  var isSent = isSentParent ||
    name.indexOf('sent') !== -1 ||
    name.indexOf('enviado') !== -1 ||
    name.indexOf('elementos enviados') !== -1;

  if (folder.contentCount > 0) {
    var msg = folder.getNextChild();
    while (msg !== null) {
      if (msg instanceof PSTMessage) {
        var to = [], cc = [];
        for (var i = 0; i < msg.numberOfRecipients; i++) {
          var r = msg.getRecipient(i);
          if (!r) continue;
          var addr = (r.smtpAddress || r.emailAddress || '').trim();
          if (!addr) continue;
          if (r.recipientType === 1) to.push(addr);
          else if (r.recipientType === 2) cc.push(addr);
        }
        if (to.length === 0) to = splitAddr(msg.displayTo);
        if (cc.length === 0) cc = splitAddr(msg.displayCC);

        var atts = [];
        for (var j = 0; j < msg.numberOfAttachments; j++) {
          try {
            var att = msg.getAttachment(j);
            if (!att || !att.filename) continue;
            var stream = att.fileInputStream;
            if (!stream) continue;
            var chunks = [], tmp = Buffer.alloc(8192), n = stream.read(tmp);
            while (n > 0) { chunks.push(Buffer.from(tmp.subarray(0, n))); n = stream.read(tmp); }
            atts.push({ filename: att.filename, mimeTag: att.mimeTag || 'application/octet-stream', data: Buffer.concat(chunks) });
          } catch(e) {}
        }

        await send({
          internetMessageId: (msg.internetMessageId || '').trim() || null,
          descriptorNodeId: msg.descriptorNodeId,
          subject: (msg.subject || '').trim() || '(sin asunto)',
          bodyText: (msg.body || '').trim(),
          bodyHtml: (msg.bodyHTML || '').trim() || null,
          fromAddress: (msg.senderEmailAddress || msg.senderName || '').trim(),
          toAddresses: to, ccAddresses: cc,
          date: msg.messageDeliveryTime || new Date(),
          isSentFolder: isSent,
          attachments: atts,
        });
      }
      msg = folder.getNextChild();
    }
  }

  if (folder.hasSubfolders) {
    for (var child of folder.getSubFolders()) {
      await processFolder(child, isSent);
    }
  }
}

// Cuántos elementos trae (para mostrar "N de M"): solo lee los encabezados de
// las carpetas, menos de un segundo aun en un PST de 12 GB.
function countItems(folder) {
  var n = folder.contentCount || 0;
  if (folder.hasSubfolders) {
    for (var child of folder.getSubFolders()) n += countItems(child);
  }
  return n;
}

var pstFile = new PSTFile(workerData.filePath);
var rootFolder = pstFile.getRootFolder();
try { parentPort.postMessage({ type: 'total', total: countItems(rootFolder) }); } catch (e) {}
processFolder(rootFolder, false)
  .then(function() { parentPort.postMessage({ type: 'done' }); })
  .catch(function(err) { parentPort.postMessage({ type: 'error', message: err.message }); });
`;

@Injectable()
export class PstImportService implements OnModuleInit {
  private readonly logger = new Logger(PstImportService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly mailParserService: MailParserService,
    @InjectRepository(Email)
    private readonly emailRepo: Repository<Email>,
    @InjectRepository(Attachment)
    private readonly attachmentRepo: Repository<Attachment>,
    @InjectRepository(EmailReference)
    private readonly referenceRepo: Repository<EmailReference>,
    @InjectRepository(PstImportLog)
    private readonly logRepo: Repository<PstImportLog>,
    private readonly mailGateway: MailGateway,
  ) {}

  get uploadPath(): string {
    return this.configService.get<string>('MAIL_PST_UPLOAD_PATH') ?? '/app/storage/pst';
  }

  get attachmentsPath(): string {
    return this.configService.get<string>('MAIL_ATTACHMENTS_PATH') ?? '/app/storage/attachments';
  }

  async getHistory(): Promise<PstImportLog[]> {
    return this.logRepo.find({ order: { startedAt: 'DESC' } });
  }

  onModuleInit(): void {
    // Importaciones y reprocesos que quedaron "en curso" porque el backend que los
    // hacía se reinició (un pase) o se cayó: sin latido hace 5 min, fallidos. Lo
    // revisa cualquier backend (staging comparte la base): el latido es lo que manda.
    const revisar = () =>
      this.logRepo
        .query(
          `UPDATE pst_import_logs
              SET status = 'failed', "finishedAt" = now(),
                  "errorMessage" = 'Se cortó: el backend se reinició (un pase o una caída). Volvé a tocar Importar: lo que ya entró se saltea.'
            WHERE status = 'running' AND coalesce("updatedAt", "startedAt") < now() - interval '5 minutes'
            RETURNING filename`,
        )
        .then(([filas]: [{ filename: string }[]]) => {
          for (const f of filas ?? []) this.logger.warn(`PST: "${f.filename}" figuraba en curso sin avance; marcada como cortada`);
        })
        .catch(() => undefined);
    setTimeout(revisar, 30_000).unref();
    setInterval(revisar, 2 * 60_000).unref();
  }

  /** Mientras corre una importación o un reproceso: prueba de que el backend sigue vivo. */
  private heartbeat(logId: string): () => void {
    const timer = setInterval(() => {
      void this.logRepo
        .query(`UPDATE pst_import_logs SET "updatedAt" = now() WHERE id = $1`, [logId])
        .catch(() => undefined);
    }, 60_000);
    return () => clearInterval(timer);
  }

  /**
   * Start import in background — returns immediately. `alreadyImported` si ese
   * archivo ya se importó completo (no se repite: lo de adentro ya está).
   */
  async startImport(filename: string, importedBy: string): Promise<{ alreadyImported: boolean }> {
    const filePath = path.join(this.uploadPath, filename);
    if (!fs.existsSync(filePath)) throw new NotFoundException(`No está el archivo ${filename} en el servidor`);
    const check = checkPstFile(filePath);
    if (check.problem) {
      throw new BadRequestException(`${filename}: ${check.problem}. No se puede importar: hay que subirlo de nuevo.`);
    }

    // Idempotency: skip if already completed
    const existing = await this.logRepo.findOne({
      where: { filename, status: PstImportStatus.COMPLETED },
    });
    if (existing) {
      this.logger.log(`PST ${filename} ya fue importado (completed), salteando.`);
      return { alreadyImported: true };
    }

    // Create or reset log entry
    let log = await this.logRepo.findOne({ where: { filename } });
    if (log) {
      await this.logRepo.delete(log.id);
    }
    log = await this.logRepo.save(this.logRepo.create({ filename, importedBy }));

    // Run in background — worker thread handles all PST I/O
    this.runImport(filePath, filename, log.id).catch((err) => {
      this.logger.error(`PST import background error: ${(err as Error).message}`);
    });
    return { alreadyImported: false };
  }

  /** Borra un PST subido (no su historial). No mientras se está importando. */
  async deleteFile(filename: string): Promise<void> {
    const filePath = path.join(this.uploadPath, filename);
    if (!fs.existsSync(filePath)) throw new NotFoundException(`No está el archivo ${filename} en el servidor`);
    const running = await this.logRepo.findOne({ where: { filename, status: PstImportStatus.RUNNING } });
    if (running) throw new ConflictException(`${filename} se está importando: esperá a que termine para borrarlo.`);
    const size = fs.statSync(filePath).size;
    fs.rmSync(filePath, { force: true });
    this.logger.log(`PST borrado del servidor: ${filename} (${Math.round(size / 1024 ** 2)} MB)`);
  }

  private async runImport(filePath: string, filename: string, logId: string): Promise<void> {
    const startedAt = Date.now();
    const stats = {
      totalItems: 0,
      totalProcessed: 0,
      inserted: 0,
      skippedDuplicates: 0,
      referencesResolved: 0,
      attachmentsSaved: 0,
    };

    const stopHeartbeat = this.heartbeat(logId);
    try {
      await this.processWithWorker(filePath, filename, logId, stats, startedAt);

      await this.logRepo.update(logId, {
        status: PstImportStatus.COMPLETED,
        finishedAt: new Date(),
        ...stats,
      });

      this.mailGateway.server.emit('pst_complete', {
        filename,
        totalInserted: stats.inserted,
        totalSkipped: stats.skippedDuplicates,
        referencesResolved: stats.referencesResolved,
        attachmentsSaved: stats.attachmentsSaved,
        elapsedMs: Date.now() - startedAt,
      });

      this.logger.log(
        `PST import completed: ${filename} — inserted=${stats.inserted} skipped=${stats.skippedDuplicates}`,
      );
    } catch (err) {
      const msg = explainPstError((err as Error).message);
      await this.logRepo.update(logId, {
        status: PstImportStatus.FAILED,
        finishedAt: new Date(),
        errorMessage: msg,
        ...stats,
      });
      this.mailGateway.server.emit('pst_error', { filename, errorMessage: msg });
      this.logger.error(`PST import failed: ${filename} — ${msg}`);
    } finally {
      stopHeartbeat();
    }
  }

  /**
   * Spawns a Worker thread that reads the PST file (all sync I/O stays off the
   * main thread). The worker sends one message at a time and waits for 'next'
   * before sending the next one (backpressure).
   */
  private processWithWorker(
    filePath: string,
    filename: string,
    logId: string,
    stats: Record<string, number>,
    startedAt: number,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const worker = new Worker(WORKER_SCRIPT, {
        eval: true,
        workerData: { filePath },
      });

      worker.on('message', (msg: { type: string; data?: WorkerMessageData; message?: string; total?: number }) => {
        if (msg.type === 'total') {
          stats.totalItems = msg.total ?? 0;
          void this.logRepo.update(logId, { totalItems: stats.totalItems }).catch(() => undefined);
        } else if (msg.type === 'message' && msg.data) {
          this.processMessageFromWorker(msg.data, stats)
            .then(async () => {
              stats.totalProcessed++;
              if (stats.totalProcessed % 50 === 0) {
                await this.logRepo.update(logId, { ...stats });
                this.mailGateway.server.emit('pst_progress', {
                  filename,
                  current: stats.totalProcessed,
                  total: stats.totalItems,
                  inserted: stats.inserted,
                  skipped: stats.skippedDuplicates,
                  elapsedMs: Date.now() - startedAt,
                });
              }
              worker.postMessage('next');
            })
            .catch(reject);
        } else if (msg.type === 'done') {
          resolve();
          // El lector queda escuchando 'next' para siempre: se cierra (y suelta el PST).
          void worker.terminate();
        } else if (msg.type === 'error') {
          reject(new Error(msg.message));
          void worker.terminate();
        }
      });

      worker.on('error', reject);
      // Si el lector termina sin avisar (se quedó sin memoria, PST dañado), que no
      // quede "en curso" para siempre. Después de un resolve/reject no tiene efecto.
      worker.on('exit', (code) => reject(new Error(`El lector del PST terminó inesperadamente (código ${code})`)));
    });
  }

  private async processMessageFromWorker(
    raw: WorkerMessageData,
    stats: Record<string, number>,
  ): Promise<void> {
    const data: WorkerMessageData = {
      ...raw,
      subject: normalizeMailText(raw.subject),
      bodyText: normalizeMailText(raw.bodyText),
      bodyHtml: normalizeMailText(raw.bodyHtml),
    };

    let internetMessageId =
      data.internetMessageId || `pst-${data.descriptorNodeId}-${Date.now()}`;

    // ¿Ya está? El Message-ID solo no alcanza: Outlook lo repite entre MTO
    // distintos (ver message-identity.util.ts).
    const decision = await resolveMessageId(this.emailRepo, internetMessageId, data);
    if (decision.action === 'skip') {
      stats.skippedDuplicates++;
      return;
    }
    if (decision.collidedWith) {
      this.logger.warn(
        `PST: "${data.subject}" (${data.fromAddress}) trae el mismo Message-ID que "${decision.collidedWith.subject}": ` +
        `se guarda como ${decision.messageId}`,
      );
      internetMessageId = decision.messageId;
    }

    const { mailCode, folder: detectedFolder, references } = this.mailParserService.parse(
      data.fromAddress,
      data.toAddresses,
      data.ccAddresses,
      data.bodyText,
      data.date,
      data.subject,
    );
    const folder = data.isSentFolder ? MailFolder.TX : detectedFolder;

    const email = this.emailRepo.create({
      internetMessageId,
      mailCode: mailCode ?? undefined,
      subject: data.subject,
      bodyText: data.bodyText,
      bodyHtml: data.bodyHtml ?? undefined,
      fromAddress: data.fromAddress,
      toAddresses: data.toAddresses,
      ccAddresses: data.ccAddresses,
      date: data.date,
      folder,
      isFromPstImport: true,
    });

    const saved = await this.emailRepo.save(email);

    // Save attachments
    if (!fs.existsSync(this.attachmentsPath)) {
      fs.mkdirSync(this.attachmentsPath, { recursive: true });
    }
    for (const att of data.attachments) {
      if (isOutlookDrawing(att.filename)) continue; // dibujo del cuerpo, no es un adjunto
      try {
        const safeFilename = att.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
        const storagePath = path.join(this.attachmentsPath, `${saved.id}_${safeFilename}`);
        await fs.promises.writeFile(storagePath, att.data);
        await this.attachmentRepo.save(
          this.attachmentRepo.create({
            emailId: saved.id,
            filename: att.filename,
            contentType: att.mimeTag,
            size: att.data.length,
            storagePath,
            encryptedInside: archiveHasEncrypted(att.filename, att.data),
          }),
        );
        stats.attachmentsSaved++;
      } catch {
        // Skip attachment errors silently
      }
    }

    // References
    await this.mailParserService.saveReferences(
      saved.id,
      references,
      async (code) => {
        const ref = await this.emailRepo.findOne({ where: { mailCode: code } });
        return ref?.id ?? null;
      },
    );

    if (mailCode) {
      const resolved = await this.mailParserService.resolvePendingReferences(saved.id, mailCode);
      stats.referencesResolved += resolved;
    }

    stats.inserted++;
  }

  static readonly REPROCESS_KEY = '__reprocess__';
  private static readonly BATCH = 500;

  /**
   * Inicia el reproceso de mailCodes y referencias en segundo plano (async).
   * Procesa en batches de 500 para no agotar memoria con 160k+ emails.
   * El progreso se puede consultar via getHistory() buscando filename='__reprocess__'.
   */
  async getReprocessStatus() {
    return this.logRepo.findOne({
      where: { filename: PstImportService.REPROCESS_KEY },
      order: { startedAt: 'DESC' },
    });
  }

  async reprocessReferences(): Promise<{ ok: boolean; message: string }> {
    const running = await this.logRepo.findOne({
      where: { filename: PstImportService.REPROCESS_KEY, status: PstImportStatus.RUNNING },
    });
    if (running) throw new ConflictException('Ya hay un reproceso en curso');

    let log = await this.logRepo.findOne({ where: { filename: PstImportService.REPROCESS_KEY } });
    if (log) await this.logRepo.delete(log.id);
    log = await this.logRepo.save(
      this.logRepo.create({ filename: PstImportService.REPROCESS_KEY }),
    );

    this.runReprocess(log.id).catch((err: Error) => {
      this.logger.error(`Reprocess background error: ${err.message}`);
    });

    return { ok: true, message: 'Reproceso de mailCodes iniciado en segundo plano' };
  }

  private async runReprocess(logId: string): Promise<void> {
    const BATCH = PstImportService.BATCH;
    let totalProcessed = 0;
    let mailCodesUpdated = 0;
    let referencesCreated = 0;

    const stopHeartbeat = this.heartbeat(logId);
    try {
      // === PASO 1: Actualizar mailCodes en batches ===
      let offset = 0;
      while (true) {
        const emails = await this.emailRepo.find({
          select: ['id', 'mailCode', 'bodyText', 'date', 'subject'],
          skip: offset,
          take: BATCH,
          order: { date: 'ASC' },
        });
        if (!emails.length) break;

        for (const email of emails) {
          totalProcessed++;
          if (!email.bodyText?.trim()) continue;
          const { mailCode } = this.mailParserService.extractCodes(
            email.bodyText,
            email.date,
            email.subject,
          );
          if ((mailCode ?? null) !== (email.mailCode ?? null)) {
            if (mailCode) {
              await this.emailRepo.update(email.id, { mailCode });
            } else {
              await this.emailRepo.query(
                'UPDATE emails SET "mailCode" = NULL WHERE id = $1',
                [email.id],
              );
            }
            mailCodesUpdated++;
          }
        }

        await this.logRepo.update(logId, { totalProcessed, inserted: mailCodesUpdated });
        offset += emails.length;
        if (emails.length < BATCH) break;
        await new Promise<void>((r) => setImmediate(r));
      }

      // === PASO 2: Construir mapa mailCode → id para resolución rápida ===
      const codeToId = new Map<string, string>();
      offset = 0;
      while (true) {
        const rows = await this.emailRepo.find({
          select: ['id', 'mailCode'],
          skip: offset,
          take: BATCH,
          order: { date: 'ASC' },
        });
        if (!rows.length) break;
        for (const r of rows) {
          if (r.mailCode) codeToId.set(r.mailCode, r.id);
        }
        offset += rows.length;
        if (rows.length < BATCH) break;
      }

      // === PASO 3: Borrar todas las referencias y reconstruirlas en batches ===
      await this.referenceRepo.query('DELETE FROM email_references');

      offset = 0;
      while (true) {
        const emails = await this.emailRepo.find({
          select: ['id', 'mailCode', 'bodyText', 'date', 'subject'],
          skip: offset,
          take: BATCH,
          order: { date: 'ASC' },
        });
        if (!emails.length) break;

        for (const email of emails) {
          if (!email.bodyText?.trim()) continue;
          const { references } = this.mailParserService.extractCodes(
            email.bodyText,
            email.date,
            email.subject,
          );
          if (!references.length) continue;
          await this.mailParserService.saveReferences(
            email.id,
            references,
            async (code) => codeToId.get(code) ?? null,
          );
          referencesCreated += references.length;
        }

        await this.logRepo.update(logId, { referencesResolved: referencesCreated });
        offset += emails.length;
        if (emails.length < BATCH) break;
        await new Promise<void>((r) => setImmediate(r));
      }

      await this.logRepo.update(logId, {
        status: PstImportStatus.COMPLETED,
        finishedAt: new Date(),
        totalProcessed,
        inserted: mailCodesUpdated,
        referencesResolved: referencesCreated,
      });

      this.logger.log(
        `Reprocess completado: mailCodesUpdated=${mailCodesUpdated} referencesCreated=${referencesCreated}`,
      );
    } catch (err) {
      await this.logRepo.update(logId, {
        status: PstImportStatus.FAILED,
        finishedAt: new Date(),
        errorMessage: (err as Error).message,
        totalProcessed,
      });
      this.logger.error(`Reprocess fallido: ${(err as Error).message}`);
    } finally {
      stopHeartbeat();
    }
  }
}
