import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import type { Writable } from "node:stream";
import { LIMITS } from "./config.js";
import type { Ctx } from "./context.js";
import { ApiError, errorBody } from "./errors.js";
import { MALFORMED_JSON } from "./validate.js";
import { registerRoutes } from "./routes/index.js";

export async function buildApp(ctx: Ctx, opts: { logger?: boolean; stream?: Writable } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    bodyLimit: LIMITS.jsonBodyMaxBytes,
    trustProxy: false,
    // Let route handlers apply auth/404 precedence; Node still bounds request headers.
    routerOptions: { maxParamLength: Number.MAX_SAFE_INTEGER },
    frameworkErrors: (_err, _req, reply) => {
      reply.raw.writeHead(400, {
        "Content-Type": "application/json; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Cross-Origin-Resource-Policy": "same-origin",
      }).end(JSON.stringify(errorBody("validation_error", "Invalid request")));
    },
    clientErrorHandler: (err, socket) => {
      const status = err.code === "HPE_HEADER_OVERFLOW" ? 431 : 400;
      const reason = status === 431 ? "Request Header Fields Too Large" : "Bad Request";
      const body = JSON.stringify(errorBody("validation_error", "Invalid request"));
      if (socket.writable) {
        socket.end(
          `HTTP/1.1 ${status} ${reason}\r\n` +
            "Connection: close\r\n" +
            "Content-Type: application/json; charset=utf-8\r\n" +
            "X-Content-Type-Options: nosniff\r\n" +
            "Cache-Control: no-store\r\n" +
            "Cross-Origin-Resource-Policy: same-origin\r\n" +
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
        );
      }
    },
    logger: opts.logger
      ? {
          stream: opts.stream,
          // The raw request URL and headers can contain secrets supplied by clients.
          serializers: { req: (req) => ({ method: req.method }) },
          redact: {
            paths: ["req.headers.authorization", "req.headers.cookie", "*.password", "*.card_number", "*.secret", "*.token"],
            censor: "[redacted]",
          },
        }
      : false,
  });

  // Empty JSON remains valid for body-less routes, but not for PATCH.
  // Defer malformed JSON to parse() so 401/404/403 checks still run first.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const text = body as string;
    if (text.trim() === "") return done(null, req.method === "PATCH" ? MALFORMED_JSON : undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      done(null, MALFORMED_JSON);
    }
  });

  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, _body, done) => done(null, MALFORMED_JSON));

  await app.register(multipart, {
    limits: { fileSize: LIMITS.coverMaxBytes, files: 1, fields: 10, fieldSize: 1024, parts: 12 },
  });

  app.addHook("onSend", async (req, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store");
    reply.header(
      "Cross-Origin-Resource-Policy",
      req.method === "GET" && req.routeOptions.url === "/api/events/:eventId/cover" ? "cross-origin" : "same-origin",
    );
  });

  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    if (err instanceof ApiError) return reply.status(err.status).send(errorBody(err.code, err.message));
    // Postgres rejects NUL bytes in text (22021). Such an ID can't exist (404); in a body it's bad input (400).
    if ((err as { code?: string }).code === "22021") {
      const params = Object.values((req.params ?? {}) as Record<string, string>);
      return params.some((v) => v.includes("\0"))
        ? reply.status(404).send(errorBody("not_found", "Resource not found"))
        : reply.status(400).send(errorBody("validation_error", "Invalid characters in input"));
    }
    const status = (err as FastifyError).statusCode ?? 500;
    if (status === 413 || (err as FastifyError).code === "FST_REQ_FILE_TOO_LARGE")
      return reply.status(413).send(errorBody("payload_too_large", "Request or upload too large"));
    if (status >= 400 && status < 500) return reply.status(400).send(errorBody("validation_error", "Invalid request"));
    // Route template, class and code only: messages can echo client-supplied values.
    req.log.error({ route: req.routeOptions.url, errName: (err as Error).name, errCode: (err as { code?: string }).code }, "unhandled error");
    return reply.status(500).send(errorBody("internal_error", "Internal server error"));
  });

  app.setNotFoundHandler((_req, reply) => reply.status(404).send(errorBody("not_found", "Route not found")));

  app.get("/api/health", async () => ({ status: "ok" }));
  await registerRoutes(app, ctx);
  return app;
}
