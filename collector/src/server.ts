import type { HealthPayload, TrmnlPayload } from "./contract";

export interface ServerOptions {
  port: number;
  hostname?: string;
  buildPayload: () => TrmnlPayload;
  getHealth: () => HealthPayload;
}

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
} as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: JSON_HEADERS,
  });
}

export function createServer(opts: ServerOptions) {
  return Bun.serve({
    port: opts.port,
    hostname: opts.hostname,
    fetch(req) {
      const url = new URL(req.url);

      if (req.method === "GET" && url.pathname === "/api/trmnl") {
        try {
          return jsonResponse(opts.buildPayload(), 200);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return jsonResponse({ error: message }, 500);
        }
      }

      if (req.method === "GET" && url.pathname === "/health") {
        try {
          const health = opts.getHealth();
          return jsonResponse(health, health.ok ? 200 : 503);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return jsonResponse(
            { ok: false, last_ok_ts: null, error: message },
            503,
          );
        }
      }

      return jsonResponse({ error: "Not found" }, 404);
    },
  });
}
