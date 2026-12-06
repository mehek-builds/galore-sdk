// An OAuth access token kept fresh with the bot's own refresh token. Shared by the tastytrade and Schwab samples.
/** Returns a function giving a current access token, refreshing a minute before it ends. One refresh at a time. */
export function refreshingToken({ refresh, now = Date.now }) {
  let token = null, until = 0, pending = null;
  return async () => {
    if (token && now() < until - 60_000) return token;
    pending ??= refresh().then(r => { token = r.accessToken; until = now() + r.expiresInSeconds * 1000; return token; }).finally(() => { pending = null; });
    return pending;
  };
}
