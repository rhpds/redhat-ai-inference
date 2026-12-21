import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

// bench.js — MaaS burst generator for Module 6 (Monitor Performance).
// Fetch with:
//   wget https://raw.githubusercontent.com/rhpds/redhat-ai-inference/rhoai-3.6-ga/content/modules/ROOT/assets/files/bench.js
// All configuration arrives via -e flags — nothing here is cluster-specific.

const API_KEY    = __ENV.OPENAI_API_KEY;
const MODEL_NAME = __ENV.OPENAI_MODEL_NAME;
const BASE_URL   = __ENV.OPENAI_BASE_URL;

if (!API_KEY)    throw new Error('Set OPENAI_API_KEY via -e');
if (!MODEL_NAME) throw new Error('Set OPENAI_MODEL_NAME via -e');
if (!BASE_URL)   throw new Error('Set OPENAI_BASE_URL via -e');

const CONCURRENCY     = __ENV.CONCURRENCY     || '8';
const REQUESTS_PER_VU = parseInt(__ENV.REQUESTS_PER_VU || '16', 10);
const MAX_TOKENS      = parseInt(__ENV.MAX_TOKENS      || '2048', 10);
const INSECURE        = (__ENV.INSECURE     || 'false') === 'true';
const NO_KEEPALIVE    = (__ENV.NO_KEEPALIVE || 'false') === 'true';
const THINKING        = (__ENV.THINKING     || 'false') === 'true';

const levels = CONCURRENCY.split(',').map(s => parseInt(s.trim(), 10));

const scenarios = {};
levels.forEach(c => {
  scenarios[`c_${c}`] = {
    executor: 'per-vu-iterations',
    vus: c,
    iterations: REQUESTS_PER_VU,
    maxDuration: '10m',
    gracefulStop: '120s',
    exec: 'bench',
    tags: { concurrency: String(c) },
  };
});

export const options = {
  scenarios,
  insecureSkipTLSVerify: INSECURE,
  noConnectionReuse: NO_KEEPALIVE,
};

// the k6 summary surfaces these — the same numbers the Usage dashboard charts
const rate_limited = new Counter('rate_limited_429');
const tokens_used  = new Counter('tokens_consumed');

const url = `${BASE_URL}/chat/completions`;

const prompts = [
  'In one sentence, why is observability critical for a production AI service?',
  'Say hello in one word.',
  'What is 2+2?',
  'Name a planet.',
];

const params = {
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${API_KEY}`,
  },
  timeout: '120s',
};

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 500;
// ext_proc overflow / other unexpected rejections: log the first body so the
// failure is diagnosable, but don't flood the terminal
let warned = false;

export function setup() {
  console.log(`URL: ${url}   model: ${MODEL_NAME}   max_tokens: ${MAX_TOKENS}`);
  console.log(`concurrency: [${levels.join(', ')}]   requests/VU: ${REQUESTS_PER_VU}   thinking: ${THINKING}`);
}

export function bench() {
  const prompt = prompts[Math.floor(Math.random() * prompts.length)];
  const body = {
    model: MODEL_NAME,
    messages: [{ role: 'user', content: prompt }],
    max_tokens: MAX_TOKENS,
  };
  // vLLM chat-template knob for reasoning-style models
  body.chat_template_kwargs = { enable_thinking: THINKING };
  const payload = JSON.stringify(body);

  let res;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    res = http.post(url, payload, params);
    // any HTTP response is final — 429s and 5xx are never retried (retrying
    // an overloaded gateway only amplifies the overload)
    if (res.status > 0) break;
    if (attempt < MAX_RETRIES - 1) sleep(RETRY_DELAY_MS / 1000);
  }

  if (res.status === 429) {
    rate_limited.add(1); // the module-3 token rate limit doing its job
  } else if (res.status === 200) {
    try { tokens_used.add(res.json('usage.total_tokens')); } catch (e) {}
  } else if (res.status !== 0 && !warned) {
    warned = true;
    console.error(`unexpected status ${res.status}: ${String(res.body).slice(0, 200)}`);
  }

  check(res, {
    'status is 200 or rate-limited': (r) => r.status === 200 || r.status === 429,
  });
}
