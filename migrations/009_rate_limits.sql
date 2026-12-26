-- Shared request counters, so that rate limits hold across serverless function instances that have no memory
-- in common. One row per limiter ("bucket") and client key; the window starts at the first hit and the row is
-- reset by the same statement that counts the next hit after it ends. Additive: nothing else reads or changes it.

CREATE TABLE rate_limits (
  bucket   text        NOT NULL,
  key      text        NOT NULL,
  hits     integer     NOT NULL CHECK (hits >= 0),
  reset_at timestamptz NOT NULL,
  PRIMARY KEY (bucket, key)
);
CREATE INDEX rate_limits_reset_at ON rate_limits (reset_at);

ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;
