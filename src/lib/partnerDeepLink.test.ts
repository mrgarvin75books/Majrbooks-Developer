import { describe, expect, it } from "vitest";
import { safeDeepLink } from "./partnerDeepLink";

describe("safeDeepLink", () => {
  it("accepts client profiles and the dashboards", () => {
    expect(safeDeepLink("/client/c1111111-0000-4000-8000-000000000000")).toBe("/client/c1111111-0000-4000-8000-000000000000");
    expect(safeDeepLink("/dashboard")).toBe("/dashboard");
    expect(safeDeepLink("/bookkeeping")).toBe("/bookkeeping");
  });

  it("refuses anything that could leave the app or reach another page", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "//evil.example",
      "https://evil.example/client/c1111111-0000-4000-8000-000000000000",
      "/client/not-a-uuid",
      "/client/c1111111-0000-4000-8000-000000000000/../../admin",
      "/client/c1111111-0000-4000-8000-000000000000?x=1",
      "/admin",
      "javascript:alert(1)",
    ]) {
      expect(safeDeepLink(bad)).toBeNull();
    }
  });
});
