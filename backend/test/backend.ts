import { join } from "node:path";

export interface Backend {
  base: string;
  log: () => Promise<string>;
  stop: () => Promise<void>;
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  if (port === undefined) throw new Error("No free port");
  return port;
}

export async function waitUntil(condition: () => boolean | Promise<boolean>, what: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export async function startBackend(root: string, env: Record<string, string>): Promise<Backend> {
  const port = freePort();
  const base = `http://127.0.0.1:${port}`;
  const stdout = Bun.file(join(root, "backend.log"));
  const stderr = Bun.file(join(root, "backend.err"));
  const child = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../src/index.ts")], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      PORT: String(port),
      DB_PATH: join(root, "config", "test.db"),
      DATA_PATH: join(root, "data"),
      BACKUPS_PATH: join(root, "backups"),
      DOCKER_HOST: `unix://${join(root, "no-docker.sock")}`,
      REDIS_URL: "redis://127.0.0.1:1",
      JWT_SECRET: "test-only",
      ...env,
    },
    stdout,
    stderr,
  });
  await waitUntil(() => fetch(`${base}/health`).then(r => r.ok, () => false), "the backend");
  return {
    base,
    log: async () => await stdout.text() + await stderr.text(),
    stop: async () => {
      child.kill();
      await child.exited;
    },
  };
}
