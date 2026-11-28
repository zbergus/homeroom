import { describe, expect, it } from "vitest";
import { isAdminLocked } from "./adminGate";

describe("admin gate", () => {
  it("is open when the server has no ADMIN_TOKEN", () => {
    expect(isAdminLocked(undefined)).toBe(false);
    expect(isAdminLocked(false)).toBe(false);
  });

  it("is read-only whenever the server reports ADMIN_TOKEN set", () => {
    expect(isAdminLocked(true)).toBe(true);
  });
});
