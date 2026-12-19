// scripts/llm.mjs
// Provider-agnostic LLM adapter. ONE env var (LLM_PROVIDER) swaps providers.
// Zero code changes for callers. Common JSON output contract.

import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

const PROVIDERS = {
  anthropic: {
    label: "Anthropic",
    defaultModel: "claude-haiku-4-5",
    // Web search is a paid tool-use call on top of normal token cost.
    // RSS feeds already cover the news flow — disable by default to keep
    // each call to a single billable API request.
    webSearch: false,
    rates: { in: 1.0, out: 5.0 },
  },
  openai: {
    label: "OpenAI",
    defaultModel: "gpt-4o-mini",
    baseURL: "https://api.openai.com/v1",
    webSearch: true,
    rates: { in: 0.15, out: 0.6 },
  },
  gemini: {
    label: "Google Gemini",
    defaultModel: "gemini-2.0-flash",   // 2.5-flash has extended thinking (~14min); 2.0-flash is fast
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
    webSearch: false,
    rates: { in: 0.075, out: 0.3 },
  },
  groq: {
    label: "Groq",
    // llama-3.3-70b-versatile was retired by Groq on 2026-08-16 (404s since).
    // gpt-oss-120b is Groq's recommended production replacement.
    defaultModel: "openai/gpt-oss-120b",
    baseURL: "https://api.groq.com/openai/v1",
    webSearch: false,
    rates: { in: 0.59, out: 0.79 },
  },
  deepseek: {
    label: "DeepSeek",
    defaultModel: "deepseek-chat",
    baseURL: "https://api.deepseek.com/v1",
    webSearch: false,
    rates: { in: 0.27, out: 1.1 },
  },
  // Any OpenAI-compatible endpoint, e.g. a self-hosted gateway such as
  // OmniRoute. Set LLM_BASE_URL, LLM_API_KEY and LLM_MODEL.
  custom: {
    label: "OpenAI-compatible endpoint",
    defaultModel: "auto",
    baseURL: process.env.LLM_BASE_URL,
    webSearch: false,
    rates: { in: 0, out: 0 },
  },
  openrouter: {
    label: "OpenRouter",
    defaultModel: "anthropic/claude-haiku-4-5",
    baseURL: "https://openrouter.ai/api/v1",
    webSearch: false,
    rates: { in: 1.0, out: 5.0 },
  },
};

const PROVIDER = process.env.LLM_PROVIDER || "anthropic";

// Per-provider key env vars. Resolved before the generic LLM_API_KEY
// fallback so swapping LLM_PROVIDER doesn't require re-pasting the key.
// Each provider's dedicated env var also matches what the workflow YAML
// already exposes (GROQ_API_KEY, ANTHROPIC_API_KEY).
const PROVIDER_KEYS = {
  anthropic: process.env.ANTHROPIC_API_KEY,
  groq:      process.env.GROQ_API_KEY,
  openai:    process.env.OPENAI_API_KEY,
  gemini:    process.env.GEMINI_API_KEY,
  deepseek:  process.env.DEEPSEEK_API_KEY,
  openrouter: process.env.OPENROUTER_API_KEY,
  custom:    process.env.LLM_API_KEY,
};
const API_KEY = PROVIDER_KEYS[PROVIDER] || process.env.LLM_API_KEY;

// LLM_MODEL is provider-specific. If the configured model doesn't even
// loosely match the active provider, fall back to that provider's default
// instead of sending a nonsense model name (e.g. claude-* to Groq).
function looksValidForProvider(model, provider) {
  if (!model) return false;
  const m = model.toLowerCase();
  if (provider === "anthropic") return m.includes("claude");
  if (provider === "groq")      return m.includes("gpt-oss") || m.includes("qwen") || m.includes("llama") || m.includes("kimi");
  if (provider === "openai")    return m.startsWith("gpt") || m.startsWith("o");
  if (provider === "gemini")    return m.includes("gemini");
  if (provider === "deepseek")  return m.includes("deepseek");
  return true; // openrouter accepts any
}
const userModel = process.env.LLM_MODEL;
const MODEL = looksValidForProvider(userModel, PROVIDER) ? userModel : PROVIDERS[PROVIDER]?.defaultModel;

if (!PROVIDERS[PROVIDER]) {
  throw new Error(`Unknown LLM_PROVIDER "${PROVIDER}". Valid: ${Object.keys(PROVIDERS).join(", ")}`);
}
if (!API_KEY) {
  throw new Error(`LLM_API_KEY missing for provider "${PROVIDER}"`);
}
if (PROVIDER === "custom" && !process.env.LLM_BASE_URL) {
  throw new Error(`LLM_BASE_URL is required when LLM_PROVIDER=custom`);
}

export function getProviderInfo() {
  return {
    name: PROVIDERS[PROVIDER].label,
    provider: PROVIDER,
    model: MODEL,
    supportsWebSearch: PROVIDERS[PROVIDER].webSearch,
  };
}

