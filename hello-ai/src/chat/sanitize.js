const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const LONE_HIGH_SURROGATE_AT_END = /[\uD800-\uDBFF]$/;
const ROLES = new Set(['user', 'assistant']);

export const LIMITS = Object.freeze({
    messageChars: 600,        // per message (matches the client store)
    chatMessages: 12,         // hot window actually sent to the model
    chatTotalChars: 6000,
    summaryMessages: 30,      // messages accepted for one summarisation run
    summaryTotalChars: 8000,
    summaryChars: 1500        // matches the client's maxSummaryChars
});

/** Trim, drop control characters, hard-cap the length. Non-strings become ''. */
export function clampText(value, max) {
    if (typeof value !== 'string') return '';
    return value
        .replace(CONTROL_CHARS, '')
        .trim()
        .slice(0, max)
        .replace(LONE_HIGH_SURROGATE_AT_END, '');
}

const totalChars = (messages) => messages.reduce((sum, m) => sum + m.content.length, 0);

/**
 * Returns a clean array of { role, content } (never a string), so the model gets
 * real chat roles and user text can't forge "Assistant:" turns.
 *  - invalid roles / empty or non-string content are dropped
 *  - consecutive same-role messages are merged (some APIs reject repeated roles)
 *  - oldest messages are dropped when the total is too long
 *  - the list never starts with an assistant message
 *  - with endWithUser, trailing assistant messages are dropped
 */
export function sanitizeMessages(input, options = {}) {
    const {
        limit = LIMITS.chatMessages,
        maxChars = LIMITS.messageChars,
        maxTotalChars = LIMITS.chatTotalChars,
        endWithUser = false
    } = options;
    if (!Array.isArray(input)) return [];

    const out = [];
    for (const m of input.slice(-limit)) {
        if (!m || !ROLES.has(m.role)) continue;
        const content = clampText(m.content, maxChars);
        if (!content) continue;
        const last = out[out.length - 1];
        if (last && last.role === m.role) last.content += ' ' + content;
        else out.push({ role: m.role, content });
    }

    while (out.length > 1 && totalChars(out) > maxTotalChars) out.shift();
    if (out.length === 1 && out[0].content.length > maxTotalChars) {
        out[0].content = clampText(out[0].content, maxTotalChars);
    }
    while (out.length && out[0].role !== 'user') out.shift();
    if (endWithUser) while (out.length && out[out.length - 1].role !== 'user') out.pop();
    return out;
}

/**
 * The conversation summary comes from the client, so it is untrusted data.
 * Strip angle brackets so it can't close the <memoire> delimiter used in the prompt.
 */
export function sanitizeSummary(value, max = LIMITS.summaryChars) {
    if (typeof value !== 'string') return '';
    return clampText(value.replace(/[<>]/g, ' ').replace(/\s+/g, ' '), max);
}

function stripFormatting(text) {
    return String(text ?? '')
        .replace(/[*_#`>]/g, '')
        .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
        .replace(CONTROL_CHARS, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function cutAtSentence(text, max) {
    if (text.length <= max) return text;
    const cut = text.slice(0, max);
    const end = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('!'), cut.lastIndexOf('?'));
    return end > max * 0.3 ? cut.slice(0, end + 1) : cut.replace(LONE_HIGH_SURROGATE_AT_END, '');
}

export function cleanReply(text) {
    const t = stripFormatting(text).replace(/^(?:assistant|utilisateur|user)\s*:\s*/i, '');
    return cutAtSentence(t, 400);
}

export function cleanHistoric(text) {
    return cutAtSentence(stripFormatting(text), LIMITS.summaryChars);
}

// Replies that echo the prompt or its delimiters are discarded (the client then
// falls back to its built-in replies).
const LEAK = /(?:^|\s)(?:rules|context)\s*:\s*(?:[-•]|\w+ are\b)|(?:^|\s)(?:r[èe]gles|contexte)\s*:\s*(?:[-•]|\w+ (?:sont|êtes)\b)|<\/?memoire>|system prompt|instructions? syst[èe]me/i;

export function isUnsafeReply(text) {
    return LEAK.test(String(text ?? ''));
}
