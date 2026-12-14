import type { AttachmentTx } from "./attachmentBatch.js";
import { AttachmentPermissionError } from "./attachmentBatch.js";
import { hasPermission } from "./lib/permissions.js";

// Row locks establish an ordering with membership changes until commit.
export async function assertChannelSendAccess(tx: AttachmentTx, serverId: string, channelId: string, userId: string, rootId?: string) {
  await tx.$queryRaw`SELECT "id" FROM "Server" WHERE "id" = ${serverId} FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "Channel" WHERE "id" = ${channelId} FOR SHARE`;
  await tx.$queryRaw`SELECT "id" FROM "Member" WHERE "userId" = ${userId} AND "serverId" = ${serverId} FOR SHARE`;
  if (rootId) await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "id" = ${rootId} FOR SHARE`;
  const server = await tx.server.findUnique({where:{id:serverId}, select:{suspendedAt:true,mode:true}});
  const channel = await tx.channel.findUnique({where:{id:channelId}, select:{serverId:true,type:true,internal:true}});
  const member = await tx.member.findUnique({where:{userId_serverId:{userId,serverId}}, select:{role:true}});
  if (!server || server.suspendedAt || !channel || channel.serverId !== serverId || !member) throw new AttachmentPermissionError();
  if (server.mode === "CLIENT" && channel.internal && !hasPermission(member.role, "ROOM_VIEW_INTERNAL")) throw new AttachmentPermissionError();
  if (rootId) {
    if (channel.type !== "TEXT") throw new AttachmentPermissionError();
    const root = await tx.message.findUnique({where:{id:rootId},select:{channelId:true,deletedAt:true,parentMessageId:true}});
    if (!root || root.channelId !== channelId || root.deletedAt || root.parentMessageId) throw new AttachmentPermissionError();
  } else if (channel.type === "BROADCAST" && !["OWNER","ADMIN","MODERATOR"].includes(member.role)) throw new AttachmentPermissionError();
}

export async function assertDmSendAccess(tx: AttachmentTx, conversationId: string, userId: string) {
  // UPDATE avoids lock-upgrade deadlocks when concurrent sends bump this row.
  await tx.$queryRaw`SELECT "id" FROM "DirectConversation" WHERE "id" = ${conversationId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "userId" FROM "ConversationParticipant" WHERE "conversationId" = ${conversationId} AND "userId" = ${userId} FOR SHARE`;
  const conversation = await tx.directConversation.findUnique({where:{id:conversationId},select:{isGroup:true,userAId:true,userBId:true}});
  if (!conversation) throw new AttachmentPermissionError();
  if (conversation.isGroup) {
    const member = await tx.conversationParticipant.findUnique({where:{conversationId_userId:{conversationId,userId}},select:{userId:true}});
    if (!member) throw new AttachmentPermissionError();
  } else if (conversation.userAId !== userId && conversation.userBId !== userId) throw new AttachmentPermissionError();
}
