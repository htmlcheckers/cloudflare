import { serveChatBot } from './chat/handler.js';

export default {
    async fetch(request, env) {
        const { pathname } = new URL(request.url);

        if (pathname === '/chat' || pathname === '/chat/') {
            return serveChatBot(request, env);
        }

        return env.ASSETS.fetch(request);
    }
};
