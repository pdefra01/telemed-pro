-- Migration: record the WhatsApp outcome of each debit alert
--
-- server/debitAdvisorAlerts.js claims an alert, creates the in-app notice and then sends a
-- WhatsApp message. A failed send was only logged, so nothing in the database said whether the
-- advisor was actually messaged. The job now writes the outcome back on the claim row.
--
--   sent        WAHA accepted the message.
--   failed      WAHA raised an error; whatsapp_error holds its message.
--   no_gateway  the server has no WhatsApp gateway configured.
--   no_phone    the advisor has no usable phone number.
--
-- Existing rows keep NULL: their outcome was never recorded.

ALTER TABLE public.debit_advisor_alerts
  ADD COLUMN IF NOT EXISTS whatsapp_status TEXT
    CONSTRAINT debit_advisor_alerts_whatsapp_status_check
    CHECK (whatsapp_status IN ('sent', 'failed', 'no_gateway', 'no_phone')),
  ADD COLUMN IF NOT EXISTS whatsapp_error TEXT,
  ADD COLUMN IF NOT EXISTS whatsapp_attempted_at TIMESTAMPTZ;

COMMENT ON COLUMN public.debit_advisor_alerts.whatsapp_status IS 'Outcome of the WhatsApp notice to the advisor: sent, failed, no_gateway or no_phone. NULL when never recorded.';

-- The job only ever records the outcome; it never edits who or what was alerted.
GRANT UPDATE (whatsapp_status, whatsapp_error, whatsapp_attempted_at) ON public.debit_advisor_alerts TO service_role;
