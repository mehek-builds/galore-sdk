#!/usr/bin/env node
// galore-sdk CLI: check a trade against a person's rules using Galore's hosted practice API (no key).
import { readFile } from 'node:fs/promises';
import { Galore, GaloreError, makeOrder } from './index.js';

const HELP = `Galore (trygalore.com): check an AI trade against a person's rules. Practice API, no key.

Usage:
  galore-sdk check --symbol AAPL --qty 2 --price 190 [--side buy|sell] [--agent ID] [--rules rules.json] [--json]
  galore-sdk example            print example rules and an order as JSON

Docs: https://trygalore.com/developers/sandbox`;

function parse(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    if (key === 'json' || key === 'help') flags[key] = true;
    else flags[key] = rest[++i];
  }
  return { command, flags };
}

async function main() {
  const { command, flags } = parse(process.argv.slice(2));
  if (!command || flags.help || command === 'help') { console.log(HELP); return 0; }
  const galore = new Galore();
  if (command === 'example') { console.log(JSON.stringify(await galore.exampleRules(), null, 2)); return 0; }
  if (command !== 'check') { console.error(HELP); return 2; }
  for (const key of ['symbol', 'qty', 'price']) if (flags[key] === undefined) { console.error(`galore-sdk: --${key} is required\n\n${HELP}`); return 2; }
  const agent = flags.agent || 'my-trading-agent';
  const qty = Number(flags.qty);
  const price = Number(flags.price);
  if (!(Number.isFinite(qty) && qty > 0 && Number.isFinite(price) && price > 0)) { console.error('galore-sdk: --qty and --price must be numbers above 0'); return 2; }
  let rules;
  if (flags.rules) {
    try { rules = JSON.parse(await readFile(flags.rules, 'utf8')); }
    catch (error) { console.error(`galore-sdk: could not read --rules: ${error.message}`); return 2; }
  } else {
    rules = (await galore.exampleRules()).rules;
    if (!rules.agents.includes(agent)) rules.agents.push(agent);
  }
  const order = makeOrder({ instrument: flags.symbol, side: flags.side || 'buy', quantity: qty, limitPrice: price, connectionId: rules.connectionId || 'practice-account' });
  const result = await galore.check(agent, rules, order);
  if (flags.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`${result.decision.toUpperCase()}: ${result.summary}`);
    for (const item of result.checks) console.log(`  ${item.passed ? 'ok ' : 'NO '} ${item.rule}: ${item.detail}`);
  }
  return result.decision === 'allowed' ? 0 : 1;
}

main().then(code => { process.exitCode = code; }, error => {
  console.error(`galore-sdk: ${error.message}${error instanceof GaloreError && error.field ? ` (${error.field})` : ''}`);
  process.exitCode = 2;
});
