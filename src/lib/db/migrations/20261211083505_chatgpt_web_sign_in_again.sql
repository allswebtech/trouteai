-- ChatGPT Web accounts saved by an older release were switched off at the upgrade with the words
-- "Provider integration retired from TRouteAI", while the ChatGPT Web card is still offered. The
-- card now keeps a browser storage state (it takes the session cookie or the whole storage state of a
-- signed-in chatgpt.com browser) and runs the chat in a local Chrome or Chromium; the cookie an older
-- release saved is not carried over, so such an account needs a new sign-in. Only the account's
-- text changes: it says what is true and what to do. The account stays off until it is signed in
-- again. Rows of the retired "cgpt-web" id keep their text (that id is retired, and a trigger
-- keeps its rows as they are).

UPDATE provider_connections
SET last_error = 'Sign in again on the ChatGPT Web card: paste the session cookie (or the storage state) of a signed-in chatgpt.com browser; the cookie saved here is not carried over. ChatGPT Web now needs Chrome or Chromium on this computer. Then remove this account.',
    updated_at = datetime('now')
WHERE lower(trim(provider, char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)))
    = 'chatgpt-web'
  AND last_error = 'Provider integration retired from TRouteAI'
  AND last_error_source = 'migration:retire-chatgpt-web';
