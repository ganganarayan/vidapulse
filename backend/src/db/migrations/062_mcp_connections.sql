-- Migration 062: AI assistant connections (public MCP endpoint, /mcp)
--
-- One row per approved connection. The row is created with a one-time code when
-- the user presses Allow, and gets its tokens when the client redeems the code.
-- Only SHA-256 hashes are stored, never a usable code or token.

CREATE TABLE IF NOT EXISTS mcp_connections (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_name        TEXT        NOT NULL,
  client_hash        TEXT        NOT NULL,
  redirect_uri       TEXT        NOT NULL,
  code_hash          TEXT        UNIQUE,
  code_challenge     TEXT,
  code_expires_at    TIMESTAMPTZ,
  access_hash        TEXT        UNIQUE,
  access_expires_at  TIMESTAMPTZ,
  refresh_hash       TEXT        UNIQUE,
  refresh_expires_at TIMESTAMPTZ,
  -- The refresh token just replaced still works for a few minutes, so a lost
  -- reply does not disconnect the user.
  prev_refresh_hash  TEXT,
  prev_refresh_until TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_mcp_connections_user ON mcp_connections(user_id);
CREATE INDEX IF NOT EXISTS idx_mcp_connections_prev ON mcp_connections(prev_refresh_hash);
