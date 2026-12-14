import {beforeEach, describe, expect, it, vi} from "vitest";
import { assertChannelSendAccess, assertDmSendAccess } from "../src/attachmentAuthorization.js";
import { AttachmentPermissionError } from "../src/attachmentBatch.js";
const tx = {
 $queryRaw: vi.fn(),
 server:{findUnique:vi.fn()}, channel:{findUnique:vi.fn()}, member:{findUnique:vi.fn()},
 message:{findUnique:vi.fn()}, directConversation:{findUnique:vi.fn()}, conversationParticipant:{findUnique:vi.fn()},
};
beforeEach(()=>{
 vi.resetAllMocks(); tx.$queryRaw.mockResolvedValue([]); tx.server.findUnique.mockResolvedValue({suspendedAt:null,mode:"ENGINEERING"});
 tx.channel.findUnique.mockResolvedValue({serverId:"server",type:"TEXT",internal:false}); tx.member.findUnique.mockResolvedValue({role:"MEMBER"});
 tx.message.findUnique.mockResolvedValue({channelId:"channel",deletedAt:null,parentMessageId:null});
 tx.directConversation.findUnique.mockResolvedValue({isGroup:false,userAId:"user",userBId:"other"});
 tx.conversationParticipant.findUnique.mockResolvedValue({userId:"user"});
});
describe("attachment send authorization",()=>{
 it("allows a current channel member and takes locks before reading permissions",async()=>{
  await assertChannelSendAccess(tx as never,"server","channel","user"); expect(tx.$queryRaw).toHaveBeenCalledTimes(3);
  expect(tx.$queryRaw.mock.invocationCallOrder[2]).toBeLessThan(tx.member.findUnique.mock.invocationCallOrder[0]);
 });
 it("rejects a member revoked while uploads were staged",async()=>{
  tx.member.findUnique.mockResolvedValue(null); await expect(assertChannelSendAccess(tx as never,"server","channel","user")).rejects.toBeInstanceOf(AttachmentPermissionError);
 });
 it("rejects broadcast when moderator was demoted",async()=>{
  tx.channel.findUnique.mockResolvedValue({serverId:"server",type:"BROADCAST"}); await expect(assertChannelSendAccess(tx as never,"server","channel","user")).rejects.toBeInstanceOf(AttachmentPermissionError);
 });
 it("rejects a suspended server and removed thread root",async()=>{
  tx.server.findUnique.mockResolvedValueOnce({suspendedAt:new Date()}); await expect(assertChannelSendAccess(tx as never,"server","channel","user")).rejects.toBeInstanceOf(AttachmentPermissionError);
  tx.message.findUnique.mockResolvedValueOnce({channelId:"channel",deletedAt:new Date(),parentMessageId:null}); await expect(assertChannelSendAccess(tx as never,"server","channel","user","root")).rejects.toBeInstanceOf(AttachmentPermissionError);
 });
 it("allows ADMIN but rejects demoted GUEST in internal CLIENT channels and threads",async()=>{
  tx.server.findUnique.mockResolvedValue({suspendedAt:null,mode:"CLIENT"}); tx.channel.findUnique.mockResolvedValue({serverId:"server",type:"TEXT",internal:true});
  tx.member.findUnique.mockResolvedValue({role:"ADMIN"}); await assertChannelSendAccess(tx as never,"server","channel","user"); await assertChannelSendAccess(tx as never,"server","channel","user","root");
  tx.member.findUnique.mockResolvedValue({role:"GUEST"}); await expect(assertChannelSendAccess(tx as never,"server","channel","user")).rejects.toBeInstanceOf(AttachmentPermissionError); await expect(assertChannelSendAccess(tx as never,"server","channel","user","root")).rejects.toBeInstanceOf(AttachmentPermissionError);
 });
 it("allows a direct participant and rejects another user",async()=>{
  await assertDmSendAccess(tx as never,"conversation","user"); await expect(assertDmSendAccess(tx as never,"conversation","third")).rejects.toBeInstanceOf(AttachmentPermissionError);
 });
 it("rejects a removed group participant",async()=>{
  tx.directConversation.findUnique.mockResolvedValue({isGroup:true,userAId:null,userBId:null}); tx.conversationParticipant.findUnique.mockResolvedValue(null);
  await expect(assertDmSendAccess(tx as never,"conversation","user")).rejects.toBeInstanceOf(AttachmentPermissionError);
 });
});
