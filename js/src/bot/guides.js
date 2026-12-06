// Where to get each broker setting, in plain steps. Sources: each broker's own help or developer pages (December 2026).
// `auto` settings are filled in by the guide's sign-in instead of asked for. `secret` answers are not shown on screen.
import { schwabSignIn, SCHWAB_CALLBACK } from './schwab-signin.js';

/**
 * @typedef {{ label: string, where: string, secret?: boolean, multiline?: boolean, shortLived?: boolean }} AskedSetting
 * @typedef {{ auto: true, shortLived?: boolean }} AutoSetting
 * @typedef {AskedSetting | AutoSetting} Setting
 * @typedef {{ name: string, where: string, steps: string[], note?: string, settings: Record<string, Setting>, signIn?: (opts: { values: Record<string, string | undefined>, ask: Ask, out: (line: string) => void, browser?: (url: string) => void, fetchImpl?: typeof fetch, missing?: string[] }) => Promise<Record<string, string>> }} Guide
 * @typedef {{ (text: string, secret?: boolean, multiline?: boolean, meta?: { hint?: string, n?: number, total?: number, label?: string }): Promise<string>, guide?: (guide: { name: string, where: string, steps: string[], note?: string, logo?: string }) => void, show?: (line: string) => void, close?: (failure?: unknown) => Promise<void> | void }} Ask
 */

/** @param {string} label @param {string} where @param {boolean} [secret] @returns {AskedSetting} */
const s = (label, where, secret = false) => ({ label, where, secret });
// `auto` settings come from the guide's sign-in; on `setup` only the sign-in runs again when the rest is saved.
const NO_WITHDRAW = 'Leave withdrawals off.';

