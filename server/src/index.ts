import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cookieParser from "cookie-parser";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import { Server } from "socket.io";
import { deleteExpiredSessions, openDatabase, type DB } from "./db.ts";
import { createApi, type RealtimeHooks } from "./routes.ts";
import { attachRealtime } from "./realtime.ts";
import { configuredPublicOrigin, HttpError, requestOriginAllowed } from "./security.ts";

export type Started = {
  url: string;
  port: number;
  dataDir: string;
  db: DB;
  close: () => Promise<void>;
};

export async function start(options: { port?: number; host?: string; dataDir?: string; silent?: boolean } = {}): Promise<Started> {
  const dataDir = options.dataDir || process.env.DATA_DIR || path.join(process.cwd(), "data");
  const db = await openDatabase(path.join(dataDir, "chatnest.sqlite"));
  await deleteExpiredSessions(db, Date.now());

  const app = express();
  if (process.env.TRUST_PROXY === "1") app.set("trust proxy", 1);
  app.disable("x-powered-by");
  const production = process.env.NODE_ENV === "production";
  app.use(
    helmet({
      contentSecurityPolicy: production
        ? {
            directives: {
              defaultSrc: ["'self'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'"],
              imgSrc: ["'self'", "blob:", "data:"],
              mediaSrc: ["'self'", "blob:"],
              connectSrc: ["'self'", "ws:", "wss:", "stun:", "turn:", "stuns:", "turns:"],
              fontSrc: ["'self'", "data:"],
              objectSrc: ["'none'"],
              baseUri: ["'self'"],
              frameAncestors: ["'none'"],
              formAction: ["'self'"],
            },
          }
        : false,
      crossOriginEmbedderPolicy: false,
    }),
  );
  app.use((_req, res, next) => {
    res.setHeader("Permissions-Policy", "microphone=(self), camera=()");
    next();
  });
  app.use(express.json({ limit: "4mb" }));
  app.use(cookieParser());
  if (!production && process.env.NODE_ENV !== "test") {
    app.use((req, res, next) => {
      if (!req.path.startsWith("/api")) {
        next();
        return;
      }
      const startedAt = Date.now();
      res.on("finish", () => {
        console.log(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - startedAt}ms`);
      });
      next();
    });
  }

  const server = http.createServer(app);
  const io = new Server(server, {
    serveClient: false,
    maxHttpBufferSize: 5_000_000,
    allowRequest: (req, callback) => {
      callback(null, requestOriginAllowed(req.headers));
    },
    cors: {
      origin: (origin, callback) => {
        if (!origin) {
          callback(null, true);
          return;
        }
        const configured = configuredPublicOrigin();
        if (configured) {
          callback(null, origin === configured);
          return;
        }
        // Dev and a Host-preserving proxy are checked again on the handshake.
        callback(null, true);
      },
      credentials: true,
    },
  });
  const hooks: RealtimeHooks = attachRealtime(io, db);
  app.use("/api", createApi(db, hooks));

  app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message });
      return;
    }
    const typed = error as { type?: string };
    if (typed?.type === "entity.parse.failed") {
      res.status(400).json({ error: "Invalid JSON" });
      return;
    }
    if (typed?.type === "entity.too.large") {
      res.status(413).json({ error: "Upload is too large" });
      return;
    }
    console.error("request failed", error instanceof Error ? error.message : error);
    res.status(500).json({ error: "Something went wrong" });
  });

  const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist");
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir, { index: false, maxAge: production ? "1h" : 0 }));
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      if (req.path.startsWith("/api") || req.path.startsWith("/socket.io")) {
        next();
        return;
      }
      res.set("Cache-Control", "no-cache");
      res.sendFile(path.join(distDir, "index.html"), (error) => {
        if (error) next();
      });
    });
  }

  const host = options.host || process.env.HOST || "0.0.0.0";
  const port = options.port ?? Number(process.env.PORT || 3001);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : port;
  const url = `http://127.0.0.1:${bound}`;
  if (!options.silent) {
    const published = configuredPublicOrigin();
    const store = db.kind === "postgres" ? "Postgres" : `SQLite ${path.join(dataDir, "chatnest.sqlite")}`;
    console.log(`ChatNest listening on ${url}${published ? ` for ${published}` : ""} (${store})`);
  }

  return {
    url,
    port: bound,
    dataDir,
    db,
    close: async () => {
      await new Promise<void>((resolve) => io.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.close();
    },
  };
}
