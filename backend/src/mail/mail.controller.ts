import {
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Param,
  Query,
  Req,
  Res,
  Body,
  NotFoundException,
  BadRequestException,
  ParseUUIDPipe,
  UseInterceptors,
  UseGuards,
  UploadedFiles,
} from '@nestjs/common';
import { AnyFilesInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import { diskStorage, memoryStorage } from 'multer';
import { Response } from 'express';
import { existsSync, mkdirSync, createReadStream } from 'fs';
import { randomUUID } from 'crypto';
import { join } from 'path';
import { MailService } from './mail.service';
import { SmtpSenderService } from './smtp-sender.service';
import { MailIngestService, MissingCheckItem } from './mail-ingest.service';
import { LdapRecipientsService } from './ldap-recipients.service';
import { DecryptedAttachmentService } from './decrypted-attachment.service';
import { SienaFileService } from './siena-file.service';
import { MailGateway } from './mail.gateway';
import { MailAlertsService } from './mail-alerts.service';
import { BridgeSecretGuard } from './guards/bridge-secret.guard';
import { QueryEmailsDto } from './dto/query-emails.dto';
import { SendEmailDto } from './dto/send-email.dto';
import { IngestEmailDto } from './dto/ingest-email.dto';
import { Roles } from '../auth/decorators/roles.decorator';
import { Public } from '../auth/decorators/public.decorator';

@Controller('mail')
export class MailController {
  constructor(
    private readonly mailService: MailService,
    private readonly smtpSender: SmtpSenderService,
    private readonly mailIngestService: MailIngestService,
    private readonly ldapRecipientsService: LdapRecipientsService,
    private readonly decryptedService: DecryptedAttachmentService,
    private readonly sienaFileService: SienaFileService,
    private readonly mailGateway: MailGateway,
    private readonly alerts: MailAlertsService,
  ) {}

  @Get('unread-counts')
  async getUnreadCounts(@Req() req: any) {
    return this.mailService.getUnreadCounts(req.user.id);
  }

  @Get('emails')
  async findAll(@Query() query: QueryEmailsDto, @Req() req: any) {
    return this.mailService.findAll(query, req.user.id, req.user.roles);
  }

  @Get('emails/search')
  async search(@Query('q') q: string, @Req() req: any) {
    if (!q?.trim()) throw new BadRequestException('Parámetro q requerido');
    return this.mailService.findAll({ q: q.trim(), page: 1, limit: 30 }, req.user.id, req.user.roles);
  }

  /** "Marcar todo como leído": las 4 carpetas en cero para este usuario. Devuelve los contadores. */
  @Post('mark-all-read')
  async markAllRead(@Req() req: any) {
    return this.mailService.markAllRead(req.user.id);
  }

  /** Banderita (como en Outlook): la ven y la ponen solo TICOM, compartida entre ellos. */
  @Post('emails/:id/flag')
  @Roles('TICOM')
  async setFlag(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) {
    const flag = await this.mailService.setFlag(id, req.user);
    // En vivo a los demás de TICOM que tengan los MTO abiertos.
    this.mailGateway.notifyFlag(id, flag);
    return flag;
  }

  @Delete('emails/:id/flag')
  @Roles('TICOM')
  async clearFlag(@Param('id', ParseUUIDPipe) id: string) {
    await this.mailService.clearFlag(id);
    this.mailGateway.notifyFlag(id, null);
    return { ok: true };
  }

  // ─── Seguir un MTO y "Mis alertas" (avisos en la campanita, cada usuario los suyos) ───

  @Post('emails/:id/follow')
  follow(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) {
    return this.alerts.follow(req.user.username, id);
  }

  @Delete('emails/:id/follow')
  unfollow(@Param('id', ParseUUIDPipe) id: string, @Req() req: any) {
    return this.alerts.unfollow(req.user.username, id);
  }

  @Get('follows')
  follows(@Req() req: any) {
    return this.alerts.listFollows(req.user.username);
  }

  @Get('alert-terms')
  alertTerms(@Req() req: any) {
    return this.alerts.listTerms(req.user.username);
  }

  @Post('alert-terms')
  addAlertTerm(@Req() req: any, @Body() body: { term?: string; allWords?: boolean }) {
    return this.alerts.addTerm(req.user.username, body?.term ?? '', !!body?.allWords);
  }

  @Patch('alert-terms/:id')
  updateAlertTerm(@Req() req: any, @Param('id') id: string, @Body() body: { term?: string; allWords?: boolean }) {
    return this.alerts.updateTerm(req.user.username, id, body?.term ?? '', !!body?.allWords);
  }

  @Delete('alert-terms/:id')
  async removeAlertTerm(@Req() req: any, @Param('id') id: string) {
    await this.alerts.removeTerm(req.user.username, id);
    return { ok: true };
  }

  @Get('emails/grouped-by-sender')
  async groupedBySender(
    @Query('folder') folder?: string,
    @Query('historical') historical?: string,
  ) {
    return this.mailService.groupedBySender(folder, historical === 'true');
  }

  @Get('emails/:id')
  async findOne(@Param('id') id: string, @Req() req: any) {
    const email = await this.mailService.findOne(id, req.user.id, req.user.roles);
    // El megáfono: si este usuario sigue el MTO.
    (email as any).following = await this.alerts.isFollowing(req.user.username, email.id);
    return email;
  }

  @Get('emails/:id/tree')
  async getTree(@Param('id') id: string, @Req() req: any) {
    const email = await this.mailService.findOne(id, req.user.id);
    if (!email.mailCode) return [];
    return this.mailService.getTree(email.mailCode);
  }

  @Get('emails/:id/attachments/:aid/preview')
  async previewAttachment(
    @Param('id') id: string,
    @Param('aid') aid: string,
    @Res() res: Response,
  ) {
    let att: any;
    try {
      att = await this.mailService.getAttachment(id, aid);
    } catch {
      res.status(404).json({ message: 'Adjunto no encontrado' });
      return;
    }

    if (!existsSync(att.storagePath)) {
      res.status(404).json({ message: 'Archivo no encontrado en disco' });
      return;
    }

    const baseMime = (att.contentType ?? '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    res.setHeader('Content-Type', baseMime);
    res.setHeader('Content-Disposition', `inline; filename="${att.filename}"`);
    createReadStream(att.storagePath).pipe(res);
  }

  /** El MTO como .msg de Outlook, para reenviarlo como adjunto (solo TICOM). */
  @Get('emails/:id/msg')
  @Roles('TICOM')
  async downloadMsg(@Param('id') id: string, @Res() res: Response) {
    const { filename, data } = await this.mailService.exportMsg(id);
    res.setHeader('Content-Type', 'application/vnd.ms-outlook');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    res.setHeader('Content-Length', String(data.length));
    res.end(data);
  }

  @Get('emails/:id/attachments/:aid')
  async downloadAttachment(
    @Param('id') id: string,
    @Param('aid') aid: string,
    @Res() res: Response,
  ) {
    const att = await this.mailService.getAttachment(id, aid);
    if (!existsSync(att.storagePath)) throw new NotFoundException('Archivo no encontrado en disco');
    res.download(att.storagePath, att.filename);
  }

  /** Quiénes abrieron el MTO y cuándo (fila "Visto por" debajo del asunto). */
  @Get('emails/:id/viewers')
  async viewers(@Param('id', ParseUUIDPipe) id: string) {
    return this.mailService.getViewers(id);
  }

  @Post('emails/:id/read')
  async markRead(@Param('id') id: string, @Req() req: any) {
    await this.mailService.markRead(id, req.user.id);
    return { ok: true };
  }

  @Post('emails/send')
  @Roles('TICOM')
  @UseInterceptors(FilesInterceptor('files', 10, { storage: memoryStorage() }))
  async send(
    @Body() dto: SendEmailDto,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    return this.smtpSender.send(dto, files ?? []);
  }

  /** Uno o varios desencriptados (campo `files`; `file` es el de la versión anterior). */
  @Post('emails/:id/attachments/:aid/decrypted')
  @Roles('TICOM')
  @UseInterceptors(
    AnyFilesInterceptor({
      limits: { files: 50 },
      storage: diskStorage({
        destination: (_req, _file, cb) => {
          const dest = process.env.DECRYPTED_ATTACHMENTS_PATH ?? '/app/storage/decrypted-attachments';
          mkdirSync(dest, { recursive: true });
          cb(null, dest);
        },
        filename: (_req, file, cb) => {
          const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
          cb(null, `${randomUUID()}_${safe}`);
        },
      }),
    }),
  )
  async uploadDecrypted(
    @Param('id') id: string,
    @Param('aid') aid: string,
    @UploadedFiles() files: Express.Multer.File[],
    @Req() req: any,
  ) {
    if (!files?.length) throw new BadRequestException('Se requiere al menos un archivo');
    const saved = await this.decryptedService.upload(
      id, aid, files, req.user.id, req.user.displayName ?? req.user.username,
    );
    return saved.map((d) => ({ id: d.id, filename: d.filename, size: d.size, uploadedAt: d.uploadedAt, uploadedByName: d.uploadedByName }));
  }

  /** El desencriptado: lo ven ENCRIPTADO y TICOM (que lo sube y puede revisar si se equivocó). */
  @Get(['emails/:id/attachments/:aid/decrypted', 'emails/:id/attachments/:aid/decrypted/:did'])
  @Roles('ENCRIPTADO', 'TICOM')
  async downloadDecrypted(
    @Param('id') id: string,
    @Param('aid') aid: string,
    @Param('did') did: string | undefined,
    @Res() res: Response,
  ) {
    const dec = await this.decryptedService.get(id, aid, did);
    res.download(dec.storagePath, dec.displayName);
  }

  @Delete('emails/:id/attachments/:aid/decrypted/:did')
  @Roles('TICOM')
  async deleteDecrypted(
    @Param('id') id: string,
    @Param('aid') aid: string,
    @Param('did') did: string,
  ) {
    await this.decryptedService.remove(id, aid, did);
    return { ok: true };
  }

  /** Uno o varios archivos SIENA (campo `files`; `file` es el de la versión anterior). */
  @Post('emails/:id/siena-files')
  @Roles('TICOM')
  @UseInterceptors(
    AnyFilesInterceptor({
      limits: { files: 50 },
      storage: diskStorage({
        destination: (_req, _file, cb) => {
          SienaFileService.ensureStorageDir();
          cb(null, SienaFileService.getStoragePath());
        },
        filename: (_req, file, cb) => {
          const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
          cb(null, `${randomUUID()}_${safe}`);
        },
      }),
    }),
  )
  async uploadSienaFile(
    @Param('id') id: string,
    @UploadedFiles() files: Express.Multer.File[],
    @Req() req: any,
  ) {
    if (!files?.length) throw new BadRequestException('Se requiere al menos un archivo');
    const saved = await this.sienaFileService.upload(
      id, files, req.user.id, req.user.displayName ?? req.user.username,
    );
    return saved.map((f) => ({ id: f.id, filename: f.filename, size: f.size, uploadedAt: f.uploadedAt, uploadedByName: f.uploadedByName }));
  }

  @Get('emails/:id/siena-files/:fid')
  @Roles('ENCRIPTADO', 'TICOM')
  async downloadSienaFile(
    @Param('id') id: string,
    @Param('fid') fid: string,
    @Res() res: Response,
  ) {
    const f = await this.sienaFileService.get(id, fid);
    res.download(f.storagePath, f.filename);
  }

  @Delete('emails/:id/siena-files/:fid')
  @Roles('TICOM')
  async deleteSienaFile(
    @Param('id') id: string,
    @Param('fid') fid: string,
  ) {
    await this.sienaFileService.remove(id, fid);
    return { ok: true };
  }

  @Get('bridge/next-send')
  @Public()
  @UseGuards(BridgeSecretGuard)
  async getNextSend() {
    const pending = await this.smtpSender.getNextPendingSend();
    return pending ?? null;
  }

  @Post('bridge/send-done')
  @Public()
  @UseGuards(BridgeSecretGuard)
  async sendDone(@Body() body: { id: string; messageId?: string; error?: string }) {
    await this.smtpSender.processSendResult(body.id, body.messageId, body.error);
    return { ok: true };
  }

  @Post('bridge/ingest')
  @Public()
  @UseGuards(BridgeSecretGuard)
  async bridgeIngest(@Body() dto: IngestEmailDto) {
    const attachments = (dto.attachments ?? []).map((a) => ({
      filename: a.filename,
      contentType: a.contentType,
      data: Buffer.from(a.base64, 'base64'),
    }));
    const result = await this.mailIngestService.ingest({
      ...dto,
      bodyText: dto.bodyText ?? '',
      ccAddresses: dto.ccAddresses ?? [],
      date: new Date(dto.date),
      attachments,
    });
    if (result.skipped) return { ok: true, skipped: true };
    return { ok: true, id: result.saved!.id };
  }

  /** Revisión del buzón: de los mensajes que manda el puente, cuáles faltan (índices). */
  @Post('bridge/missing')
  @Public()
  @UseGuards(BridgeSecretGuard)
  async bridgeMissing(@Body() body: { items?: MissingCheckItem[] }) {
    const items = Array.isArray(body?.items) ? body.items.slice(0, 500) : [];
    return { missing: await this.mailIngestService.findMissing(items) };
  }

  @Get('bridge/recipients')
  async bridgeRecipients(@Query('q') q: string) {
    if (!q?.trim()) throw new BadRequestException('Parámetro q requerido');
    return this.ldapRecipientsService.search(q.trim());
  }
}
