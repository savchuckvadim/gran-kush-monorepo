-- Personal data of the account profile is stored encrypted (TASK-824): `birthday`, `phone` and
-- `address` hold the ciphertext `enc1:…`, which is longer than the plain value and is not a date.
-- The columns become unbounded text; the API still limits the plain value (40 / 500 characters).
--
-- Existing values stay readable: the birthday is kept as `YYYY-MM-DD`, and the API encrypts every
-- plain value on its next start (PersonalDataBackfill).

ALTER TABLE "account_profiles"
    ALTER COLUMN "birthday" TYPE TEXT USING to_char("birthday", 'YYYY-MM-DD'),
    ALTER COLUMN "phone" TYPE TEXT,
    ALTER COLUMN "address" TYPE TEXT;
