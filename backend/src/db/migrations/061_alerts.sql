-- Migration 061: alerts on the bell
--
-- The Alerts page saved its switches but nothing read them. alertService now
-- writes a triggered alert to in_app_notifications. One row per user and
-- alert_key: while a row is unread, repeats add to event_count instead of
-- stacking a new row for every viewer. NULL alert_key = an insight, as before.

ALTER TABLE in_app_notifications
  ADD COLUMN IF NOT EXISTS alert_key   TEXT,
  ADD COLUMN IF NOT EXISTS event_count INTEGER NOT NULL DEFAULT 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ian_user_alert_key
  ON in_app_notifications(user_id, alert_key)
  WHERE alert_key IS NOT NULL;
