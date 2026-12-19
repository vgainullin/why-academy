-- Email + password sign-in. Both NULL on accounts made with a passkey until set.
ALTER TABLE accounts ADD COLUMN email TEXT;
ALTER TABLE accounts ADD COLUMN password_hash TEXT;
CREATE UNIQUE INDEX accounts_email ON accounts(email);
