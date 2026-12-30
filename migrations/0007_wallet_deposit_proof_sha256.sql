-- Store a digest for newly uploaded proofs and reject reuse across deposits.
ALTER TABLE wallet_deposits
  ADD COLUMN IF NOT EXISTS proof_sha256 CHAR(64);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_deposits_proof_sha256_uidx
  ON wallet_deposits(proof_sha256)
  WHERE proof_sha256 IS NOT NULL;
