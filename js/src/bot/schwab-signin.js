// Schwab's sign-in, done for the person: open Schwab's approval page, take the address they land on, trade the code
// in it for a refresh token, and pick their account. Only Schwab is contacted; nothing goes to Galore.
export const SCHWAB_CALLBACK = 'https://127.0.0.1';

export function schwabCode(pasted) {
  let u; try { u = new URL(pasted.trim()); } catch { return null; }
  const code = u.searchParams.get('code');
  return code && code.length < 2000 ? code : null;
}

export async function schwabSignIn({ values, ask, out, browser, fetchImpl = fetch, missing = [] }) {
  const id = values.SCHWAB_CLIENT_ID, secret = values.SCHWAB_CLIENT_SECRET;
  if (!id || !secret) throw new Error('Schwab needs the App Key and Secret first.');
  const link = `https://api.schwabapi.com/v1/oauth/authorize?client_id=${encodeURIComponent(id)}&redirect_uri=${encodeURIComponent(SCHWAB_CALLBACK)}`;
  out('\nNow sign in to Schwab and allow access. Opening Schwab\'s sign-in page.');
  browser(link);
  // The link carries the App Key, so it goes on the keys page (or the terminal), not into an AI's chat.
  (ask.show ?? out)(`If it did not open: ${link}`);
  out('When you finish, your browser shows a page that does not load. That is expected.');
  let code = null;
  while (!code) {
    code = schwabCode(await ask('Copy the whole address from the address bar and paste it here: '));
    if (!code) out('That address has no code in it. Paste the full address that starts with https://127.0.0.1');
  }
  const basic = `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
  const res = await fetchImpl('https://api.schwabapi.com/v1/oauth/token', { method: 'POST', redirect: 'error',
    headers: { Authorization: basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: SCHWAB_CALLBACK }).toString() });
  const token = await res.json().catch(() => null);
  if (res.status !== 200 || typeof token?.refresh_token !== 'string') throw new Error(`Schwab did not accept the sign-in (HTTP ${res.status}). Codes last about 30 seconds: run this again and paste quickly.`);
  const found = { SCHWAB_REFRESH_TOKEN: token.refresh_token };
  if (missing.includes('SCHWAB_ACCOUNT_NUMBER') && !values.SCHWAB_ACCOUNT_NUMBER) {
    const r = await fetchImpl('https://api.schwabapi.com/trader/v1/accounts/accountNumbers', { headers: { Authorization: `Bearer ${token.access_token}`, Accept: 'application/json' }, redirect: 'error' });
    const accounts = (await r.json().catch(() => [])).filter?.(a => typeof a?.accountNumber === 'string') ?? [];
    if (accounts.length === 1) found.SCHWAB_ACCOUNT_NUMBER = accounts[0].accountNumber;
    else if (accounts.length > 1) {
      accounts.forEach((a, i) => out(`  ${i + 1}. Account ending ${a.accountNumber.slice(-4)}`));
      let pick = 0;
      while (!(pick >= 1 && pick <= accounts.length)) pick = Number(await ask(`Which account should the bot use (1-${accounts.length})? `));
      found.SCHWAB_ACCOUNT_NUMBER = accounts[pick - 1].accountNumber;
    } else found.SCHWAB_ACCOUNT_NUMBER = await ask('Your Schwab account number: ');
    out(`Using the account ending ${found.SCHWAB_ACCOUNT_NUMBER.slice(-4)}.`);
  }
  out('Signed in. Schwab signs you out every 7 days. Then run the same command with setup instead of check.');
  return found;
}
