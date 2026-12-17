import { describe, expect, it, vi } from "vitest";

// `after()` needs a live Next.js request scope; in tests run the callback and
// keep its promise so the test can await it.
const pending = vi.hoisted(() => [] as Promise<unknown>[]);
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return {
    ...actual,
    after: (task: Promise<unknown> | (() => unknown)) => {
      pending.push(Promise.resolve(typeof task === "function" ? task() : task));
    },
  };
});

import { UnauthenticatedError } from "@/lib/errors";
import { cronRoute, wantsBackground } from "@/server/http/cron-route";

const verify = (headers: Headers) => {
  if (headers.get("authorization") !== "Bearer ok") throw new UnauthenticatedError("Invalid cron credentials");
};
const call = (path: string, auth = "Bearer ok") => new Request(`http://localhost${path}`, { method: "POST", headers: { authorization: auth } });

describe("cronRoute", () => {
  it("reads the background flag", () => {
    expect(wantsBackground(call("/x?background=1"))).toBe(true);
    expect(wantsBackground(call("/x?background=true"))).toBe(true);
    expect(wantsBackground(call("/x?background=0"))).toBe(false);
    expect(wantsBackground(call("/x"))).toBe(false);
  });

  it("refuses a bad secret before doing any work, in both modes", async () => {
    const run = vi.fn(async () => ({ ok: true }));
    const handler = cronRoute("test", verify, run);
    expect((await handler(call("/x", "Bearer nope"))).status).toBe(401);
    expect((await handler(call("/x?background=1", "Bearer nope"))).status).toBe(401);
    expect(run).not.toHaveBeenCalled();
    expect(pending).toHaveLength(0);
  });

  it("waits and returns the summary by default", async () => {
    const handler = cronRoute("test", verify, async () => ({ candidates: 2 }));
    const res = await handler(call("/x"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { candidates: 2 } });
  });

  it("answers 202 at once and runs after the response with ?background=1", async () => {
    let finished = false;
    const handler = cronRoute("test", verify, async () => {
      await new Promise((r) => setTimeout(r, 20));
      finished = true;
    });
    const res = await handler(call("/x?background=1"));
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ data: { accepted: true, job: "test", mode: "background" } });
    expect(finished).toBe(false);
    await Promise.all(pending.splice(0));
    expect(finished).toBe(true);
  });

  it("logs, never throws, when a background run fails", async () => {
    const handler = cronRoute("test", verify, async () => {
      throw new Error("boom");
    });
    expect((await handler(call("/x?background=1"))).status).toBe(202);
    await expect(Promise.all(pending.splice(0))).resolves.toBeDefined();
  });
});
