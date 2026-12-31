import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBackend, waitUntil, type Backend } from "./backend.js";

setDefaultTimeout(20_000);

const SECRET = "typedsecretvalue";
const roots: string[] = [];

afterAll(() => roots.forEach(root => rmSync(root, { recursive: true, force: true })));

function createRoot(): string {
  const root = mkdtempSync(join(process.env.TEST_TMPDIR ?? tmpdir(), "mc-sign-in-"));
  roots.push(root);
  return root;
}

async function withBackend(
  env: Record<string, string>,
  check: (backend: Backend) => Promise<void>,
  root = createRoot(),
) {
  const backend = await startBackend(root, env);
  try {
    await check(backend);
  } finally {
    await backend.stop();
  }
}

function devLogin({ base }: Backend, body = "{}") {
  return fetch(`${base}/api/auth/dev-login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

function providers({ base }: Backend) {
  return fetch(`${base}/api/auth/providers`).then(response => response.json());
}

describe("development sign-in is closed", () => {
  const environments: Record<string, string>[] = [
    {},
    { NODE_ENV: "development" },
    { NODE_ENV: "production" },
    { DEV_LOGIN: "" },
    { DEV_LOGIN: "false" },
    { DEV_LOGIN: "0" },
  ];
  for (const env of environments) {
    test.concurrent(`with ${JSON.stringify(env)}`, () => withBackend(env, async backend => {
      expect((await devLogin(backend)).status).toBe(404);
      expect((await devLogin(backend, '{"username":1}')).status).toBe(404);
      expect(await providers(backend)).toMatchObject({ devLogin: false });
      expect(await fetch(`${backend.base}/swagger/json`).then(r => r.text())).not.toContain("dev-login");
      const log = await backend.log();
      expect(log).toContain("auth.no_sign_in_method");
      expect(log).toContain("DEV_LOGIN=true");
    }));
  }
});

test("DEV_LOGIN=true opens it, and the first account becomes the admin", () =>
  withBackend({ DEV_LOGIN: "true" }, async backend => {
    expect(await providers(backend)).toMatchObject({ devLogin: true });
    const response = await devLogin(backend);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ user: { role: "admin" } });
    expect(await backend.log()).toContain("auth.dev_login_enabled");
  }));

describe("an enabled Microsoft provider", () => {
  const cases = [
    { clientId: "", clientSecret: "", usable: false },
    { clientId: "id", clientSecret: "", usable: false },
    { clientId: "", clientSecret: "secret", usable: false },
    { clientId: "id", clientSecret: "secret", usable: true },
  ];
  for (const { clientId, clientSecret, usable } of cases) {
    const name = `with client id "${clientId}" and secret "${clientSecret}" is ${usable ? "" : "not "}a sign-in method`;
    test.concurrent(name, async () => {
      const root = createRoot();
      await withBackend({ DEV_LOGIN: "true" }, async backend => {
        const { token } = await (await devLogin(backend)).json() as { token: string };
        const saved = await fetch(`${backend.base}/api/settings/auth/microsoft`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ clientId, clientSecret, enabled: true, redirectUri: "", allowedEmails: [""] }),
        });
        expect(saved.status).toBe(200);
      }, root);
      await withBackend({}, async backend => {
        expect(await providers(backend)).toEqual({
          providers: [{ provider: "microsoft", enabled: true, configured: usable }],
          devLogin: false,
        });
        const login = await fetch(`${backend.base}/api/auth/login?provider=microsoft`);
        expect(login.status).toBe(usable ? 200 : 400);
        expect((await backend.log()).includes("auth.no_sign_in_method")).toBe(!usable);
      }, root);
    });
  }
});

describe("a rejected request keeps typed secrets private", () => {
  const server = { name: "s", serverHostname: "mc.example.com", serverPort: 1, routerApiPort: 2 };
  const requests = [
    { method: "POST", path: "/api/servers/", status: 422, names: "memoryGb",
      body: JSON.stringify({ ...server, rconPassword: SECRET, memoryGb: "x" }) },
    { method: "PUT", path: "/api/servers/s1", status: 422, names: "memoryGb",
      body: JSON.stringify({ rconPassword: SECRET, memoryGb: "x" }) },
    { method: "PUT", path: "/api/servers/s1", status: 422, names: "rconPassword",
      body: JSON.stringify({ rconPassword: [SECRET] }) },
    { method: "PUT", path: "/api/servers/s1", status: 404, names: "", body: JSON.stringify(SECRET) },
    { method: "PUT", path: "/api/servers/s1", status: 400, names: "", body: `{"rconPassword": ${SECRET}}` },
    { method: "POST", path: "/api/settings/auth/microsoft", status: 422, names: "enabled",
      body: JSON.stringify({ clientSecret: SECRET, enabled: "x" }) },
  ];
  const rejected = requests.filter(({ status }) => status !== 404);
  for (const NODE_ENV of ["test", "production"]) {
    test.concurrent(`with NODE_ENV=${NODE_ENV}`, () =>
      withBackend({ NODE_ENV, DEV_LOGIN: "true" }, async backend => {
        const { token } = await (await devLogin(backend)).json() as { token: string };
        for (const { method, path, status, names, body } of requests) {
          const response = await fetch(backend.base + path, {
            method,
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body,
          });
          const text = await response.text();
          expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} ${status}`);
          expect(text).not.toContain(SECRET);
          if (names) expect(JSON.parse(text).error).toContain(names);
        }
        const errorLines = async () => (await backend.log()).split("\n").filter(line => line.includes("http_error"));
        await waitUntil(async () => (await errorLines()).length === rejected.length, "the error log");
        expect(await backend.log()).not.toContain(SECRET);
      }));
  }
});
