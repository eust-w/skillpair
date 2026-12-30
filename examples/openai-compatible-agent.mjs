// Minimal OpenAI-compatible adapter for SkillPair.
//
// It intentionally has no dependencies and reads credentials only from the
// environment. Use it with:
//   --agent custom --model MODEL \
//   --env OPENAI_BASE_URL --env OPENAI_API_KEY --env OPENAI_MODEL \
//   -- node examples/openai-compatible-agent.mjs
//
// A raw chat-completions endpoint cannot discover files on its own. For the
// `auto` arm this adapter reads the mounted SKILL.md and sends it as a system
// message. The `forced` arm already receives the skill in the user prompt.
// This is an explicit, reproducible adapter policy rather than a claim that
// every OpenAI-compatible agent has native skill discovery.
import { readFileSync } from 'node:fs';

const base = (process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
const endpoint = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
const key = process.env.OPENAI_API_KEY;
const model = process.env.OPENAI_MODEL || process.env.SKILLPAIR_MODEL;
if (!key) throw Error('Set OPENAI_API_KEY and forward it with --env OPENAI_API_KEY');
if (!model) throw Error('Set --model MODEL or OPENAI_MODEL');

const prompt = readFileSync(0, 'utf8');
const messages = [];
const mounted = process.env.SKILLPAIR_SKILL_PATH;
if (mounted) {
  try {
    const skill = readFileSync(mounted, 'utf8');
    // The forced arm carries an explicit prefix, so do not duplicate its skill.
    if (!prompt.startsWith('Apply the following skill.')) {
      messages.push({
        role: 'system',
        content: `A reviewed skill is available for this task. Use it when relevant.\n\n${skill}`,
      });
    }
  } catch {
    // Missing/unreadable skill is a normal failed condition, not a reason to
    // fall back to a different skill or to leak the host filesystem.
  }
}
messages.push({ role: 'user', content: prompt });

const maxTokens = Number.parseInt(process.env.OPENAI_MAX_TOKENS ?? '1024', 10);
const timeoutMs = Number.parseInt(process.env.OPENAI_TIMEOUT_MS ?? '120000', 10);
const retries = Math.min(3, Math.max(0, Number.parseInt(process.env.OPENAI_RETRIES ?? '2', 10) || 0));
const requestBody = JSON.stringify({
  model,
  messages,
  temperature: 0,
  max_tokens: Number.isFinite(maxTokens) ? maxTokens : 1024,
});
let lastError;
for (let attempt = 0; attempt <= retries; attempt++) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number.isFinite(timeoutMs) ? timeoutMs : 120000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: requestBody,
      signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) {
      if (response.status >= 500 || response.status === 429) {
        const error = Error(`retryable HTTP ${response.status}`);
        error.retryable = true;
        throw error;
      }
      const error = Error(`OpenAI-compatible endpoint returned HTTP ${response.status}`);
      error.retryable = false;
      throw error;
    }
    let data;
    try {
      data = JSON.parse(body);
    } catch (error) {
      if (error instanceof SyntaxError) {
        const invalid = Error('OpenAI-compatible endpoint returned invalid JSON');
        invalid.retryable = false;
        throw invalid;
      }
      throw error;
    }
    const content = data.choices?.[0]?.message?.content;
    const answer = Array.isArray(content)
      ? content.map((part) => (typeof part === 'string' ? part : part?.text ?? '')).join('')
      : content;
    if (typeof answer !== 'string') {
      const error = Error('OpenAI-compatible response has no message content');
      error.retryable = false;
      throw error;
    }
    process.stdout.write(answer);
    lastError = null;
    break;
  } catch (error) {
    lastError = error;
    if (attempt === retries || error.retryable === false) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(2000, 250 * 2 ** attempt)));
  } finally {
    clearTimeout(timer);
  }
}
if (lastError) throw Error(lastError.name === 'AbortError' ? 'OpenAI-compatible request timed out' : lastError.message);
