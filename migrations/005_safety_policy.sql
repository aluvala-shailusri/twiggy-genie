-- One food safety policy per user, and the identity of every cart change the assistant carried out.

-- Changed only under the user's cart row lock, which every cart change, preview and order also takes.
CREATE TABLE safety_policies (
  user_id     uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  version     integer NOT NULL DEFAULT 0,
  -- Enforced by the shop together with the profile's.
  diet        text CHECK (diet IN ('veg', 'jain', 'eggetarian')),
  allergens   text[] NOT NULL DEFAULT '{}',
  -- The allergens the user saved as structured settings, as opposed to ones only read from chat.
  confirmed   text[] NOT NULL DEFAULT '{}',
  -- Named requirements the shop cannot filter for; `waived` are those the user accepted unchecked.
  unsupported text[] NOT NULL DEFAULT '{}',
  waived      text[] NOT NULL DEFAULT '{}',
  -- What could not be interpreted. Only saving the structured settings clears it.
  unresolved  text[] NOT NULL DEFAULT '{}',
  other_languages_covered boolean NOT NULL DEFAULT false,
  -- Counts the user's instructions to stop changing the cart, so that work in flight sees a new one.
  stops       integer NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Written in the transaction that changes the cart, so an operation is recorded exactly when it ran.
CREATE TABLE agent_operations (
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  operation_id uuid NOT NULL,
  message_id   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, operation_id)
);

ALTER TABLE safety_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_operations ENABLE ROW LEVEL SECURITY;

-- Requirements kept on single conversations now bind the user everywhere.
WITH old AS (
  SELECT user_id, restrictions FROM agent_conversations
   WHERE restrictions ?| ARRAY['diet', 'allergens', 'unresolved', 'waived']
), carried AS (
  INSERT INTO safety_policies (user_id, version, diet, allergens, unresolved, waived)
  SELECT user_id, 1,
         CASE WHEN bool_or(restrictions ->> 'diet' = 'jain') THEN 'jain'
              WHEN bool_or(restrictions ->> 'diet' = 'veg') THEN 'veg'
              WHEN bool_or(restrictions ->> 'diet' = 'eggetarian') THEN 'eggetarian' END,
         ARRAY(SELECT DISTINCT jsonb_array_elements_text(o.restrictions -> 'allergens')
                 FROM old o WHERE o.user_id = old.user_id ORDER BY 1),
         -- Which of these were ambiguous is no longer known, so all need the user's settings.
         ARRAY(SELECT DISTINCT jsonb_array_elements_text(o.restrictions -> 'unresolved')
                 FROM old o WHERE o.user_id = old.user_id ORDER BY 1),
         ARRAY(SELECT DISTINCT jsonb_array_elements_text(o.restrictions -> 'waived')
                 FROM old o WHERE o.user_id = old.user_id ORDER BY 1)
    FROM old GROUP BY user_id
  RETURNING user_id
)
-- A policy goes with a cart row, and earlier order confirmations are now stale.
INSERT INTO carts (user_id, version) SELECT user_id, 1 FROM carried
ON CONFLICT (user_id) DO UPDATE SET version = carts.version + 1;
