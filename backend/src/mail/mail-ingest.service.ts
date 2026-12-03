import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as fs from 'fs';
import * as path from 'path';

import { MailParserService } from './mail-parser.service';
import { Email, MailFolder } from './entities/email.entity';
import { Attachment } from './entities/attachment.entity';
import { EmailReference } from './entities/email-reference.entity';
import { IMailGateway } from './imap-poller.service';
import { htmlToPlainText, normalizeMailText } from './mail-text.util';
import { expandTnef } from './tnef.util';
import { isOutlookDrawing } from './outlook-drawing.util';
import { archiveHasEncrypted } from './archive-names.util';
import { MailAlertsService } from './mail-alerts.service';
import { resolveMessageId } from './message-identity.util';

export interface IngestData {
  internetMessageId: string;
  subject: string;
  fromAddress: string;
  toAddresses: string[];
  ccAddresses: string[];
  bodyText: string;
  bodyHtml?: string | null;
  date: Date;
  isSentFolder: boolean;
  attachments: Array<{ filename: string; contentType: string; data: Buffer }>;
  /**
   * Restauración desde el respaldo de Drive (mto-backup/restore.ts): no avisa a
   * nadie (ni campanita, ni "Mis alertas", ni la lista en vivo) y toma la fecha
   * del MTO como fecha de ingreso, así lo viejo no aparece como "no leído".
   */
  restore?: boolean;
}

export interface MissingCheckItem {
  messageId?: string | null;
  subject?: string | null;
  fromAddress?: string | null;
  date?: string | null;
  isSentFolder?: boolean;
}

export interface IngestResult {
  saved: Email | null;
  skipped: boolean;
}

