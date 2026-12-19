import { describe, expect, it } from "vitest";
import app from "../src/index";

describe("worker routes", () => {
  it("exposes health without exposing gateway controls", async () => {
    const health = await app.request("/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: "ok" });
    expect((await app.request("/gateway/start", { method: "POST" })).status).toBe(404);
  });
});
