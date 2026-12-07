#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { Galore, GaloreError, makeOrder } from './index.js';
import { run as runLive, CliError, LIVE_COMMANDS, LIVE_HELP, origin } from './live.js';

let helpTextPromise;
function helpText() {
  helpTextPromise ??= import('./bot.js').then(({ BOT_HELP }) => `Galore (trygalore.com): check every AI trade against a person's rules before it reaches the brokerage.

Practice API (no key, nothing saved):
  galore check --symbol AAPL --qty 2 --price 190 [--side buy|sell] [--agent ID] [--rules rules.json] [--json]
  galore check --symbol AAPL --usd 500 --market-price 190    a market order in dollars
    Size: --qty (shares) or --usd (dollars). Price: --price (limit) or --market-price (market; the price to check it at).
  galore example            print example rules and an order as JSON
  Practice exit codes: 0 allowed, 1 not allowed, 2 bad input.

${LIVE_HELP}

${BOT_HELP}

galore and galore-sdk are the same command. Docs: https://trygalore.com/developers/sandbox`);
  return helpTextPromise;
}

/** @param {string[]} argv @returns {{ command: string | undefined, flags: Record<string, string | true | undefined> }} */
function parse(argv) {
  const [command, ...rest] = argv;
  /** @type {Record<string, string | true | undefined>} */
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined || !arg.startsWith('--')) continue;
    const key = arg.slice(2);
    if (key === 'json' || key === 'help') flags[key] = true;
    else flags[key] = rest[++i];
  }
  return { command, flags };
}

/** @param {unknown} error */
function errorText(error) {
  if (typeof error === 'object' && error !== null && 'message' in error) return String(error.message);
  return undefined;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === '--version' || argv[0] === '-v') { console.log(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version); return 0; }
  const first = argv.find((a, i) => {
    const prev = argv[i - 1];
    return !a.startsWith('-') && (prev === undefined || !['--url', '--label'].includes(prev));
  });
  if (argv[0] === 'bot') {
    const { runBot } = await import('./bot.js');
    const stop = new AbortController();
    process.once('SIGINT', () => { console.error('Stopping. Your bot is unlinked until you run this again.'); stop.abort(); setTimeout(() => process.exit(0), 2000).unref(); });
    const url = process.env['GALORE_URL'];
    /** @type {{ signal: AbortSignal, base?: string }} */
    const botOptions = { signal: stop.signal };
    if (url) botOptions.base = origin(url);
    try { return await runBot(argv.slice(1), botOptions); }
    catch (error) { console.error(`galore: ${errorText(error)}`); return error instanceof CliError ? error.code : 1; }
  }
  if (first !== undefined && LIVE_COMMANDS.includes(first)) {
    try { return await runLive(argv); }
    catch (error) { console.error(`galore: ${errorText(error)}`); return error instanceof CliError ? error.code : 1; }
  }
  const { command, flags } = parse(argv);
  if (!command || flags['help'] || command === 'help') { console.log(await helpText()); return 0; }
  const galore = new Galore();
  if (command === 'example') { console.log(JSON.stringify(await galore.exampleRules(), null, 2)); return 0; }
  if (command !== 'check') { console.error(await helpText()); return 2; }
  for (const [key, value] of Object.entries(flags)) if (value === undefined) { console.error(`galore-sdk: --${key} needs a value`); return 2; }
  if (flags['symbol'] === undefined || flags['symbol'] === true) { console.error(`galore-sdk: --symbol is required\n\n${await helpText()}`); return 2; }
  if ((flags['qty'] === undefined) === (flags['usd'] === undefined)) { console.error(`galore-sdk: give --qty (shares) or --usd (dollars), one of the two\n\n${await helpText()}`); return 2; }
  if ((flags['price'] === undefined) === (flags['market-price'] === undefined)) { console.error(`galore-sdk: give --price (a limit order) or --market-price (a market order), one of the two\n\n${await helpText()}`); return 2; }
  const agentFlag = flags['agent'];
  const agent = agentFlag === undefined || agentFlag === true ? 'my-trading-agent' : agentFlag;
  /** @type {Record<string, number>} */
  const numbers = {};
  for (const key of ['qty', 'usd', 'price', 'market-price']) {
    if (flags[key] === undefined) continue;
    const value = Number(flags[key]);
    if (flags[key] === true || !(Number.isFinite(value) && value > 0)) { console.error(`galore-sdk: --${key} must be a number above 0`); return 2; }
    numbers[key] = value;
  }
  /** @type {import('./galore.js').Rules} */
  let rules;
  if (flags['rules'] && flags['rules'] !== true) {
    try { rules = JSON.parse(await readFile(flags['rules'], 'utf8')); }
    catch (error) { console.error(`galore-sdk: could not read --rules: ${errorText(error)}`); return 2; }
  } else {
    rules = (await galore.exampleRules()).rules;
    if (!rules.agents.includes(agent)) rules.agents.push(agent);
  }
  const symbol = flags['symbol'];
  const sideFlag = flags['side'];
  const side = typeof sideFlag === 'string' ? sideFlag : 'buy';
  const base = { instrument: typeof symbol === 'string' ? symbol : String(symbol ?? ''), side: /** @type {'buy' | 'sell'} */ (side), connectionId: rules.connectionId || 'practice-account' };
  const size = numbers['qty'] !== undefined ? { quantity: numbers['qty'] } : { notionalUsd: /** @type {number} */ (numbers['usd']) };
  const order = numbers['price'] !== undefined ? makeOrder({ ...base, ...size, limitPrice: numbers['price'] }) : makeOrder({ ...base, ...size });
  const result = await galore.check(agent, rules, order, numbers['market-price'] !== undefined ? { marketPrice: numbers['market-price'] } : undefined);
  if (flags['json']) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`${result.decision.toUpperCase()}: ${result.summary}`);
    for (const item of result.checks) console.log(`  ${item.passed ? 'ok ' : 'NO '} ${item.rule}: ${item.detail}`);
  }
  return result.decision === 'allowed' ? 0 : 1;
}

process.stdout.on('error', error => { if (error.code === 'EPIPE') process.exit(0); throw error; });
main().then(code => { process.exitCode = code; }, error => {
  console.error(`galore-sdk: ${errorText(error)}${error instanceof GaloreError && error.field ? ` (${error.field})` : ''}`);
  process.exitCode = 2;
});