@Injectable()
export class MailIngestService {
  private readonly logger = new Logger(MailIngestService.name);
  private mailGateway: IMailGateway | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly mailParserService: MailParserService,
    @InjectRepository(Email)
    private readonly emailRepo: Repository<Email>,
    @InjectRepository(Attachment)
    private readonly attachmentRepo: Repository<Attachment>,
    @InjectRepository(EmailReference)
    private readonly referenceRepo: Repository<EmailReference>,
    @Optional() private readonly alerts?: MailAlertsService,
  ) {}

  setGateway(gateway: IMailGateway): void {
    this.mailGateway = gateway;
  }

  async ingest(raw: IngestData): Promise<IngestResult> {
    // Antes que nada: la deduplicación y la detección del mailCode tienen que
    // ver el texto ya corregido, no los caracteres de control.
    // Un MTO puede llegar sin parte de texto (solo HTML, o solo adjuntos): se
    // saca el texto del HTML y, si tampoco hay, queda vacío pero se guarda.
    const data: IngestData = {
      ...raw,
      subject: normalizeMailText(raw.subject),
      bodyText: normalizeMailText(raw.bodyText?.trim() ? raw.bodyText : htmlToPlainText(raw.bodyHtml)),
      bodyHtml: normalizeMailText(raw.bodyHtml),
    };

    // ¿Ya está? No alcanza con el Message-ID: Outlook lo repite entre MTO
    // distintos (UOM 1443/26 se perdió así el 01/12/2026). Ver message-identity.util.ts.
    const decision = await resolveMessageId(this.emailRepo, data.internetMessageId, data);
    if (decision.action === 'skip') {
      this.logger.debug(`Ya estaba: "${data.subject}" <${data.internetMessageId}>`);
      return { saved: null, skipped: true };
    }
    if (decision.collidedWith) {
      this.logger.warn(
        `Message-ID repetido con otro MTO: "${data.subject}" (${data.fromAddress}) trae el mismo ID que ` +
        `"${decision.collidedWith.subject}" del ${new Date(decision.collidedWith.date).toISOString().slice(0, 10)}: ` +
        `se guarda como ${decision.messageId}`,
      );
      data.internetMessageId = decision.messageId;
    }

    // Deduplication for sent emails: Outlook and the SMTP relay both store a copy
    // in the Sent folder with slightly different Message-IDs. Skip if an email with
    // the same subject + fromAddress + date already exists in TX.
    if (data.isSentFolder) {
      const sentDuplicate = await this.emailRepo.findOne({
        where: {
          folder: MailFolder.TX,
          subject: data.subject,
          fromAddress: data.fromAddress,
          date: data.date,
        },
      });
      if (sentDuplicate) {
        this.logger.debug(
          `Skipped duplicate sent email "${data.subject}" (existing id: ${sentDuplicate.id})`,
        );
        return { saved: sentDuplicate, skipped: true };
      }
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
      internetMessageId: data.internetMessageId,
      mailCode: mailCode ?? undefined,
      subject: data.subject,
      bodyText: data.bodyText,
      bodyHtml: data.bodyHtml ?? undefined,
      fromAddress: data.fromAddress,
      toAddresses: data.toAddresses,
      ccAddresses: data.ccAddresses,
      date: data.date,
      folder,
      isFromPstImport: false,
    });

    const saved = await this.emailRepo.save(email);

    // winmail.dat (Outlook en "Texto enriquecido"): se guardan los archivos de adentro.
    // Los dibujos de Outlook (image001.emz) no son adjuntos: no se guardan.
    await this.saveAttachments(
      saved,
      expandTnef(data.attachments).filter((a) => !isOutlookDrawing(a.filename)),
    );

    await this.mailParserService.saveReferences(
      saved.id,
      references,
      async (code) => {
        const ref = await this.emailRepo.findOne({ where: { mailCode: code } });
        return ref?.id ?? null;
      },
    );

    if (mailCode) {
      await this.mailParserService.resolvePendingReferences(saved.id, mailCode);
    }

    if (data.restore) {
      // Restaurado: la fecha de ingreso es la del MTO (los "no leídos" se cuentan desde ahí).
      await this.emailRepo.update(saved.id, { createdAt: data.date } as Partial<Email>);
      return { saved, skipped: false };
    }

    // Avisos en la campanita: MTO seguidos y "Mis alertas" (no frena el ingreso).
    // Lee los adjuntos ya guardados (también su contenido: PDF, Word, Excel, texto).
    void this.alerts?.onNewEmail(saved);

    this.logger.log(`Ingested email [${folder}] "${saved.subject}" <${data.internetMessageId}>`);
    this.mailGateway?.notifyNewEmail(saved);

    return { saved, skipped: false };
  }

  /**
   * Revisión del buzón (mail-bridge, "revisar"): de una lista de mensajes
   * (Message-ID, asunto, remitente, fecha) dice cuáles NO están en la intranet,
   * con el mismo criterio que ingest(). El puente baja completos solo esos.
   */
  async findMissing(items: MissingCheckItem[]): Promise<number[]> {
    const missing: number[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const msg = {
        subject: normalizeMailText(it.subject ?? ''),
        fromAddress: it.fromAddress ?? '',
        date: it.date ? new Date(it.date) : null,
      };
      if (it.messageId) {
        const decision = await resolveMessageId(this.emailRepo, it.messageId, msg);
        if (decision.action === 'skip') continue;
      }
      // Sin Message-ID, o enviados (Outlook y el relay guardan copias con IDs
      // distintos): se busca por remitente + asunto + fecha exacta.
      if ((!it.messageId || it.isSentFolder) && msg.date && !Number.isNaN(msg.date.getTime())) {
        const same = await this.emailRepo.findOne({
          where: { subject: msg.subject, fromAddress: msg.fromAddress, date: msg.date },
          select: ['id'],
        });
        if (same) continue;
      }
      missing.push(i);
    }
    return missing;
  }

  private async saveAttachments(
    email: Email,
    attachments: Array<{ filename: string; contentType: string; data: Buffer }>,
  ): Promise<void> {
    if (!attachments.length) return;

    const basePath =
      this.configService.get<string>('MAIL_ATTACHMENTS_PATH') ?? '/app/storage/attachments';
    await fs.promises.mkdir(basePath, { recursive: true });

    for (const att of attachments) {
      try {
        const safeFilename = att.filename.replace(/[^a-zA-Z0-9._-]/g, '_') || 'attachment';
        const storagePath = path.join(basePath, `${email.id}_${safeFilename}`);

        await fs.promises.writeFile(storagePath, att.data);

        await this.attachmentRepo.save(
          this.attachmentRepo.create({
            emailId: email.id,
            filename: att.filename,
            contentType: att.contentType,
            size: att.data.length,
            storagePath,
            encryptedInside: archiveHasEncrypted(att.filename, att.data),
          }),
        );
      } catch (err) {
        this.logger.error(
          `Failed to save attachment "${att.filename}": ${(err as Error).message}`,
        );
      }
    }
  }
}
