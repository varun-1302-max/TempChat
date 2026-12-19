import type { Plugin } from 'vite';
import { createTempChatCore } from './core.ts';

export function tempChatServerPlugin(): Plugin {
  return {
    name: 'tempchat-server-plugin',
    apply: 'serve',
    configureServer(server) {
      const core = createTempChatCore();

      server.middlewares.use(async (req, res, next) => {
        const handled = await core.handleApiRequest(req, res);
        if (!handled) next();
      });

      if (server.httpServer) {
        server.httpServer.on('upgrade', (req, socket, head) => {
          core.handleUpgrade(req, socket, head);
        });

        server.httpServer.on('close', () => {
          void core.close();
        });
      }
    },
  };
}
