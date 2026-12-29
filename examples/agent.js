// Offline, deterministic routing client for testing the adapter protocol, not an LLM.
import { existsSync, readFileSync } from 'node:fs';
const policy = '.agents/skills/dispatch/references/routes.json';
const rules = existsSync(policy) ? JSON.parse(readFileSync(policy)) : {};
const ticket = JSON.parse(readFileSync('ticket.json'));
const key = (value) => value.trim().toLowerCase();
console.log(
  rules.priorities?.[key(ticket.priority)] ??
    rules.topics?.[key(ticket.topic)] ??
    rules.default ??
    'inbox',
);
