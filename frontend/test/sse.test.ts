import { expect, test } from "bun:test";

test("a finished backup from the event stream has the same keys as one from the API", async () => {
  const listeners = new Map<string, (event: { data: string }) => void>();
  class FakeEventSource {
    addEventListener(type: string, listener: (event: { data: string }) => void) {
      listeners.set(type, listener);
    }
    close() {}
  }
  Object.assign(globalThis, { EventSource: FakeEventSource, localStorage: { getItem: () => "token" } });
  const { connectTaskStream } = await import("../src/api/sse.js");

  let result: unknown;
  connectTaskStream("task-1", { onSucceeded: payload => { result = payload.result; } });
  listeners.get("task.succeeded")!({
    data: JSON.stringify({
      taskId: "task-1",
      result: { id: "b1", server_id: "s1", size_bytes: 10, created_at: "2026-01-01T00:00:00.000Z" },
    }),
  });

  expect(result).toEqual({ id: "b1", serverId: "s1", sizeBytes: 10, createdAt: "2026-01-01T00:00:00.000Z" });
});
