-- Phase 3, decision 7: named secrets, encrypted at rest (envelope encryption).
CREATE TABLE secrets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  wrapped_dek TEXT NOT NULL,
  wrapped_dek_iv TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workflow_id, name)
);
CREATE INDEX secrets_workflow_idx ON secrets (workflow_id);
