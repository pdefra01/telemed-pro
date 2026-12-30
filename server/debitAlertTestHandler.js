// POST /api/admin/debit-alert-test  (requireAuth, requireAdmin)
// Sends ONE clearly marked test WhatsApp to every DEBIT_PAYMENT_ALERT_PHONES
// number so the owner can verify the débito automático alerts without a real
// charge. Per-process 30s cooldown. NEVER throws, never exposes a full phone.
import { parseAlertPhones, maskPhone } from './debitPaymentAlert.js';

const LOG = '[debitAlertTest]';
const COOLDOWN_MS = 30_000;

/** Pure builder of the test text. */
export function buildDebitAlertTestMessage() {
  return '🧪 Mensaje de prueba: los avisos de débito automático están activos. No es un cobro real.';
}

export function debitAlertTestHandler({ waha, phonesEnv, now = Date.now, logger = console }) {
  let lastSentAt = null;

  return async function debitAlertTest(_req, res) {
    try {
      if (!waha) return res.status(503).json({ error: 'El gateway de WhatsApp no está configurado.' });

      const { phones } = parseAlertPhones(phonesEnv, { logger });
      if (!phones.length) {
        return res.status(400).json({ error: 'DEBIT_PAYMENT_ALERT_PHONES no está configurada o no tiene números válidos.' });
      }

      const current = now();
      if (lastSentAt !== null && current - lastSentAt < COOLDOWN_MS) {
        return res.status(429).json({ error: 'Esperá unos segundos antes de volver a probar.' });
      }
      lastSentAt = current;

      const text = buildDebitAlertTestMessage();
      let sent = 0;
      let failed = 0;
      for (const phone of phones) {
        try {
          await waha.sendText({ phone, text });
          sent += 1;
        } catch (err) {
          failed += 1;
          logger.error(`${LOG} test message to ${maskPhone(phone)} failed:`, String(err?.message || err).split(phone).join(maskPhone(phone)));
        }
      }
      return res.status(200).json({ sent, failed, recipients: phones.map(maskPhone) });
    } catch (err) {
      try {
        logger.error(`${LOG} unexpected error:`, err?.name || 'Error');
        return res.status(500).json({ error: 'No se pudo enviar el mensaje de prueba.' });
      } catch {
        return undefined;
      }
    }
  };
}
