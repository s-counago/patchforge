import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import worker, { type CloudflareEnv, type D1DatabaseLike, type D1PreparedStatement } from "../../src/cloudflare/worker.ts";

/** D1 on top of an in-memory SQLite database, so the real SQL runs in tests. */
export function memoryD1(): D1DatabaseLike & { raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  const statement = (sql: string, values: SQLInputValue[] = []): D1PreparedStatement & { runNow(): void } => ({
    runNow: () => void raw.prepare(sql).run(...values),
    bind: (...next) => statement(sql, next as SQLInputValue[]),
    run: async () => raw.prepare(sql).run(...values),
    all: async <T>() => ({ results: raw.prepare(sql).all(...values) as T[] }),
    first: async <T>() => (raw.prepare(sql).get(...values) as T | undefined) ?? null,
  });
  return {
    raw,
    prepare: (sql) => statement(sql),
    batch: async (statements) => {
      // All or nothing, like D1
      raw.exec("BEGIN");
      try {
        for (const s of statements) (s as D1PreparedStatement & { runNow(): void }).runNow();
        raw.exec("COMMIT");
      } catch (err) {
        raw.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
};

export const webAssets = {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    const file = path.join(process.cwd(), "web", pathname === "/" ? "index.html" : pathname);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return new Response("Not found", { status: 404 });
    return new Response(new Uint8Array(fs.readFileSync(file)), {
      headers: { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream" },
    });
  },
};

/** Runs the real Worker behind a local HTTP server. */
export async function serveWorker(env: CloudflareEnv, port = 0): Promise<{ url: string; server: http.Server }> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const response = await worker.fetch(
      new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      }),
      { ASSETS: webAssets, ...env },
    );
    res.writeHead(response.status, { ...Object.fromEntries(response.headers), "set-cookie": response.headers.getSetCookie() });
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}
