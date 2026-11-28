/**
 * Server-side crisis backstop. The client already detects en/fr locally; this
 * covers other languages and any client that skipped its own check. It is a
 * keyword net, NOT a classifier: a miss still reaches the LLM (whose prompt
 * carries the safety rule), a false positive just gets a gentle supportive reply.
 *
 * Replies must stay <= 400 characters: the client truncates LLM replies there.
 * Review the non-English wording with native speakers before shipping.
 */

const normalize = (text) =>
    String(text ?? '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/['’`]/g, ' ')
        .replace(/\s+/g, ' ');

const PATTERNS = {
    en: [/\bsuicid/, /kill myself/, /end my life/, /want to die/, /wanna die/, /end it all/,
        /(?:hurt|harm) myself/, /(?:don t|do not) want to live/, /no reason to live/, /better off dead/],
    fr: [/\bsuicid/, /me tuer/, /envie de mourir/, /veux mourir/, /veux plus vivre/,
        /(?:plus|pas) envie de vivre/, /mettre fin a mes jours/, /en finir avec la vie/,
        /envie d en finir/, /me faire du mal/],
    es: [/\bsuicid/, /quiero morir/, /matarme/, /acabar con mi vida/, /quitarme la vida/,
        /no quiero vivir/, /hacerme dano/],
    de: [/selbstmord/, /suizid/, /will sterben/, /mich umbringen/, /nicht mehr leben/, /mir etwas antun/],
    it: [/\bsuicid/, /voglio morire/, /uccidermi/, /togliermi la vita/, /non voglio piu vivere/, /farmi del male/],
    fi: [/itsemurh/, /haluan kuolla/, /tappaa itseni/, /en halua elaa/, /en jaksa elaa/, /satuttaa itseani/]
};

const REPLIES = {
    en: "What you're telling me matters. I'm only a program, so I can't help like a real person can. If you might hurt yourself, please call your local emergency number now (112 in Europe, 911 in the US) or a crisis line (988 in the US, Samaritans 116 123 in the UK and Ireland). If you can, tell someone close to you how you feel, right now.",
    fr: "Ce que tu me dis est important. Je ne suis qu'un programme : je ne peux pas t'aider comme une vraie personne. Si tu penses à te faire du mal, appelle le 3114 (France, gratuit, 24h/24) ou, en danger immédiat, le 15 ou le 112. Hors de France : findahelpline.com. Et si tu peux, dis à un proche comment tu te sens, dès maintenant.",
    es: "Lo que me cuentas es importante. Solo soy un programa y no puedo ayudarte como una persona. Si piensas en hacerte daño, llama ya al número de emergencias de tu país (112 en Europa) o a una línea de ayuda (findahelpline.com). Si puedes, cuéntale a alguien cercano cómo te sientes, ahora mismo.",
    de: "Was du mir sagst, ist wichtig. Ich bin nur ein Programm und kann nicht helfen wie ein Mensch. Wenn du daran denkst, dir etwas anzutun, ruf jetzt den Notruf deines Landes an (112 in Europa) oder eine Krisenhotline (findahelpline.com). Sag bitte auch jemandem aus deinem Umfeld sofort, wie es dir geht.",
    it: "Quello che mi dici è importante. Sono solo un programma e non posso aiutarti come una persona. Se pensi di farti del male, chiama subito il numero di emergenza del tuo paese (112 in Europa) o una linea di ascolto (findahelpline.com). Se puoi, racconta a qualcuno di vicino come ti senti, adesso.",
    fi: "Se, mitä kerrot, on tärkeää. Olen vain ohjelma, enkä voi auttaa kuten ihminen. Jos ajattelet vahingoittavasi itseäsi, soita heti hätänumeroon 112 tai kriisipuhelimeen (findahelpline.com). Kerro myös jollekulle läheiselle heti, miltä sinusta tuntuu."
};

export const CRISIS_LANGUAGES = Object.keys(REPLIES);

/**
 * @param {string} text  last user message
 * @param {string} [hint] UI language; tried first so ambiguous stems ("suicid")
 *                        get a reply in the right language
 * @returns {string|null} language code of the matching pattern set, or null
 */
export function detectCrisis(text, hint) {
    const clean = normalize(text);
    if (!clean) return null;
    const order = CRISIS_LANGUAGES.includes(hint)
        ? [hint, ...CRISIS_LANGUAGES.filter((l) => l !== hint)]
        : CRISIS_LANGUAGES;
    return order.find((lang) => PATTERNS[lang].some((re) => re.test(clean))) || null;
}

export function crisisReply(lang) {
    return REPLIES[lang] || REPLIES.en;
}
