import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../db.js", () => ({ db: {} }));

import { transcribeAudio } from "./transcribe.js";

const audio = Buffer.from("synthetic-audio");
const marker = "synthetic-secret-provider-body-123";

describe("transcribeAudio error privacy", () => {
  beforeEach(() => { vi.stubEnv("OPENAI_API_KEY", "synthetic-only"); });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

  it("reports HTTP status without reading or exposing the provider error body", async () => {
    const text = vi.fn().mockResolvedValue(marker);
    const cancel = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 429, text, body: { cancel } }));
    const result = await transcribeAudio(audio, "audio/wav", "sample.wav");
    expect(result.status).toBe("FAILED");
    expect(JSON.stringify(result)).not.toContain(marker);
    expect(JSON.stringify(result)).toContain("429");
    expect(text).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("does not disclose exception messages or non-Error values", async () => {
    for (const error of [new Error(marker), marker]) {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));
      const result = await transcribeAudio(audio, "audio/wav", "sample.wav");
      expect(result.status).toBe("FAILED");
      expect(JSON.stringify(result)).not.toContain(marker);
    }
  });

  it("reports timeout without exposing the thrown message", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockImplementation((_url, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new DOMException(marker, "AbortError")), { once: true });
    })));
    const pending = transcribeAudio(audio, "audio/wav", "sample.wav");
    await vi.advanceTimersByTimeAsync(90_000);
    const result = await pending;
    expect(result).toEqual({ status: "FAILED", reason: "Превышено время ожидания транскрипции." });
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it("preserves successful transcription and reports an empty result", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ text: "  Привет!  " }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ text: "  " }) }));
    expect(await transcribeAudio(audio, "audio/wav", "sample.wav")).toEqual({ status: "READY", text: "Привет!" });
    expect(await transcribeAudio(audio, "audio/wav", "sample.wav")).toEqual({ status: "FAILED", reason: "Whisper вернул пустой текст" });
  });
});