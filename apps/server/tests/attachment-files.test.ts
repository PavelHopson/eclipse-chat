import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/db.js", () => ({ db: {} }));
vi.mock("../src/ai/transcribe.js", () => ({ isTranscribableMime: () => false, transcribeAudio: vi.fn() }));
vi.mock("../src/realtime.js", () => ({ emitAttachmentTranscriptUpdated: vi.fn() }));
import { AttachmentStorageError, processAttachment, unlinkNewAttachmentFiles } from "../src/attachments.js";

let root: string;
const oldUploads = process.env.UPLOADS_DIR;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "ec-attachment-test-"));
  process.env.UPLOADS_DIR = root;
  await fs.mkdir(path.join(root, "attachments"));
  await fs.writeFile(path.join(root, "attachments", "unrelated.txt"), "keep");
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (oldUploads === undefined) delete process.env.UPLOADS_DIR; else process.env.UPLOADS_DIR = oldUploads;
  await fs.rm(root, { recursive: true, force: true });
});

async function png(size: number) {
  const bytes = await sharp({ create: { width: size, height: size, channels: 3, background: "#334455" } }).png().toBuffer();
  return { filename: "example.png", mimeType: "image/png", dataBase64: bytes.toString("base64") };
}

describe("owned attachment files", () => {
  it("cleans a partially written original and preserves unrelated files", async () => {
    const input = await png(1);
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      const write = handle.writeFile.bind(handle);
      vi.spyOn(handle, "writeFile").mockImplementation(async () => { await write(Buffer.from("partial")); throw Error("EIO secret path"); });
      return handle;
    });
    const error = await processAttachment(input, "message", 0).catch((err) => err);
    expect(error).toBeInstanceOf(AttachmentStorageError);
    expect(error.cleanupFailed).toBe(false);
    expect(await fs.readdir(path.join(root, "attachments"))).toEqual(["unrelated.txt"]);
    expect(await fs.readFile(path.join(root, "attachments", "unrelated.txt"), "utf8")).toBe("keep");
  });

  it("cleans original and partially written thumbnail if thumbnail write fails", async () => {
    const input = await png(513);
    const open = fs.open.bind(fs);
    let calls = 0;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (++calls === 2) {
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, "writeFile").mockImplementation(async () => { await write(Buffer.from("partial")); throw Error("EIO"); });
      }
      return handle;
    });
    await expect(processAttachment(input, "message", 0)).rejects.toBeInstanceOf(AttachmentStorageError);
    expect(calls).toBe(2);
    expect(await fs.readdir(path.join(root, "attachments"))).toEqual(["unrelated.txt"]);
  });

  it("signals cleanup failure rather than reporting successful rollback", async () => {
    const input = await png(1);
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      vi.spyOn(handle, "writeFile").mockRejectedValue(Error("write"));
      return handle;
    });
    vi.spyOn(fs, "unlink").mockRejectedValue(Error("unlink"));
    const error = await processAttachment(input, "message", 0).catch((err) => err);
    expect(error).toBeInstanceOf(AttachmentStorageError);
    expect(error.cleanupFailed).toBe(true);
  });

  it("rejects arbitrary paths before deleting any file", async () => {
    await expect(unlinkNewAttachmentFiles(["/uploads/attachments/../../unrelated.txt"])).rejects.toThrow();
    expect(await fs.readFile(path.join(root, "attachments", "unrelated.txt"), "utf8")).toBe("keep");
  });

  it("saves and removes only new original and thumbnail", async () => {
    const result = await processAttachment(await png(513), "message", 0);
    expect(result.thumbnailUrl).toBeTruthy();
    expect((await fs.readdir(path.join(root, "attachments")))).toHaveLength(3);
    await unlinkNewAttachmentFiles([result.url, result.thumbnailUrl!]);
    expect(await fs.readdir(path.join(root, "attachments"))).toEqual(["unrelated.txt"]);
  });
});
