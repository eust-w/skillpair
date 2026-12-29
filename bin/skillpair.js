#!/usr/bin/env node
import { main } from '../src/cli.js';
try {
  const result = await main(process.argv.slice(2));
  console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
  if (process.argv[2] === 'check' && result.missing.length) process.exitCode = 2;
} catch (e) {
  console.error(JSON.stringify({ error: e.message }));
  process.exitCode = 1;
}
