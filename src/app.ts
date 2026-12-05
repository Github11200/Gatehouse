import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import { LIMITS } from "./config.js";
import type { Ctx } from "./context.js";
import { ApiError, errorBody } from "./errors.js";
import { registerRoutes } from "./routes/index.js";

export async function buildApp(ctx: Ctx, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    bodyLimit: LIMITS.jsonBodyMaxBytes,
    trustProxy: false,
    logger: opts.logger
      ? {
          redact: {
            paths: ["req.headers.authorization", "req.headers.cookie", "*.password", "*.card_number", "*.secret", "*.token"],
            censor: "[redacted]",
          },
        }
      : false,
  });

  // Empty JSON bodies (e.g. POST /publish with a JSON content type) parse as undefined.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = body as string;
    if (text.trim() === "") return done(null, undefined);
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new ApiError("validation_error", "Malformed JSON body"), undefined);
    }
  });

  await app.register(multipart, {
    limits: { fileSize: LIMITS.coverMaxBytes, files: 1, fields: 10, fieldSize: 1024, parts: 12 },
  });

  app.addHook("onSend", async (_req, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "no-store");
  });

  app.setErrorHandler((err: FastifyError | ApiError, req, reply) => {
    if (err instanceof ApiError) return reply.status(err.status).send(errorBody(err.code, err.message));
    const status = (err as FastifyError).statusCode ?? 500;
    if (status === 413 || (err as FastifyError).code === "FST_REQ_FILE_TOO_LARGE")
      return reply.status(413).send(errorBody("payload_too_large", "Request or upload too large"));
    if (status >= 400 && status < 500) return reply.status(400).send(errorBody("validation_error", "Invalid request"));
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send(errorBody("internal_error", "Internal server error"));
  });

  app.setNotFoundHandler((_req, reply) => reply.status(404).send(errorBody("not_found", "Route not found")));

  app.get("/api/health", async () => ({ status: "ok" }));
  await registerRoutes(app, ctx);
  return app;
}
