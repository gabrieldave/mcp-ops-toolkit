-- Durable idempotency registry for Slack alerts sent by mcp-ops-toolkit.
-- Run this migration with a PostgreSQL administrator account.

CREATE TABLE IF NOT EXISTS public.ops_alert_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  channel text NOT NULL,
  week text NOT NULL CHECK (
    week ~ '^[0-9]{4}-W(0[1-9]|[1-4][0-9]|5[0-3])$'
  ),
  report_type text NOT NULL,
  dedupe_key text NOT NULL,
  status text NOT NULL CHECK (
    status IN ('pending', 'sent', 'uncertain', 'failed')
  ),
  slack_status integer,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  CONSTRAINT ops_alert_deliveries_scope_uq
    UNIQUE (channel, week, report_type),
  CONSTRAINT ops_alert_deliveries_dedupe_uq
    UNIQUE (dedupe_key)
);

CREATE INDEX IF NOT EXISTS ops_alert_deliveries_status_idx
  ON public.ops_alert_deliveries (status, updated_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ops_alert_service') THEN
    CREATE ROLE ops_alert_service NOLOGIN;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
    CREATE ROLE authenticator NOINHERIT LOGIN;
  END IF;
END
$$;

GRANT ops_alert_service TO authenticator;
GRANT USAGE ON SCHEMA public TO ops_alert_service;
GRANT SELECT, INSERT, UPDATE
  ON TABLE public.ops_alert_deliveries
  TO ops_alert_service;

-- Set a strong password for authenticator separately, then configure PostgREST:
-- PGRST_DB_URI=postgres://authenticator:<DB_PASSWORD>@<internal-db-host>:5432/<database>
-- PGRST_DB_SCHEMAS=public
-- PGRST_DB_ANON_ROLE=ops_alert_service
-- PGRST_JWT_SECRET=<same value as OPS_ALERTS_JWT_SECRET>
-- PGRST_SERVER_PORT=3000
--
-- Keep PostgREST on a private Coolify network. Do not publish its port publicly.
-- The MCP container calls the table endpoint through OPS_ALERTS_REST_URL.
