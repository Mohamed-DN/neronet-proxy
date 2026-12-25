-- An address belongs to one account, however it is written: people sign in with it and lower(email) is compared.
-- Placeholders are left out: nobody signs in with one, and usernames may differ in case only.
--
-- Where accounts already share an address the index is not made and no account is touched. The rule then holds for new
-- and changed addresses through the lock in services/AccountEmail.js; the same CREATE INDEX can be run by hand once the
-- addresses are sorted out.
DO $$
BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS users_email_once ON users (lower(email))
        WHERE lower(email) !~ '(@sovereign\.local|\.invalid)$';
EXCEPTION WHEN unique_violation THEN
    RAISE WARNING 'Some accounts share an e-mail address in another spelling: users_email_once was not created';
END
$$;
