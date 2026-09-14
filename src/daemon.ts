/**
 * pl-mcp daemon — long-running Streamable HTTP server.
 *
 * All MCP clients (Claude Code, Claude Desktop, etc.) connect to this one
 * instance, so they share a single Chromium and a single auth state. The
 * daemon is meant to be managed by launchd (see examples/install-daemon.sh)
 * but works fine when run manually too.
 *
 * Stateless Streamable HTTP per the MCP spec: each request gets a fresh
 * McpServer + transport pair. PL-specific state (browser context, snapshot
 * dir, lock) lives as module-level singletons that all requests share.
 */

import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { RequestHandler } from "express";
import { createServer } from "./server.js";
import { statusReport } from "./browser.js";
import { apiKeyExists } from "./config.js";
import { createOAuth } from "./oauth.mjs";

// 127.0.0.1 when running directly on a host; 0.0.0.0 inside a container,
// where the network namespace is the isolation boundary.
const HOST = process.env.PROJECTIONLAB_HOST || "127.0.0.1";
const DEFAULT_PORT = 7301;

// Session-durability instrumentation: log signedIn/pluginApiReady on an
// interval so the daemon's stderr becomes a record of how often the Firebase
// session actually drops. That number decides whether remote re-auth is ever
// worth building. 0 disables. Note the first tick lazy-launches Chromium —
// deliberate, since a continuously-running context is what we're measuring.
const STATUS_INTERVAL_MS = process.env.PROJECTIONLAB_STATUS_INTERVAL_MS
  ? parseInt(process.env.PROJECTIONLAB_STATUS_INTERVAL_MS, 10)
  : 30 * 60_000;

function startStatusTicker(): void {
  if (!Number.isFinite(STATUS_INTERVAL_MS) || STATUS_INTERVAL_MS <= 0) return;
  const tick = async () => {
    try {
      const s = await statusReport();
      process.stderr.write(
        `pl-mcp status ${new Date().toISOString()} signedIn=${s.signedIn} pluginApiReady=${s.pluginApiReady}${s.error ? ` error=${JSON.stringify(s.error)}` : ""}\n`,
      );
    } catch (e: any) {
      process.stderr.write(
        `pl-mcp status ${new Date().toISOString()} probe-failed: ${String(e?.message ?? e)}\n`,
      );
    }
  };
  const interval = setInterval(tick, STATUS_INTERVAL_MS);
  interval.unref();
  void tick();
}

export function runDaemon(port?: number): void {
  const resolvedPort =
    port ?? (process.env.PROJECTIONLAB_PORT ? parseInt(process.env.PROJECTIONLAB_PORT, 10) : DEFAULT_PORT);

  if (!Number.isFinite(resolvedPort) || resolvedPort <= 0 || resolvedPort > 65535) {
    throw new Error(`Invalid port: ${resolvedPort}`);
  }

  const app = createMcpExpressApp({ host: HOST });

  // OAuth 2.1 (claude.ai connectors can only speak OAuth). In-process, not a
  // sidecar: the vendored authorization server mounts straight onto this
  // Express app. Enabled only when both env vars are set, so local loopback
  // deployments (and stdio mode, which never runs the daemon) keep working
  // without secrets — but never expose an unauthenticated daemon beyond
  // loopback.
  const baseUrl = process.env.BASE_URL;
  const authToken = process.env.MCP_AUTH_TOKEN;
  let requireAuth: RequestHandler = (_req, _res, next) => next();
  if (baseUrl && authToken) {
    const oauth = createOAuth({
      baseUrl,
      authPassword: authToken,
      serviceName: "projectionlab-mcp",
    });
    app.use(oauth.router);
    requireAuth = oauth.requireAuth;
    process.stderr.write(`pl-mcp daemon: OAuth enabled, issuer ${baseUrl}\n`);
  } else {
    process.stderr.write(
      "pl-mcp daemon: OAuth DISABLED (BASE_URL / MCP_AUTH_TOKEN unset) — /mcp is unauthenticated; keep it loopback-only.\n",
    );
  }

  app.post("/mcp", requireAuth, async (req, res) => {
    const server = createServer();
    try {
      // enableJsonResponse: plain JSON replies instead of SSE streams —
      // simpler through Caddy and Funnel, supported by every client.
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on("close", () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
    } catch (e: any) {
      process.stderr.write(`pl-mcp daemon: error handling request: ${String(e?.message ?? e)}\n`);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  // Container healthcheck. Deliberately cheap: reports process liveness and
  // key presence only, never launches Chromium and never waits on the page
  // queue (a long pl_create_scenario must not fail the healthcheck).
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true, apiKeyPresent: apiKeyExists(), uptimeSeconds: Math.round(process.uptime()) });
  });

  // Stateless mode: server-initiated streaming (GET) and session deletion (DELETE) aren't applicable.
  const methodNotAllowed = (_req: any, res: any) =>
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed (stateless transport)." },
      id: null,
    });
  app.get("/mcp", requireAuth, methodNotAllowed);
  app.delete("/mcp", requireAuth, methodNotAllowed);

  app.listen(resolvedPort, HOST, () => {
    process.stderr.write(`pl-mcp daemon listening on http://${HOST}:${resolvedPort}/mcp\n`);
    startStatusTicker();
  });
}
