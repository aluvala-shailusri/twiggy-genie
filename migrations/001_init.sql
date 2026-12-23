CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source        text NOT NULL DEFAULT 'web' CHECK (source IN ('web', 'eval')),
  email         text UNIQUE CHECK (email = lower(email)),
  password_hash text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- Only evaluation users may exist without credentials.
  CHECK (
    (source = 'web' AND email IS NOT NULL AND password_hash IS NOT NULL)
    OR (source = 'eval' AND email IS NULL AND password_hash IS NULL)
  )
);

CREATE TABLE profiles (
  user_id              uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  full_name            text,
  address              text,
  city                 text,
  diet                 text CHECK (diet IN ('veg', 'jain', 'eggetarian', 'nonveg')),
  allergens            text[] NOT NULL DEFAULT '{}'
    CHECK (allergens <@ ARRAY['dairy', 'egg', 'gluten', 'peanut', 'shellfish', 'soy', 'tree_nut']::text[]),
  default_budget_paise integer CHECK (default_budget_paise > 0),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id              uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  hashed_session_token text NOT NULL UNIQUE,
  expires_at           timestamptz NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_id_idx ON sessions (user_id);

CREATE TABLE mcp_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  hashed_token text NOT NULL UNIQUE,
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mcp_tokens_user_id_idx ON mcp_tokens (user_id);

-- Supabase exposes the public schema through its Data API. Row level security with
-- no policies blocks that path; the application connects as the table owner.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE mcp_tokens ENABLE ROW LEVEL SECURITY;