// ============================================================
// Brave Search fallback for providers without native search
// ============================================================
async function braveSearch(query, count = 5) {
  if (!process.env.BRAVE_API_KEY) return [];
  try {
    const r = await fetch(
      `https://api.search.brave.com/res/v1/news/search?q=${encodeURIComponent(query)}&count=${count}&freshness=pd`,
      { headers: { "X-Subscription-Token": process.env.BRAVE_API_KEY, Accept: "application/json" } }
    );
    if (!r.ok) return [];
    const data = await r.json();
    return (data.results || []).map((x) => ({
      source: x.meta_url?.hostname || "web",
      title: x.title,
      link: x.url,
      pub: x.age,
      summary: (x.description || "").slice(0, 600),
    }));
  } catch {
    return [];
  }
}

// ============================================================
// Provider-specific call
// ============================================================
async function callAnthropic({ systemPrompt, userContent, doWebSearch }) {
  // Hard 2-min per-call timeout. SDK default is ~10min, which combined with
  // enrich.mjs's retry-twice loop would eat the full 20-min workflow budget
  // before the Groq fallback ever gets a turn.
  const client = new Anthropic({ apiKey: API_KEY, timeout: 180_000, maxRetries: 0 });
  const params = {
    model: MODEL,
    // Cap output so generation completes in <30s. Past runs hit
    // "Premature close" at 45-75s — the underlying TCP connection
    // from the GitHub Actions runner to api.anthropic.com gets
    // dropped somewhere in the path on long responses. Forcing
    // Haiku to stop early sidesteps the issue: ~6K output tokens
    // generate in ~15-20s, comfortably under the failure window.
    // recoverTruncatedCards in generateCards() salvages every
    // complete card object if Haiku trails off mid-array.
    max_tokens: 6000,
    system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: userContent }],
  };
  if (doWebSearch && PROVIDERS.anthropic.webSearch) {
    params.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }];
  }
  // Stream the response. Non-streaming POST holds the connection idle
  // while Haiku generates; Anthropic's gateway drops it after ~60s with
  // "Premature close" once the response budget is large. Streaming sends
  // SSE keep-alive events, so the same long generation completes cleanly.
  const stream = client.messages.stream(params);
  const resp = await stream.finalMessage();
  const text = (resp.content || [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
  return { text, usage: resp.usage };
}

async function callOpenAICompatible({ systemPrompt, userContent, doWebSearch }) {
  const cfg = PROVIDERS[PROVIDER];
  // 5-minute hard timeout — Gemini 2.5-flash thinking mode can hang for 14+ minutes
  const client = new OpenAI({ apiKey: API_KEY, baseURL: cfg.baseURL, timeout: 300_000, maxRetries: 0 });

  let webContext = "";
  if (doWebSearch && !cfg.webSearch) {
    const results = await braveSearch("BFSI banking insurance AI regulation deployment funding past 24 hours");
    if (results.length > 0) {
      webContext = `\n\nADDITIONAL WEB SEARCH RESULTS (Brave, last 24h):\n${JSON.stringify(results, null, 2)}`;
    }
  }

  const resp = await client.chat.completions.create({
    model: MODEL,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent + webContext },
    ],
    response_format: { type: "json_object" },
    // 32k is plenty for 30-40 cards × ~400 tokens. Cuts tail latency vs 64k.
    max_tokens: 32768,
  });
  const text = resp.choices?.[0]?.message?.content || "";
  return { text, usage: resp.usage };
}

// ============================================================
// Truncation recovery — extract every complete {...} object
// from the "cards" array even when the JSON is cut off mid-string
// ============================================================
function recoverTruncatedCards(text) {
  const cards = [];
  const m = text.match(/"cards"\s*:\s*\[/);
  if (!m) return cards;

  let i = m.index + m[0].length;
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i])) i++;
    if (text[i] !== "{") break;

    let depth = 0, inStr = false, esc = false, start = i;
    for (; i < text.length; i++) {
      const c = text[i];
      if (esc) { esc = false; continue; }
      if (c === "\\" && inStr) { esc = true; continue; }
      if (c === '"') { inStr = !inStr; continue; }
      if (inStr) continue;
      if (c === "{") depth++;
      else if (c === "}") {
        depth--;
        if (depth === 0) { i++; break; }
      }
    }
    if (depth === 0) {
      try { cards.push(JSON.parse(text.slice(start, i))); } catch { /* skip malformed */ }
    } else {
      break; // incomplete — stop here
    }
  }
  return cards;
}

