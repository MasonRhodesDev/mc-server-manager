import { Elysia, ValidationError } from "elysia";
import { cors } from "@elysiajs/cors";
import { swagger } from "@elysiajs/swagger";

import { authRoutes, DEV_LOGIN, devLoginRoutes, logSignInMethods } from "./api/auth.js";
import { serverRoutes } from "./api/servers.js";
import { backupCountRoutes, backupRoutes } from "./api/backups.js";
import { ftbRoutes } from "./api/ftb.js";
import { settingsRoutes } from "./api/settings.js";
import { taskSnapshotRoutes, taskStreamRoutes } from "./api/tasks.js";
import { logger } from "./lib/logger.js";
import { describeInvalidRequest } from "./lib/validation.js";

const PORT = Number(process.env.PORT ?? 3001);

const app = new Elysia()
  .use(cors({
    origin: process.env.FRONTEND_URL ?? "http://localhost:5173",
    credentials: true,
  }))
  .use(swagger({
    documentation: {
      info: { title: "MC Server Manager API", version: "1.0.0" },
    },
  }))

  .derive(() => ({ _reqStart: Date.now() }))

  .onAfterResponse(({ request, set, _reqStart }) => {
    const ms = Date.now() - _reqStart;
    const url = new URL(request.url);
    if (url.pathname.startsWith("/swagger")) return;
    logger.info("http", {
      method: request.method,
      path: url.pathname,
      status: set.status ?? 200,
      ms,
      ip: request.headers.get("x-forwarded-for")
        ?? request.headers.get("x-real-ip")
        ?? "local",
    });
  })

  .onError(({ request, error, set, _reqStart }) => {
    const ms = Date.now() - (_reqStart ?? 0);
    const url = new URL(request.url);
    const invalid = error instanceof ValidationError ? describeInvalidRequest(error) : null;
    logger.error("http_error", {
      method: request.method,
      path: url.pathname,
      status: set.status ?? 500,
      ms,
      error: invalid ?? (error instanceof Error ? error.message : String(error)),
    });
    if (invalid) return { error: invalid };
  })

  .get("/health", () => ({ status: "ok", ts: new Date().toISOString() }))

  .use(authRoutes)
  .use(DEV_LOGIN ? devLoginRoutes : new Elysia())
  .use(serverRoutes)
  .use(backupRoutes)
  .use(backupCountRoutes)
  .use(ftbRoutes)
  .use(settingsRoutes)
  .use(taskSnapshotRoutes)
  .use(taskStreamRoutes)

  .all("*", ({ set }) => {
    set.status = 404;
    return { error: "Not found" };
  })

  .listen(PORT);

logger.info("startup", {
  port: PORT,
  swagger: `http://localhost:${PORT}/swagger`,
  env: process.env.NODE_ENV ?? "development",
});

await logSignInMethods();
