import { createHash } from 'crypto';
import { Repository } from 'typeorm';
import { Email } from './entities/email.entity';

/**
 * El Message-ID NO alcanza para saber si un MTO ya está guardado.
 *
 * 03/12/2026: el UOM 1443/26 (UNOPESMONTE, 01/12/2026) llegó con el mismo
 * Message-ID que el UOM 1643/25 (30/10/2025): el Outlook de algunas unidades
 * arma IDs del tipo `<!&!AAAA…@MTO.GNA>` a partir de datos internos que se
 * repiten. La intranet lo tomó por repetido, lo descartó sin avisar y el
 * puente lo anotó como "Ingested": en Outlook estaba y en la intranet no.
 *
 * Ahora un ID ya conocido solo se descarta si además es el mismo mensaje
 * (fecha cercana y mismo asunto; ver isSameMessage). Si es otro, se guarda con el ID
 * más una marca propia (`<id>#<hash>`), que se calcula siempre igual para el
 * mismo mensaje: si vuelve a llegar, se reconoce y no se duplica.
 */

/** Diferencia de fecha que se tolera para el mismo mensaje (PST vs. IMAP, relojes). */
const SAME_MESSAGE_WINDOW_MS = 36 * 3600_000;

interface MessageLike {
  subject?: string | null;
  fromAddress?: string | null;
  date?: Date | string | null;
}

const normSubject = (s?: string | null) => (s ?? '').replace(/\s+/g, ' ').trim().toUpperCase();
const normFrom = (s?: string | null) => (s ?? '').trim().toLowerCase();
const time = (d?: Date | string | null) => (d ? new Date(d).getTime() : NaN);

/** Misma fecha de envío (el encabezado Date): el mismo mensaje leído por dos caminos. */
const SAME_SEND_MS = 5 * 60_000;

/**
 * Mismo mensaje = fecha cercana y mismo asunto. El remitente no se exige: el
 * PST lo guarda a veces distinto que el IMAP (nombre en lugar de dirección) y
 * eso duplicaría lo importado. Si el asunto difiere (otra decodificación),
 * alcanza con el mismo remitente y casi la misma hora.
 */
export function isSameMessage(a: MessageLike, b: MessageLike): boolean {
  const ta = time(a.date);
  const tb = time(b.date);
  const sinFecha = Number.isNaN(ta) || Number.isNaN(tb);
  const diff = sinFecha ? 0 : Math.abs(ta - tb);
  if (diff > SAME_MESSAGE_WINDOW_MS) return false;
  if (normSubject(a.subject) === normSubject(b.subject)) return true;
  return !sinFecha && diff <= SAME_SEND_MS && normFrom(a.fromAddress) === normFrom(b.fromAddress);
}

/** ID propio para un mensaje distinto que trae un Message-ID ya usado. */
export function variantMessageId(messageId: string, msg: MessageLike): string {
  const day = Number.isNaN(time(msg.date)) ? '' : new Date(time(msg.date)).toISOString().slice(0, 10);
  const hash = createHash('sha1')
    .update(`${normFrom(msg.fromAddress)}|${normSubject(msg.subject)}|${day}`)
    .digest('hex')
    .slice(0, 12);
  return `${messageId}#${hash}`;
}

export type MessageIdDecision =
  | { action: 'skip'; existingId: string }
  | { action: 'save'; messageId: string; collidedWith?: { id: string; subject: string; date: Date } };

/**
 * Decide con qué ID se guarda el mensaje, o si ya está. Solo búsquedas por
 * igualdad (usan el índice único): el ID tal cual y su variante.
 */
export async function resolveMessageId(repo: Repository<Email>, messageId: string, msg: MessageLike): Promise<MessageIdDecision> {
  const existing = await repo.findOne({
    where: { internetMessageId: messageId },
    select: ['id', 'subject', 'fromAddress', 'date'],
  });
  if (!existing) return { action: 'save', messageId };
  if (isSameMessage(existing, msg)) return { action: 'skip', existingId: existing.id };

  const variant = variantMessageId(messageId, msg);
  const existingVariant = await repo.findOne({ where: { internetMessageId: variant }, select: ['id'] });
  if (existingVariant) return { action: 'skip', existingId: existingVariant.id };
  return {
    action: 'save',
    messageId: variant,
    collidedWith: { id: existing.id, subject: existing.subject, date: existing.date },
  };
}
