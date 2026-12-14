import {describe, expect, it, vi} from "vitest";
const m=vi.hoisted(()=>({update:vi.fn(),emit:vi.fn(), transcribe:vi.fn()}));
vi.mock("../src/db.js",()=>({db:{attachment:{update:m.update}}}));
vi.mock("../src/realtime.js",()=>({emitAttachmentTranscriptUpdated:m.emit}));
vi.mock("../src/ai/transcribe.js",()=>({isTranscribableMime:()=>true,transcribeAudio:m.transcribe}));
import {kickoffTranscription} from "../src/attachments.js";
describe("transcription error sanitization",()=>{
 it("does not store or broadcast internal paths from unexpected errors",async()=>{
  m.update.mockResolvedValue({}); m.transcribe.mockRejectedValueOnce(Error("C:\\private\\recording.wav"));
  kickoffTranscription("a",Buffer.from("audio"),"audio/wav","sample.wav",{channelId:"c"});
  await vi.waitFor(()=>expect(m.update).toHaveBeenCalledTimes(2));
  expect(JSON.stringify(m.update.mock.calls)).not.toContain("private");
  expect(JSON.stringify(m.emit.mock.calls)).not.toContain("private");
  expect(m.update.mock.calls[1][0].data.transcriptError).toBe("Не удалось распознать аудио. Попробуйте позже.");
 });
});
