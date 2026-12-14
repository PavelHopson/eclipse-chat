import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ process: vi.fn(), unlink: vi.fn(), kickoff: vi.fn(), tx: vi.fn(), create: vi.fn() }));
vi.mock("../src/db.js", () => ({ db: { $transaction: m.tx } }));
vi.mock("../src/attachments.js", () => {
  class AttachmentStorageError extends Error { constructor(public cleanupFailed = false) { super(); } }
  class AttachmentValidationError extends Error {}
  return { AttachmentStorageError, AttachmentValidationError, processAttachment:m.process, unlinkNewAttachmentFiles:m.unlink, kickoffTranscription:m.kickoff };
});
import { AttachmentStorageError, AttachmentValidationError } from "../src/attachments.js";
import { AttachmentPermissionError, createMessageWithAttachments } from "../src/attachmentBatch.js";
const inputs = [{filename:"a",mimeType:"audio/wav",dataBase64:"YQ=="},{filename:"b",mimeType:"image/png",dataBase64:"Yg=="}];
const report = vi.fn();
const message = vi.fn(async (_tx: unknown, id: string) => ({id}));
function row(i: number) { return {filename:`${i}`,mimeType:i ? "image/png" : "audio/wav",size:1,url:`/uploads/attachments/${i}`,width:null,height:null,thumbnailUrl:null,position:i,audioBuffer: i ? null : Buffer.from("a")}; }
const call = () => createMessageWithAttachments(inputs, {channelId:"c"}, message, report);
beforeEach(() => {
 vi.clearAllMocks();
 m.process.mockImplementation(async (_v,_id,i) => row(i)); m.unlink.mockResolvedValue(undefined);
 m.create.mockImplementation(async ({data}) => ({id:`att-${data.position}`}));
 m.tx.mockImplementation(async callback => callback({attachment:{create:m.create}}));
});
describe("atomic attachment batch", () => {
 it("stages first, publishes rows atomically, then starts transcription", async () => {
   const out = await call(); expect(out.attachments).toHaveLength(2); expect(m.process).toHaveBeenCalledTimes(2);
   expect(m.process.mock.invocationCallOrder[1]).toBeLessThan(m.tx.mock.invocationCallOrder[0]);
   expect(m.create.mock.invocationCallOrder[1]).toBeLessThan(m.kickoff.mock.invocationCallOrder[0]);
 });
 it("does not publish or transcribe when the second attachment is invalid", async () => {
   m.process.mockRejectedValueOnce(new AttachmentValidationError());
   await expect(call()).rejects.toMatchObject({statusCode:400}); expect(m.tx).not.toHaveBeenCalled(); expect(m.kickoff).not.toHaveBeenCalled();
 });
 it("cleans the first file when the second fails validation", async () => {
   m.process.mockResolvedValueOnce(row(0)).mockRejectedValueOnce(new AttachmentValidationError());
   await expect(call()).rejects.toMatchObject({statusCode:400}); expect(m.unlink).toHaveBeenCalledWith([row(0).url]); expect(message).not.toHaveBeenCalled();
 });
 it("cleans staged files if insertion fails before commit", async () => {
   m.create.mockResolvedValueOnce({id:"a"}).mockRejectedValueOnce(Error("secret"));
   await expect(call()).rejects.toMatchObject({statusCode:500}); expect(m.unlink).toHaveBeenCalledWith([row(0).url,row(1).url]); expect(m.kickoff).not.toHaveBeenCalled();
 });
 it("preserves staged files when commit outcome is unknown, including a later commit", async () => {
   let visible: unknown = null;
   m.tx.mockImplementation(async cb => { const result = await cb({attachment:{create:m.create}}); setTimeout(() => {visible=result;},0); throw Error("disconnect"); });
   await expect(call()).rejects.toMatchObject({statusCode:500}); expect(report).toHaveBeenCalledWith("commit_unknown"); expect(m.unlink).not.toHaveBeenCalled();
   await new Promise(resolve => setTimeout(resolve,5)); expect(visible).not.toBeNull();
 });
 it("reports cleanup failure without exposing private paths", async () => {
   m.process.mockResolvedValueOnce(row(0)).mockRejectedValueOnce(Error("C:\\private")); m.unlink.mockRejectedValueOnce(Error("C:\\private"));
   const error=await call().catch(e=>e); expect(error.statusCode).toBe(500); expect(error.message).not.toContain("private"); expect(report).toHaveBeenCalledWith("file_cleanup");
 });
 it("reports failure to remove a partially written file", async () => {
   m.process.mockRejectedValueOnce(new AttachmentStorageError(true)); await expect(call()).rejects.toMatchObject({statusCode:500}); expect(report).toHaveBeenCalledWith("partial_write_cleanup");
 });
 it("does not publish when access is revoked during staging", async () => {
   message.mockRejectedValueOnce(new AttachmentPermissionError()); await expect(call()).rejects.toMatchObject({statusCode:403}); expect(m.create).not.toHaveBeenCalled(); expect(m.unlink).toHaveBeenCalledTimes(1); expect(m.kickoff).not.toHaveBeenCalled();
 });
 it("keeps message invisible until staging ends", async () => {
   let release!: () => void; const gate=new Promise<void>(r=>{release=r}); m.process.mockImplementation(async (_v,_id,i)=>{if(i===1) await gate; return row(i)});
   const pending=call(); await vi.waitFor(()=>expect(m.process).toHaveBeenCalledTimes(2)); expect(m.tx).not.toHaveBeenCalled(); expect(message).not.toHaveBeenCalled(); release(); await pending; expect(message).toHaveBeenCalledTimes(1);
 });
});