/** @type {Record<string, Guide>} */
export const GUIDES = {
  schwab: {
    name: 'Charles Schwab', where: 'https://developer.schwab.com',
    steps: ['Make a developer login at developer.schwab.com. Use your Schwab account email.', 'Go to Dashboard, then Apps, then Create App.',
      'Request Trader API - Individual access, then add Accounts and Trading Production to the app.', `Set the callback URL to exactly ${SCHWAB_CALLBACK}`,
      'Submit, then wait until the app says Ready For Use. This can take a few days.', 'Open the app and find its App Key and Secret.'],
    note: 'Galore then opens Schwab so you can sign in. You do not need to find the other settings.',
    settings: { SCHWAB_CLIENT_ID: s('App Key', 'Your App Key is on the app page in the Schwab developer portal.'),
      SCHWAB_CLIENT_SECRET: s('Secret', 'The Secret is on the same app page.', true),
      SCHWAB_REFRESH_TOKEN: { auto: true }, SCHWAB_ACCOUNT_NUMBER: { auto: true } },
    signIn: schwabSignIn,
  },
  webull: {
    name: 'Webull', where: 'https://www.webull.com',
    steps: ['Sign in at webull.com. You need an open Webull US account.', 'Click your picture, then Developer Console.',
      'Click Access Credentials, then API Keys, then Apply for API Service.', 'Wait for approval, usually 1 to 2 business days.',
      'Click Register an API Application, name it, tick Market Data and Trading, and Submit.', 'Click Generate Key and copy both values before closing. They show once.'],
    settings: { WEBULL_APP_KEY: s('App Key', 'The App Key from the Generate Key window.'), WEBULL_APP_SECRET: s('App Secret', 'The App Secret from the same window.', true),
      WEBULL_ACCOUNT_ID: s('Account ID', 'Your Webull account ID, shown on your account page in the Webull app.') },
  },
  kraken: {
    name: 'Kraken', where: 'https://pro.kraken.com/app/settings/api',
    steps: ['Sign in to Kraken Pro.', 'Click the person icon, then Settings, then the API tab.', 'Click Create API key and name it.',
      'Tick Query Funds, Query Open Orders & Trades, Query Closed Orders & Trades, and Create & Modify Orders.', 'Leave Withdraw Funds off. Click Generate key.',
      'Copy the API key and Private key now.'],
    settings: { KRAKEN_API_KEY: s('API key', 'The API key shown after Generate key.'), KRAKEN_API_SECRET: s('Private key', 'The Private key on the same screen.', true) },
  },
  coinbase: {
    name: 'Coinbase', where: 'https://portal.cdp.coinbase.com/api-keys/secret',
    steps: ['Sign in with your Coinbase login.', 'Click Create API key and give it a nickname.', 'Under API restrictions, turn on View and Trade. Leave Transfer off.',
      'Under Advanced Settings, choose ECDSA (not Ed25519).', 'Click Create API key and enter your 2FA code.', 'Copy the key name and private key from the window.'],
    settings: { COINBASE_KEY_NAME: s('Key name', 'Starts with organizations/ and is shown in the window.'),
      COINBASE_PRIVATE_KEY: { ...s('Private key', 'Starts with -----BEGIN EC PRIVATE KEY-----. Paste all of it.', true), multiline: true } },
  },
  binance: {
    name: 'Binance', where: 'https://www.binance.com/en/my/settings/api-management',
    steps: ['Turn on 2FA, finish identity checks, and deposit any amount to Spot.', 'Open API Management and click Create API.', 'Choose System-generated, add a label, and confirm with 2FA.',
      'Copy the API Key and Secret Key now.', 'Edit the key: add your IP address, then turn on spot trading.', 'Leave withdrawals off. Without an IP address the key can only read.'],
    note: 'binance.com is not for US residents.',
    settings: { BINANCE_API_KEY: s('API Key', 'Shown on API Management after you create it.'), BINANCE_API_SECRET: s('Secret Key', 'Shown once, right after you create the key.', true) },
  },
  bybit: {
    name: 'Bybit', where: 'https://www.bybit.com/app/user/api-management',
    steps: ['Sign in on the Bybit website (the app cannot make keys).', 'Click Create New Key, then System-generated API Keys.', 'Choose Read-Write.',
      `Under SPOT, tick Trade. ${NO_WITHDRAW}`, 'Confirm with Google Authenticator.', 'Copy the API Key and Secret now.'],
    note: 'Bybit is not for US residents. New accounts may wait 48 hours.',
    settings: { BYBIT_API_KEY: s('API Key', 'Shown after you confirm.'), BYBIT_API_SECRET: s('Secret', 'Shown in the same window, once.', true) },
  },
  okx: {
    name: 'OKX', where: 'https://www.okx.com/account/my-api',
    steps: ['Open Profile, then API and connections.', 'Click Create API key and name it.', 'Add your IP address.', 'Tick Read and Trade. Leave Withdraw off.',
      'Make up a passphrase and write it down.', 'Confirm with 2FA, then copy the API key and Secret key.'],
    note: 'US and Australia users sign in at app.okx.com.',
    settings: { OKX_API_KEY: s('API key', 'Shown after you create the key.'), OKX_API_SECRET: s('Secret key', 'Shown when you create the key.', true),
      OKX_PASSPHRASE: s('Passphrase', 'The passphrase you made up. OKX cannot show it again.', true) },
  },
  bitget: {
    name: 'Bitget', where: 'https://www.bitget.com/account/newapi',
    steps: ['Turn on Google Authenticator first.', 'Click your profile icon, then API Keys, then Create API Key.', 'Choose system-generated, add a note, and make up a passphrase.',
      `Choose read/write with trading. ${NO_WITHDRAW}`, 'Add your IP address and finish the codes.', 'Copy the API key and secret now.'],
    note: 'Bitget is not for US residents.',
    settings: { BITGET_API_KEY: s('API key', 'Shown after the codes.'), BITGET_API_SECRET: s('Secret', 'Shown once when you create it.', true),
      BITGET_PASSPHRASE: s('Passphrase', 'The passphrase you made up.', true), BITGET_SYMBOL: s('Pair to trade (for example BTCUSDT)', 'The market your bot trades.') },
  },
  'robinhood-crypto': {
    name: 'Robinhood Crypto', where: 'https://docs.robinhood.com/crypto/trading/',
    steps: ['Run the key script in Robinhood\'s crypto API docs. It makes a public key and a private key.', 'Sign in to Robinhood on a computer browser.', 'Open your crypto account settings and click Add key.',
      'Paste your public key, tick the read actions and v2 order placing.', 'Save, then copy the API key Robinhood shows.'],
    note: 'US Robinhood Crypto customers only.',
    settings: { ROBINHOOD_API_KEY: s('API key', 'Shown after you save the key in Robinhood.'), ROBINHOOD_PRIVATE_KEY: s('Private key', 'The private half from the script. Robinhood never sees it.', true) },
  },
  tastytrade: {
    name: 'tastytrade', where: 'https://my.tastytrade.com',
    steps: ['Go to Manage, My Profile, API, then OAuth Applications.', 'Click + New OAuth client.', 'Set the Redirect URI (where you return after signing in) to https://localhost.',
      'Tick read, trade and openid.', 'Copy the Client Secret, then click Finish Setup.', 'Click Manage, then Create Grant, and copy the refresh token.'],
    settings: { TASTYTRADE_CLIENT_SECRET: s('Client Secret', 'Shown once while you create the app.', true),
      TASTYTRADE_REFRESH_TOKEN: s('Refresh token', 'Shown after Create Grant.', true), TASTYTRADE_ACCOUNT: s('Account number', 'Your tastytrade account number.') },
  },
  tradovate: {
    name: 'Tradovate', where: 'https://trader.tradovate.com',
    steps: ['You need a live account with more than $1,000.', 'Open Application Settings, then Add-Ons, and buy API Access.', 'Open the API Access tab and click Generate API Key.',
      'Sign the agreement, choose trading and read, and Generate.', 'Copy the key details now. They show once.', 'Get an access token with them, as shown at api.tradovate.com.'],
    note: 'API Access is a paid monthly add-on. Access tokens last about 80 minutes.',
    settings: { TRADOVATE_ACCESS_TOKEN: { ...s('Access token', 'Made from your API key details. It lasts about 80 minutes.', true), shortLived: true }, TRADOVATE_ACCOUNT_ID: s('Account ID', 'Your numeric Tradovate account ID.') },
  },
  ibkr: {
    name: 'Interactive Brokers', where: 'https://www.interactivebrokers.com/campus/trading-lessons/launching-and-authenticating-the-gateway/',
    steps: ['Install Java.', 'Download clientportal.gw.zip from Interactive Brokers and unzip it.', 'In that folder run bin/run.sh root/conf.yaml (Windows: bin\\run.bat root\\conf.yaml).',
      'Open https://localhost:5000 and sign in with your usual login.', 'Wait for "client login succeeds". Sign in again each day.'],
    note: 'Needs IBKR Pro. Your browser warns about the localhost certificate; that is expected.',
    settings: { IBKR_ACCOUNT_ID: s('Account number (like U1234567)', 'Shown at the top right of IBKR Client Portal.') },
  },
  oanda: {
    name: 'OANDA', where: 'https://www.oanda.com',
    steps: ['In OANDA Hub, open your account, then API access.', 'Accept the license if asked, then click Generate.', 'Copy the token now. OANDA keeps no copy.',
      'Click Accounts and copy your account number. It looks like 001-001-1234567-001.'],
    settings: { OANDA_TOKEN: s('Token', 'The token from API access in OANDA Hub.', true), OANDA_ACCOUNT_ID: s('Account number', 'Looks like 001-001-1234567-001, on the Accounts page.') },
  },
  polymarket: {
    name: 'Polymarket', where: 'https://polymarket.com',
    steps: ['Copy your wallet address from the profile menu.', 'Signed up by email before May 2026? Open reveal.magic.link/polymarket, click Export Private Key, and save it.',
      'Make your API key, secret and passphrase from it, as shown at docs.polymarket.com (search: API keys).'],
    note: 'Your private key controls your money. Polymarket never asks for it.',
    settings: { POLYMARKET_ADDRESS: s('Wallet address', 'From the profile menu.'), POLYMARKET_API_KEY: s('API key', 'Made from your private key.'),
      POLYMARKET_SECRET: s('API secret', 'Made with the API key.', true), POLYMARKET_PASSPHRASE: s('API passphrase', 'Made with the API key.', true) },
  },
  hyperliquid: {
    name: 'Hyperliquid', where: 'https://app.hyperliquid.xyz/API',
    steps: ['Connect your main wallet at app.hyperliquid.xyz.', 'Open the API page and name an API wallet.', 'Generate it, set how many days it lasts (up to 180), and authorize it.',
      'Copy its private key now.'],
    note: 'API wallets can trade but cannot withdraw.',
    settings: { HYPERLIQUID_USER: s('Main wallet address', 'The wallet you connected.'), HYPERLIQUID_SIGNER: s('API wallet address', 'The address of the API wallet you made.') },
  },
  mt5: {
    name: 'MetaTrader 5', where: 'https://www.metatrader5.com',
    steps: ['Open MetaTrader 5 and sign in to your broker.', 'Your login number is at the top of the window, or under Navigator, Accounts.',
      'Windows only. Turn on Algo Trading in the toolbar.', 'In Tools, Options, Expert Advisors, untick "Disable automatic trading through the external Python API".',
      'Start mt5_bridge.py on the same Windows computer (it is in the bots folder).'],
    settings: { GATE_MT5_ACCOUNT: s('Login number', 'At the top of the MetaTrader 5 window.'),
      GATE_MT5_BRIDGE_TOKEN: s('Bridge token (32+ characters)', 'Make up a long password. Start mt5_bridge.py with the same password as GATE_MT5_BRIDGE_TOKEN.', true) },
  },
};
const tradovate = GUIDES['tradovate'];
if (tradovate) GUIDES['ninjatrader'] = tradovate;
