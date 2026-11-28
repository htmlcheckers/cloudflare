# Worker changes

Drop-in replacements for `src/index.js`, `src/chat/{handler,prompt,sanitize}.js`, `tests/worker.test.js`, plus a new `src/chat/safety.js`.
The client needs no changes (same request/response shapes, `reply` / `historic`).

## What changed

| Review item | Fix |
|---|---|
| 1.1 flat history string | `sanitizeMessages` returns a `{role, content}[]`; the model gets `system` + real alternating turns. Forged `Assistant:` text stays inside a user turn. |
| 1.2 debug GET | Removed. Non-POST → `405` with `Allow`. |
| 1.3 abuse / cost | 32 KB streamed body cap (413); `historic` now capped at 30 messages / 8000 chars (the old `2500` was a message count); summary capped at 1500 chars; `max_tokens` + `temperature` set; `AI.run` timeout (`AI_TIMEOUT_MS`, default 12 s → 504); `RATE_LIMITER` binding supported, local limiter prunes instead of clearing and now sends `Retry-After`. |
| origin | `ALLOWED_ORIGINS` unset now means **same-origin only** (was: allow everyone). `*` still allows all (dev). |
| 1.3b | Non-object JSON bodies → 400 (no 500); exact `/chat` route; output that echoes the prompt is dropped (client falls back); `Cache-Control: no-store`. |
| 1.4 prompt | UI language (`context.language`) now sets the default reply language; garbled `tu`/language lines rewritten; helplines are country-neutral (112/911/3114/988/findahelpline.com); the board-summary rule no longer contradicts itself; summary lives in a delimited `<memoire>` block, stripped of `<>` and capped. |
| 2.1 (server part) | `safety.js`: keyword backstop for en/fr/es/de/it/fi on the last user message; bypasses the LLM and returns `{reply, safety: true}`. Replies are ≤ 400 chars (the client truncates there). |
| 1.5 tests | 19 tests: CORS, 405, 400/413, roles, summary injection, `historic`, crisis, leak filter, 502/504, both rate limiters, same-origin, sanitizers, prompt. |

## Decisions you should confirm

1. **`tu` vs `vous`.** The original line `Ne tutoie la personne` was ambiguous. I chose `tu` to match the scripted French packs. To switch, edit `FRENCH_ADDRESS_RULE` in `prompt.js` **and** the packs.
2. **Same-origin default.** If your front end is served from a different origin than the Worker, set `ALLOWED_ORIGINS`.
3. **Non-en/fr crisis wording** (es/de/it/fi) is mine and should be reviewed by native speakers. The detector is a keyword net, not a classifier.
4. **Removed `historicRecent`**: the current client never sends it.

## Deployment steps (outside the code)

Add a real rate limiter (Cloudflare Rate Limiting binding), e.g. in `wrangler.toml`:

```toml
[[ratelimits]]
name = "RATE_LIMITER"
namespace_id = "1001"
simple = { limit = 20, period = 60 }
```

(Check the current Cloudflare docs for the exact syntax of your wrangler version. Without the binding the per-isolate fallback is used.)

Production vars: `ALLOWED_ORIGINS` (exact list, or leave unset for same-origin) and optionally `AI_TIMEOUT_MS`.

## Not done (needs product or infra decisions)

- Turnstile or a signed token (the `Origin` header is not authentication).
- A moderation/classifier pass (e.g. Llama Guard) on inputs and outputs.
- A larger model than the 8B one for this audience.
- AI Gateway for budgets and logging.
