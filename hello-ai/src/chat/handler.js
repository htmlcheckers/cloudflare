import { LLM_MODEL, buildSystem, buildSummaryMessages } from './prompt.js';
import {
    LIMITS, cleanHistoric, cleanReply, isUnsafeReply, sanitizeMessages, sanitizeSummary
} from './sanitize.js';
import { crisisReply, detectCrisis } from './safety.js';
import { readToken } from '../session-auth.js';
import { limited } from '../rate-limit.js';

const MAX_BODY_BYTES = 32 * 1024;
const DEFAULT_AI_TIMEOUT_MS = 8_000;   // override with env.AI_TIMEOUT_MS
const CHAT_MAX_TOKENS = 160;      // ~40 words, with headroom
const SUMMARY_MAX_TOKENS = 700;   // ~1500 characters

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * ALLOWED_ORIGINS:
 *   "*"            any origin (development only)
 *   "a.com, b.com" exact list
 *   unset / empty  same-origin only (the Worker serves the app and /chat together)
 */
function resolveOrigin(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (allowed.includes('*')) return { ok: true, header: '*' };
    if (allowed.length === 0) {
        const ok = origin !== '' && origin === new URL(request.url).origin;
        return { ok, header: ok ? origin : null };
    }
    const ok = allowed.includes(origin);
    return { ok, header: ok ? origin : allowed[0] };
}

/** Reads at most maxBytes; returns null when the body is larger. */
async function readBodyText(request, maxBytes) {
    const declared = Number(request.headers.get('Content-Length'));
    if (Number.isFinite(declared) && declared > maxBytes) return null;
    if (!request.body) return '';
    const reader = request.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
            await reader.cancel().catch(() => {});
            return null;
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
}

function runAi(env, input, timeoutMs) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { timeout: true })), timeoutMs);
    });
    const call = Promise.resolve().then(() => env.AI.run(LLM_MODEL, input));
    return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
}

export async function serveChatBot(request, env) {
    const origin = resolveOrigin(request, env);
    const cors = {
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Max-Age': '600',
        'Vary': 'Origin'
    };
    if (origin.header) cors['Access-Control-Allow-Origin'] = origin.header;
    const respond = (obj, status = 200, extra = {}) => new Response(JSON.stringify(obj), {
        status,
        headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra }
    });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (!origin.ok) return respond({ error: 'origin' }, 403);
    if (request.method !== 'POST') return respond({ error: 'method' }, 405, { Allow: 'POST, OPTIONS' });

    let session = null;
    if (!env.SESSION_SECRET) {
        if (env.ALLOW_ANON_CHAT !== 'true') return respond({ error: 'unavailable' }, 503);
        if (await limited(request, env, 'chat', 20, Date.now())) {
            return respond({ error: 'slow-down' }, 429);
        }
    } else {
        session = await readToken(env, request, Date.now());
        if (!session) return respond({ error: 'unauthorized' }, 401);
        if (await limited(request, env, 'chat', 60, Date.now(), session.id)) {
            return respond({ error: 'slow-down' }, 429);
        }
    }

    const raw = await readBodyText(request, MAX_BODY_BYTES);
    if (raw === null) return respond({ error: 'too large' }, 413);
    let body;
    try { body = JSON.parse(raw); } catch { return respond({ error: 'bad json' }, 400); }
    if (!isPlainObject(body)) return respond({ error: 'bad body' }, 400);

    const context = isPlainObject(body.context) ? body.context : {};
    const timeoutMs = Number(env.AI_TIMEOUT_MS) > 0 ? Number(env.AI_TIMEOUT_MS) : DEFAULT_AI_TIMEOUT_MS;
    const upstreamError = (error) => {
        console.log('AI call failed:', error && error.message);
        return error && error.timeout ? respond({ error: 'timeout' }, 504) : respond({ error: 'upstream' }, 502);
    };

    if (body.action === 'historic') {
        const messages = sanitizeMessages(body.messages, {
            limit: LIMITS.summaryMessages,
            maxTotalChars: LIMITS.summaryTotalChars
        });
        if (messages.length === 0) return respond({ error: 'no messages' }, 400);
        const previousSummary = sanitizeSummary(
            body.previousSummary ?? context.historicSummary ?? context.historic
        );
        let result;
        try {
            result = await runAi(env, {
                messages: buildSummaryMessages({ previousSummary, messages }),
                max_tokens: SUMMARY_MAX_TOKENS,
                temperature: 0.2
            }, timeoutMs);
        } catch (error) {
            return upstreamError(error);
        }
        return respond({ historic: cleanHistoric(result && result.response) });
    }

    const messages = sanitizeMessages(body.messages, { endWithUser: true });
    if (messages.length === 0) return respond({ error: 'no message' }, 400);

    // Defense in depth: never leave a (possible) crisis message to the model alone.
    const crisisLanguage = detectCrisis(messages[messages.length - 1].content, context.language);
    if (crisisLanguage) return respond({ reply: crisisReply(crisisLanguage), safety: true });

    let result;
    try {
        result = await runAi(env, {
            messages: [{ role: 'system', content: buildSystem(context) }, ...messages],
            max_tokens: CHAT_MAX_TOKENS,
            temperature: 0.7
        }, timeoutMs);
    } catch (error) {
        return upstreamError(error);
    }
    const reply = cleanReply(result && result.response);
    return respond({ reply: isUnsafeReply(reply) ? '' : reply });
}
