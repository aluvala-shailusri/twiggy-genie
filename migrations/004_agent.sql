-- Chat assistant state. Only the server writes it; clients never supply history or approval state.

CREATE TABLE agent_conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  turns           jsonb NOT NULL DEFAULT '[]',
  -- Dish, restaurant and order IDs the tools have shown in this conversation.
  known_ids       text[] NOT NULL DEFAULT '{}',
  message_ids     uuid[] NOT NULL DEFAULT '{}',
  -- Requirements the user stated in chat. They only accumulate and are sent to the shop on every change.
  restrictions    jsonb NOT NULL DEFAULT '{}',
  prompt_tokens   bigint NOT NULL DEFAULT 0,
  output_tokens   bigint NOT NULL DEFAULT 0,
  -- One turn at a time. The lease expires so that a crash cannot lock a conversation.
  turn_token      uuid,
  turn_expires_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX agent_conversations_user_idx ON agent_conversations (user_id, updated_at DESC);

CREATE TABLE agent_approvals (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  confirmation_id uuid NOT NULL UNIQUE,
  -- Exactly what the user is shown.
  preview         jsonb NOT NULL,
  requires_second boolean NOT NULL,
  state           text NOT NULL DEFAULT 'PENDING' CHECK (state IN
    ('PENDING', 'AWAITING_SECOND', 'PLACING', 'UNCERTAIN', 'PLACED', 'REJECTED', 'SUPERSEDED', 'EXPIRED', 'FAILED')),
  -- Must be echoed by the next approval. It changes between the first and second step.
  challenge       uuid NOT NULL DEFAULT gen_random_uuid(),
  expires_at      timestamptz NOT NULL,
  order_id        uuid,
  failure         text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, user_id) REFERENCES agent_conversations (id, user_id) ON DELETE CASCADE
);
CREATE INDEX agent_approvals_conversation_idx ON agent_approvals (conversation_id, created_at DESC);
-- A user has at most one order awaiting a decision or an outcome.
CREATE UNIQUE INDEX agent_approvals_one_open ON agent_approvals (user_id)
  WHERE state IN ('PENDING', 'AWAITING_SECOND', 'PLACING', 'UNCERTAIN');

-- A cancellation the assistant proposed. Only the user's button press carries it out.
CREATE TABLE agent_cancellations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  order_id        uuid NOT NULL,
  summary         jsonb NOT NULL,
  state           text NOT NULL DEFAULT 'PENDING' CHECK (state IN
    ('PENDING', 'EXECUTING', 'UNCERTAIN', 'CANCELLED', 'REFUSED', 'REJECTED', 'SUPERSEDED', 'EXPIRED')),
  challenge       uuid NOT NULL DEFAULT gen_random_uuid(),
  expires_at      timestamptz NOT NULL,
  failure         text,
  -- Set when the user says anything more, or rejects. No cancellation is sent after that.
  withdrawn_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, user_id) REFERENCES agent_conversations (id, user_id) ON DELETE CASCADE
);
CREATE INDEX agent_cancellations_conversation_idx ON agent_cancellations (conversation_id, created_at DESC);
CREATE UNIQUE INDEX agent_cancellations_one_pending ON agent_cancellations (user_id) WHERE state = 'PENDING';

-- Every cart change the assistant sends, so that one without an answer is not forgotten.
CREATE TABLE agent_cart_ops (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  user_id         uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  args            jsonb NOT NULL,
  state           text NOT NULL DEFAULT 'NOT_DISPATCHED' CHECK (state IN
    ('NOT_DISPATCHED', 'DISPATCHED', 'UNKNOWN', 'APPLIED', 'REJECTED', 'RECONCILED')),
  -- Which message asked for it, which turn sent it, and for which dish.
  message_id      uuid NOT NULL,
  turn_token      uuid NOT NULL,
  dish_id         text NOT NULL,
  -- The cart the user was last shown to check, and the single-use token for confirming it.
  review_challenge  uuid,
  review_snapshot   jsonb,
  review_expires_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (conversation_id, user_id) REFERENCES agent_conversations (id, user_id) ON DELETE CASCADE
);
-- One message changes one dish at most once, however the request is worded or repeated.
CREATE UNIQUE INDEX agent_cart_ops_once_per_message ON agent_cart_ops (conversation_id, message_id, dish_id)
  WHERE state <> 'REJECTED';
-- At most one change per user without a known outcome.
CREATE UNIQUE INDEX agent_cart_ops_one_open ON agent_cart_ops (user_id) WHERE state IN ('DISPATCHED', 'UNKNOWN');

ALTER TABLE agent_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_cart_ops ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_approvals ENABLE ROW LEVEL SECURITY;