// ============================================================
// Public API
// ============================================================
export async function generateCards({ systemPrompt, items, doWebSearch = false }) {
  const userContent = `Raw items (newest first):\n\n${JSON.stringify(items, null, 2)}\n\nReturn a JSON object with key "cards" containing the array.`;

  let result;
  if (PROVIDER === "anthropic") {
    result = await callAnthropic({ systemPrompt, userContent, doWebSearch });
  } else {
    result = await callOpenAICompatible({ systemPrompt, userContent, doWebSearch });
  }

  const cleaned = result.text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (e) {
    // Gemini (and others) sometimes truncate mid-string when near the token limit.
    // Walk through character-by-character and salvage every complete card object.
    const recovered = recoverTruncatedCards(cleaned);
    if (recovered.length) {
      console.warn(`[${PROVIDER}] JSON truncated — recovered ${recovered.length} complete cards from partial output`);
      parsed = { cards: recovered };
    } else {
      console.error(`[${PROVIDER}] Parse failed, no recovery possible. Raw:`, cleaned.slice(0, 400));
      throw new Error(`LLM returned invalid JSON: ${e.message}`);
    }
  }

  const cards = Array.isArray(parsed) ? parsed : parsed.cards || [];
  logCost(result.usage);
  return cards;
}

// ============================================================
// Groq fallback — direct, decoupled from PROVIDER env var.
// Triggered by enrich.mjs after the primary provider exhausts
// its retries. Uses GROQ_API_KEY (separate from LLM_API_KEY) so
// users can swap LLM providers without losing the fallback.
// ============================================================
export async function generateCardsViaGroq({ systemPrompt, items, apiKey }) {
  if (!apiKey) throw new Error("GROQ_API_KEY missing — Groq fallback unavailable");
  const cfg = PROVIDERS.groq;
  // Ignore a GROQ_MODEL secret that still names a retired model.
  const RETIRED_GROQ_MODELS = new Set(["llama-3.3-70b-versatile"]);
  const requested = process.env.GROQ_MODEL;
  const model = requested && !RETIRED_GROQ_MODELS.has(requested) ? requested : cfg.defaultModel;
  if (requested && requested !== model) {
    console.warn(`[groq-fallback] GROQ_MODEL "${requested}" is retired; using ${model}. Update the repo secret.`);
  }
  const client = new OpenAI({ apiKey, baseURL: cfg.baseURL, timeout: 240_000, maxRetries: 0 });

  const userContent = `Raw items (newest first):\n\n${JSON.stringify(items, null, 2)}\n\nReturn a JSON object with key "cards" containing the array.`;

  const resp = await client.chat.completions.create({
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userContent },
    ],
    response_format: { type: "json_object" },
    // gpt-oss is a reasoning model: reasoning tokens count toward
    // max_tokens and the 8K TPM free-tier ceiling, so keep effort low.
    // enrich.mjs sends at most 10 items to stay under that ceiling.
    max_tokens: 2500,
    ...(model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}),
  });
  const text = resp.choices?.[0]?.message?.content || "";

  const cleaned = text
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();

  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (e) {
    const recovered = recoverTruncatedCards(cleaned);
    if (recovered.length) {
      console.warn(`[groq-fallback] JSON truncated — recovered ${recovered.length} cards`);
      parsed = { cards: recovered };
    } else {
      throw new Error(`Groq fallback returned invalid JSON: ${e.message}`);
    }
  }

  const cards = Array.isArray(parsed) ? parsed : parsed.cards || [];
  console.log(`[groq-fallback] ${model} returned ${cards.length} cards`);
  return cards;
}

function logCost(usage) {
  if (!usage) return;
  const cfg = PROVIDERS[PROVIDER];
  const inTok = usage.input_tokens || usage.prompt_tokens || 0;
  const outTok = usage.output_tokens || usage.completion_tokens || 0;
  const cacheRead = usage.cache_read_input_tokens || 0;
  const cacheWrite = usage.cache_creation_input_tokens || 0;

  const cost =
    ((inTok - cacheRead) * cfg.rates.in +
      cacheWrite * cfg.rates.in * 1.25 +
      cacheRead * cfg.rates.in * 0.1 +
      outTok * cfg.rates.out) /
    1_000_000;

  // Prominent banner so cost shows up loud in Actions logs.
  // Cron is twice-daily, so monthly ≈ per-call × 60.
  const monthlyEst = (cost * 60).toFixed(2);
  console.log(`💰 [${cfg.label}] ${inTok} in (${cacheRead} cached) + ${outTok} out → $${cost.toFixed(4)} this call · ~$${monthlyEst}/mo at 2 runs/day`);
}

// Errors that should never trigger a retry — the second attempt will fail
// the same way and just double the billable cost / latency.
// 401/403: auth (bad/expired/revoked key). 400: malformed request.
// 402: payment required. 404: model not found / wrong endpoint.
// 429 IS retriable (rate limit) — caller's retry loop handles backoff.
export function isNonRetriableError(err) {
  const status = err?.status || err?.response?.status;
  if (!status) return false;
  return status === 400 || status === 401 || status === 402 || status === 403 || status === 404;
}
