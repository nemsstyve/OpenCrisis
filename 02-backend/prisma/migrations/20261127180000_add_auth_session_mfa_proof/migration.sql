-- Preuve MFA persistante par session.
-- NULL : aucune validation MFA attestee.
ALTER TABLE "AuthSession"
ADD COLUMN "mfaVerifiedAt" TIMESTAMP(3);
