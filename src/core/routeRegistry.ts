import type http from 'node:http';
import type { HttpRouteMatch, RouteRegistry } from './contracts';
import type { PluginId } from '../shared/plugin';

export interface RegisteredRoute {
  pluginId: PluginId;
  handler: HttpRouteMatch;
}

/**
 * Extension of the frozen `RouteRegistry` contract that lets the local gateway
 * (receiver) enumerate plugin routes. A handler returns `true` once it has
 * fully handled the request (including writing the response).
 */
export interface EnumerableRouteRegistry extends RouteRegistry {
  list(): RegisteredRoute[];
  match(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean>;
  clear(): void;
}

export class PluginRouteRegistry implements EnumerableRouteRegistry {
  private routes: RegisteredRoute[] = [];

  constructor(private readonly log?: (type: string, data?: object) => void) {}

  registerRoute(pluginId: PluginId, handler: HttpRouteMatch): void {
    this.routes.push({ pluginId, handler });
    try {
      this.log?.('route-registered', { pluginId });
    } catch {
      // ignore
    }
  }

  list(): RegisteredRoute[] {
    return [...this.routes];
  }

  clear(): void {
    this.routes = [];
  }

  async match(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
    for (const route of [...this.routes]) {
      let handled = false;
      try {
        handled = await route.handler(req, res, url);
      } catch (error) {
        try {
          this.log?.('route-handler-error', {
            pluginId: route.pluginId,
            path: url.pathname,
            message: error instanceof Error ? error.message : String(error)
          });
        } catch {
          // ignore
        }
        if (!res.headersSent) {
          const text = JSON.stringify({ ok: false, error: 'plugin route failed' });
          res.writeHead(500, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(text)
          });
          res.end(text);
        } else if (!res.writableEnded) {
          res.end();
        }
        return true;
      }
      if (handled) {
        if (!res.writableEnded) res.end();
        return true;
      }
    }
    return false;
  }
}
