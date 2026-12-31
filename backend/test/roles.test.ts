import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

setDefaultTimeout(20_000);

type Role = "viewer" | "operator" | "admin";
type Method = "GET" | "POST" | "PUT" | "DELETE";
type Caller = Role | "anonymous";

interface Fixture {
  serverId: string;
  serverName: string;
  backupId: string;
  taskId: string;
}

interface Route {
  method: Method;
  path: string;
  minimum: Role;
  success: number;
  body?: (fixture: Fixture) => unknown;
  tokenInQuery?: true;
}

const RANK: Record<Role, number> = { viewer: 0, operator: 1, admin: 2 };
const ROLES: Role[] = ["viewer", "operator", "admin"];
const CALLERS: Caller[] = ["anonymous", ...ROLES];

const ROUTES: Route[] = [
  { method: "GET", path: "/api/auth/me", minimum: "viewer", success: 200 },
  { method: "GET", path: "/api/servers/", minimum: "viewer", success: 200 },
  { method: "GET", path: "/api/servers/{id}", minimum: "viewer", success: 200 },
  { method: "GET", path: "/api/servers/{id}/status", minimum: "viewer", success: 200 },
  { method: "GET", path: "/api/servers/{id}/logs", minimum: "viewer", success: 200 },
  { method: "GET", path: "/api/servers/{id}/backups/", minimum: "viewer", success: 200 },
  { method: "GET", path: "/api/backups/count", minimum: "viewer", success: 200 },
  { method: "GET", path: "/api/tasks/{taskId}", minimum: "viewer", success: 200 },
  { method: "GET", path: "/api/tasks/{taskId}/events", minimum: "viewer", success: 200, tokenInQuery: true },
  { method: "POST", path: "/api/auth/logout", minimum: "viewer", success: 200 },

  { method: "POST", path: "/api/servers/{id}/control/deploy", minimum: "operator", success: 202 },
  { method: "POST", path: "/api/servers/{id}/control/start", minimum: "operator", success: 200 },
  { method: "POST", path: "/api/servers/{id}/control/stop", minimum: "operator", success: 200 },
  {
    method: "POST", path: "/api/servers/{id}/backups/create", minimum: "operator", success: 202,
    body: () => ({ manual: true, label: "matrix" }),
  },

  {
    method: "POST", path: "/api/servers/", minimum: "admin", success: 201,
    body: ({ serverName }) => ({
      name: `${serverName}-new`, rconPassword: RCON_PASSWORD, serverHostname: "mc.example.com", serverPort: 25566, routerApiPort: 25556,
    }),
  },
  { method: "PUT", path: "/api/servers/{id}", minimum: "admin", success: 200, body: () => ({ memoryGb: 3, rconPassword: RCON_PASSWORD }) },
  { method: "DELETE", path: "/api/servers/{id}", minimum: "admin", success: 200 },
  { method: "POST", path: "/api/servers/{id}/backups/{backupId}/restore", minimum: "admin", success: 202 },
  { method: "DELETE", path: "/api/servers/{id}/backups/{backupId}", minimum: "admin", success: 200 },
  { method: "GET", path: "/api/settings/auth", minimum: "admin", success: 200 },
  { method: "GET", path: "/api/settings/system", minimum: "admin", success: 200 },
  {
    method: "POST", path: "/api/settings/auth/{provider}", minimum: "admin", success: 200,
    body: ({ serverName }) => ({ enabled: true, clientId: serverName }),
  },
];

const RCON_PASSWORD = "seeded-rcon-password";

const PUBLIC_WRITES = ["POST /api/auth/dev-login"];

const root = mkdtempSync(join(process.env.TEST_TMPDIR ?? tmpdir(), "mc-roles-"));
const paths = {
  bin: join(root, "bin"),
  data: join(root, "data"),
  backups: join(root, "backups"),
  database: join(root, "config", "test.db"),
  socket: join(root, "docker.sock"),
};

const dockerCalls: string[] = [];
const createdContainers: string[] = [];
const tokens = {} as Record<Role, string>;
const grid = new Map<string, Partial<Record<Caller, number>>>();
let base: string;
let database: Database;
let backend: Bun.Subprocess;
let docker: ReturnType<typeof startFakeDocker>;
let fixtureCount = 0;

function startFakeDocker() {
  return Bun.serve({
    unix: paths.socket,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method !== "GET") dockerCalls.push(`${request.method} ${pathname}`);
      if (pathname === "/containers/create") {
        createdContainers.push(await request.text());
        return Response.json({ Id: "fake" }, { status: 201 });
      }
      if (pathname === "/networks/create") return Response.json({ Id: "fake" }, { status: 201 });
      if (pathname === "/images/create") return new Response("");
      if (pathname.endsWith("/logs")) return new Response("12345678fake log line\n");
      if (pathname.endsWith("/json")) return Response.json({ State: { Status: "exited", Running: false } });
      return new Response(null, { status: 204 });
    },
  });
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = probe;
  probe.stop(true);
  if (port === undefined) throw new Error("No free port");
  return port;
}

