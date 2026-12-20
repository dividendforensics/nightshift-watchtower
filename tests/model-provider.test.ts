import { describe, expect, it } from "vitest";
import { resolveModelProvider } from "../src/agents/model-provider.js";

describe("resolveModelProvider", () => {
  it("defaults to live google:gemini-3-flash-preview when GEMINI_API_KEY is provided", () => {
    const resolved = resolveModelProvider({
      GEMINI_API_KEY: "test-placeholder-value"
    });
    expect(resolved.mode).toBe("live");
    expect(resolved.modelId).toBe("google:gemini-3-flash-preview");
  });

  it("forces offline-deterministic mode when NIGHTSHIFT_OFFLINE is 1", () => {
    const resolved = resolveModelProvider({
      NIGHTSHIFT_OFFLINE: "1",
      GEMINI_API_KEY: "test-placeholder-value"
    });
    expect(resolved.mode).toBe("offline-deterministic");
    expect(resolved.modelId).toBe("offline-watchtower");
  });

  it("falls back to offline-deterministic mode when no provider key is set", () => {
    const resolved = resolveModelProvider({});
    expect(resolved.mode).toBe("offline-deterministic");
    expect(resolved.modelId).toBe("offline-watchtower");
  });

  it("respects explicit OMEGA_MODEL when the matching key is set", () => {
    const resolved = resolveModelProvider({
      OMEGA_MODEL: "gemini:gemini-3-flash-preview",
      GOOGLE_API_KEY: "test-placeholder-value"
    });
    expect(resolved.mode).toBe("live");
    expect(resolved.modelId).toBe("gemini:gemini-3-flash-preview");
  });
});
