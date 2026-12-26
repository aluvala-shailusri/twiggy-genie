-- What an operation set out to change, written before anything is sent, and what came of each part.

ALTER TABLE agent_operations
  -- One entry per dish: the canonical tool arguments, and NOT_SENT, SENT, OK, REJECTED or UNKNOWN.
  ADD COLUMN actions jsonb NOT NULL DEFAULT '[]',
  -- The one turn that may add entries. Every other turn may only repeat them exactly.
  ADD COLUMN plan_token uuid;

-- What an operation refused before this migration had asked for is not known, so nothing may repeat it.
UPDATE agent_operations SET plan_token = gen_random_uuid() WHERE state = 'REJECTED';
