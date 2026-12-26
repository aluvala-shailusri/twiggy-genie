-- A replacement or emptying of a non-empty cart that the assistant proposed. Only the user's own
-- request carries it out, once.

CREATE TABLE agent_cart_proposals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  operation_id    uuid NOT NULL,
  cart_version    integer NOT NULL,
  -- What will be written: the dishes and quantities, the limits to apply and their total.
  plan            jsonb NOT NULL,
  -- Exactly what the user is shown.
  preview         jsonb NOT NULL,
  state           text NOT NULL DEFAULT 'PENDING' CHECK (state IN
    ('PENDING', 'CONFIRMED', 'KEPT', 'SUPERSEDED', 'EXPIRED', 'FAILED')),
  failure         text,
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, user_id) REFERENCES agent_conversations (id, user_id) ON DELETE CASCADE
);
-- One proposal at a time for each user.
CREATE UNIQUE INDEX agent_cart_proposals_pending ON agent_cart_proposals (user_id) WHERE state = 'PENDING';
ALTER TABLE agent_cart_proposals ENABLE ROW LEVEL SECURITY;