async function waitUntil(condition: () => boolean | Promise<boolean>, what: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

async function devLogin(username: string): Promise<string> {
  const response = await fetch(`${base}/api/auth/dev-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username }),
  });
  const { token } = await response.json() as { token: string };
  return token;
}

async function signIn(role: Role): Promise<string> {
  const token = await devLogin(role);
  database.run("UPDATE users SET role = ? WHERE username = ?", [role, role]);
  return token;
}

function createFixture(): Fixture {
  const n = ++fixtureCount;
  const fixture = { serverId: `server-${n}`, serverName: `matrix-${n}`, backupId: `backup-${n}`, taskId: `task-${n}` };
  const dataDir = join(paths.data, fixture.serverName, "data");
  const archive = join(paths.backups, `${fixture.backupId}.tar.gz`);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "level.dat"), "world");
  Bun.spawnSync(["tar", "czf", archive, "-C", dataDir, "."]);
  database.run(
    `INSERT INTO servers (id, name, rcon_password, server_hostname, server_port, router_api_port)
     VALUES (?, ?, ?, 'mc.example.com', 25565, 25564)`,
    [fixture.serverId, fixture.serverName, RCON_PASSWORD],
  );
  database.run(
    "INSERT INTO backups (id, server_id, label, file_path) VALUES (?, ?, 'seed', ?)",
    [fixture.backupId, fixture.serverId, archive],
  );
  database.run(
    "INSERT INTO tasks (id, kind, server_id, status) VALUES (?, 'backup', ?, 'succeeded')",
    [fixture.taskId, fixture.serverId],
  );
  return fixture;
}

function snapshot(): string {
  const tables = ["servers", "backups", "tasks", "auth_providers", "auth_allowlist"];
  return JSON.stringify([dockerCalls, ...tables.map(table => database.query(`SELECT * FROM ${table}`).all())]);
}

function tasksAreIdle(): boolean {
  return database.query("SELECT id FROM tasks WHERE status IN ('queued', 'running')").all().length === 0;
}

async function send(route: Route, token: string | null, fixture: Fixture): Promise<Response> {
  const url = new URL(base + route.path
    .replace("{id}", fixture.serverId)
    .replace("{backupId}", fixture.backupId)
    .replace("{taskId}", fixture.taskId)
    .replace("{provider}", "microsoft"));
  const headers = new Headers();
  if (token && route.tokenInQuery) url.searchParams.set("token", token);
  if (token && !route.tokenInQuery) headers.set("Authorization", `Bearer ${token}`);
  const body = route.body?.(fixture);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(url, {
    method: route.method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await waitUntil(tasksAreIdle, "background tasks");
  return response;
}

function expectedStatus(route: Route, caller: Caller): number {
  if (caller === "anonymous") return 401;
  return RANK[caller] >= RANK[route.minimum] ? route.success : 403;
}

function printGrid() {
  const row = (cells: unknown[]) => cells.map((cell, i) => String(cell ?? "").padEnd(i === 0 ? 58 : 11)).join("");
  console.log(row(["route", ...CALLERS]));
  for (const [route, statuses] of grid) console.log(row([route, ...CALLERS.map(caller => statuses[caller])]));
}

beforeAll(async () => {
  for (const dir of [paths.bin, paths.data, paths.backups]) mkdirSync(dir, { recursive: true });
  const fakeCli = join(paths.bin, "docker");
  writeFileSync(fakeCli, "#!/bin/sh\nexit 0\n");
  chmodSync(fakeCli, 0o755);
  docker = startFakeDocker();

  const port = freePort();
  base = `http://127.0.0.1:${port}`;
  backend = Bun.spawn([process.execPath, "run", join(import.meta.dir, "../src/index.ts")], {
    cwd: root,
    env: {
      PATH: `${paths.bin}:${process.env.PATH}`,
      HOME: root,
      NODE_ENV: "test",
      PORT: String(port),
      DB_PATH: paths.database,
      DATA_PATH: paths.data,
      BACKUPS_PATH: paths.backups,
      DOCKER_HOST: `unix://${paths.socket}`,
      REDIS_URL: "redis://127.0.0.1:1",
      JWT_SECRET: "test-only",
    },
    stdout: Bun.file(join(root, "backend.log")),
    stderr: Bun.file(join(root, "backend.err")),
  });
  await waitUntil(() => fetch(`${base}/health`).then(r => r.ok, () => false), "the backend");
  database = new Database(paths.database);
  database.run("PRAGMA busy_timeout = 5000");
  for (const role of ROLES) tokens[role] = await signIn(role);
});

afterAll(async () => {
  printGrid();
  backend?.kill();
  await backend?.exited;
  docker?.stop(true);
  database?.close();
  rmSync(root, { recursive: true, force: true });
});

describe("role matrix", () => {
  for (const route of ROUTES) {
    for (const caller of CALLERS) {
      const expected = expectedStatus(route, caller);
      const name = `${route.method} ${route.path}`;
      test(`${name} as ${caller} answers ${expected}`, async () => {
        const fixture = createFixture();
        const before = snapshot();
        const response = await send(route, caller === "anonymous" ? null : tokens[caller], fixture);
        const text = await response.text();
        grid.set(name, { ...grid.get(name), [caller]: response.status });
        expect(response.status).toBe(expected);
        expect(text).not.toContain(RCON_PASSWORD);
        expect(text).not.toMatch(/rcon_?password/i);
        if (expected === 401 || expected === 403) expect(snapshot()).toBe(before);
      });
    }
  }
});

describe("a role outside the three is denied", () => {
  for (const role of ["Admin", "ADMIN", "", "superuser", "__proto__", "constructor"]) {
    test(JSON.stringify(role), async () => {
      const username = `outsider-${role}`;
      const token = await devLogin(username);
      database.run("PRAGMA ignore_check_constraints = ON");
      database.run("UPDATE users SET role = ? WHERE username = ?", [role, username]);
      database.run("PRAGMA ignore_check_constraints = OFF");
      for (const route of ROUTES.filter(({ minimum }) => minimum !== "viewer")) {
        const fixture = createFixture();
        const before = snapshot();
        const response = await send(route, token, fixture);
        expect(`${route.path} ${response.status}`).toBe(`${route.path} 403`);
        expect(snapshot()).toBe(before);
      }
    });
  }
});

test("a viewer reads the real status and log lines", async () => {
  const fixture = createFixture();
  const read = (path: string) =>
    fetch(`${base}/api/servers/${fixture.serverId}/${path}`, {
      headers: { Authorization: `Bearer ${tokens.viewer}` },
    }).then(response => response.json());
  expect(await read("status")).toEqual({
    serverId: fixture.serverId,
    containers: { game: "exited", router: "exited", backup: "exited" },
  });
  expect(await read("logs")).toEqual({ logs: ["fake log line"] });
});

test("operator tasks run to success", async () => {
  for (const action of ["control/deploy", "backups/create"]) {
    const route = ROUTES.find(({ path }) => path.endsWith(action))!;
    const { taskId } = await (await send(route, tokens.operator, createFixture())).json() as { taskId: string };
    expect(database.query("SELECT status, error FROM tasks WHERE id = ?").get(taskId))
      .toEqual({ status: "succeeded", error: null });
  }
});

test("task streams and the backend log hold no RCON password", async () => {
  const stream = ROUTES.find(({ path }) => path.endsWith("/events"))!;
  for (const action of ["control/deploy", "backups/create", "/restore"]) {
    const route = ROUTES.find(({ path }) => path.endsWith(action))!;
    const fixture = createFixture();
    const { taskId } = await (await send(route, tokens.admin, fixture)).json() as { taskId: string };
    const events = await (await send(stream, tokens.admin, { ...fixture, taskId })).text();
    expect(events).toContain("event: task.succeeded");
    expect(events).not.toContain(RCON_PASSWORD);
  }
  for (const file of ["backend.log", "backend.err"]) {
    expect(await Bun.file(join(root, file)).text()).not.toContain(RCON_PASSWORD);
  }
});

test("a deploy still hands the RCON password to the containers", async () => {
  const deploy = ROUTES.find(({ path }) => path.endsWith("control/deploy"))!;
  createdContainers.length = 0;
  await send(deploy, tokens.admin, createFixture());
  const withPassword = createdContainers.filter(spec => spec.includes(`RCON_PASSWORD=${RCON_PASSWORD}`));
  expect(withPassword).toHaveLength(2);
});

test("every changing route is in the matrix", async () => {
  const { paths: documented } = await fetch(`${base}/swagger/json`)
    .then(response => response.json()) as { paths: Record<string, Record<string, unknown>> };
  const writes = Object.entries(documented)
    .filter(([path]) => path.startsWith("/api/"))
    .flatMap(([path, operations]) => Object.keys(operations).map(method => `${method.toUpperCase()} ${path}`))
    .filter(name => !name.startsWith("GET "));
  const covered = [...ROUTES.map(({ method, path }) => `${method} ${path}`), ...PUBLIC_WRITES];
  expect(writes.length).toBeGreaterThan(0);
  expect(writes.filter(name => !covered.includes(name))).toEqual([]);
});
