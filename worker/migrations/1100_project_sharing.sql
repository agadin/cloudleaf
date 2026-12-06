-- Project sharing: project invites become usable (worker/src/api/routes/sharing.ts).
-- The invite link token (48 hex, like upstream's CollaboratorsInviteHelper.generateToken) is stored as
--   token_hash: SHA-256 hex, used to look the invite up when the link is opened;
--   token_enc:  AES-GCM ciphertext (key derived from SIGNING_KEY) so the owner can copy the link again
--               later — Cloudleaf sends no email (upstream does the same for reusable sharing links).
-- allow_signup: password mode only — set when an instance administrator ticks "also let them create a
-- Cloudleaf account"; the invite page then lets the holder create an account for the invited email.
-- Rows from before this migration have no token and cannot be accepted (invites were never creatable).
ALTER TABLE project_invites ADD COLUMN token_hash TEXT;
ALTER TABLE project_invites ADD COLUMN token_enc TEXT;
ALTER TABLE project_invites ADD COLUMN allow_signup INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX project_invites_token ON project_invites(token_hash);
