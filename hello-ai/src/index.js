import { serveChatBot } from './chat/handler.js';
import { handleOnline, Bootstrap } from './online.js';

export { Bootstrap };

export default {
    async fetch(request, env) {
        const { pathname } = new URL(request.url);

        if (pathname.startsWith('/api/')) {
            return handleOnline(request, env);
        }

        if (pathname === '/chat' || pathname === '/chat/') {
            return serveChatBot(request, env);
        }

        return env.ASSETS.fetch(request);
    }
};
