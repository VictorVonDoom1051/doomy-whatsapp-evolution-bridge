import { Router, Request, Response } from 'express';
import { config } from '../config.js';
import { sendMedia, sendText } from '../services/evolutionApi.js';
import { conversationMemory } from '../services/conversationMemory.js';
import { logger } from '../utils/logger.js';

export const internalRouter = Router();

// Middleware: Validar autenticación por x-doomy-whatsapp-key
function authenticate(req: Request, res: Response, next: Function) {
  const providedKey = (req.header('x-doomy-whatsapp-key') || '').trim();
  const expectedKey = (config.doomyWhatsappInternalKey || '').trim();

  if (!expectedKey) {
    logger.error('DOOMY_WHATSAPP_INTERNAL_KEY no configurada en el bridge');
    return res.status(503).json({ ok: false, error: 'Bridge no configurado para recibir mensajes salientes' });
  }

  if (providedKey !== expectedKey) {
    logger.warn({ providedKey: providedKey ? '***' : '(vacío)' }, 'Intento de autenticación fallido en /api/internal/send-text');
    return res.status(401).json({ ok: false, error: 'No autorizado' });
  }

  next();
}

internalRouter.use(authenticate);

// POST /api/internal/send-text
// Reenvía un mensaje de texto a WhatsApp vía Evolution API
// Usado por Doomy Oficina para enviar recordatorios de eventos
internalRouter.post('/send-text', async (req: Request, res: Response) => {
  try {
    const { phone, contactId, message } = req.body;

    if (!message) {
      return res.status(400).json({ ok: false, error: 'message es obligatorio' });
    }

    if (!phone && !contactId) {
      return res.status(400).json({ ok: false, error: 'phone o contactId es obligatorio' });
    }

    // Por ahora solo soportamos phone directo
    // Si en futuro se necesita contactId, habría que consultar la BD de Doomy
    if (!phone) {
      return res.status(400).json({ ok: false, error: 'contactId aún no soportado, usa phone' });
    }

    if (typeof message !== 'string' || message.trim().length === 0) {
      return res.status(400).json({ ok: false, error: 'message debe ser un texto no vacío' });
    }

    if (message.length > 4096) {
      return res.status(400).json({ ok: false, error: 'message no puede exceder 4096 caracteres' });
    }

    logger.info({ phone, messageLength: message.length }, 'Enviando mensaje vía Evolution API');

    // Enviar el mensaje a través de Evolution API
    const messageIds = await sendText(phone, message);

    if (!messageIds || messageIds.length === 0) {
      logger.warn({ phone }, 'Evolution API no retornó message IDs');
      return res.status(500).json({ ok: false, error: 'No se pudo enviar el mensaje' });
    }

    logger.info({ phone, messageIds }, 'Mensaje enviado exitosamente');

    // Lo que Doomy manda a un grupo por esta vía (avisos de otros sistemas, recordatorios) también es «de Doomy»:
    // se recuerda para que, si alguien lo responde con «Responder» sin nombrar a Doomy, se detecte como reply a Doomy.
    if (phone.endsWith('@g.us')) {
      conversationMemory.add(phone, {
        role: 'assistant',
        content: message,
        at: new Date().toISOString(),
        source: 'assistant',
        messageId: messageIds.at(-1)
      });
    }

    res.json({
      ok: true,
      phone,
      messageIds,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    logger.error({ err, body: req.body }, 'Error en POST /api/internal/send-text');
    res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Error desconocido'
    });
  }
});

// POST /api/internal/send-media
// Reenvía un archivo (imagen o documento) a un grupo o teléfono. Lo usan otros sistemas para compartir adjuntos con el equipo.
internalRouter.post('/send-media', async (req: Request, res: Response) => {
  try {
    const { phone, mediaBase64, mimetype, fileName, caption } = req.body;
    if (!phone || typeof phone !== 'string') return res.status(400).json({ ok: false, error: 'phone es obligatorio' });
    if (!mediaBase64 || typeof mediaBase64 !== 'string') return res.status(400).json({ ok: false, error: 'mediaBase64 es obligatorio' });
    if (!mimetype || typeof mimetype !== 'string') return res.status(400).json({ ok: false, error: 'mimetype es obligatorio' });
    const name = typeof fileName === 'string' && fileName.trim() ? fileName.trim().slice(0, 120) : 'archivo';
    const text = typeof caption === 'string' ? caption.slice(0, 1000) : '';

    logger.info({ phone, mimetype, bytes: mediaBase64.length }, 'Enviando archivo vía Evolution API');
    const messageId = await sendMedia(phone, mediaBase64, mimetype, name, text);
    if (!messageId) return res.status(500).json({ ok: false, error: 'No se pudo enviar el archivo' });

    if (phone.endsWith('@g.us')) {
      conversationMemory.add(phone, {
        role: 'assistant',
        content: text || `[archivo ${name}]`,
        at: new Date().toISOString(),
        source: 'assistant',
        messageId
      });
    }
    res.json({ ok: true, phone, messageId, timestamp: new Date().toISOString() });
  } catch (err) {
    logger.error({ err }, 'Error en POST /api/internal/send-media');
    res.status(500).json({ ok: false, error: err instanceof Error ? err.message : 'Error desconocido' });
  }
});

// GET /api/internal/health
// Health check para verificar que el bridge está disponible
internalRouter.get('/health', (_req: Request, res: Response) => {
  res.json({ ok: true, service: 'doomy-whatsapp-evolution-bridge', timestamp: new Date().toISOString() });
});
