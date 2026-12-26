-- One operation ID is one request of one user: what it asked, which turn sent it, what came of it.

ALTER TABLE agent_operations
  -- Hash of the request's canonical text. NULL for operations recorded before this migration.
  ADD COLUMN request_hash text,
  -- The one turn that may send this operation's changes, and its conversation.
  ADD COLUMN conversation_id uuid,
  ADD COLUMN turn_token uuid,
  -- Earlier rows were written only for changes that had committed.
  ADD COLUMN state text NOT NULL DEFAULT 'APPLIED'
    CHECK (state IN ('OPEN', 'DISPATCHED', 'APPLIED', 'NOOP', 'REJECTED', 'UNKNOWN')),
  -- What committed, written in the transaction that changed the cart.
  ADD COLUMN changes jsonb NOT NULL DEFAULT '[]';
ALTER TABLE agent_operations ALTER COLUMN state SET DEFAULT 'OPEN';
