import Fastify from "fastify";
import jwt from "@fastify/jwt";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks=vi.hoisted(()=>({chat:vi.fn(),emit:vi.fn()}));
vi.mock("../src/ai/provider.js",()=>({AINotConfiguredError:class extends Error{},chat:mocks.chat}));
vi.mock("../src/realtime.js",()=>({emitActionItemCreated:mocks.emit}));
import { db, dbBase } from "../src/db.js";
import { registerAttachmentRoutes } from "../src/routes/attachments.js";

const enabled=process.env.EXTRACT_TEST_DB==="1";
const endpoint=process.env.DATABASE_URL??"";
const app=Fastify({logger:false});
const suffix=randomUUID();
let alice:string, serverId:string, channelId:string, messageId:string, attachmentId:string, token:string;
function deferred<T=void>() { let resolve!:(value:T)=>void; const promise=new Promise<T>(r=>{resolve=r}); return {promise,resolve}; }
const call=()=>app.inject({method:"POST",url:`/api/attachments/${attachmentId}/extract-actions`,headers:{authorization:`Bearer ${token}`}});
const answer={text:JSON.stringify([{type:"TASK",title:"Проверочная задача"}])};

describe.skipIf(!enabled)("extract-actions isolated PostgreSQL",()=>{
 beforeAll(async()=>{
  if(!endpoint.startsWith("postgresql://postgres@127.0.0.1:55441/eclipse_extract_test?")) throw new Error("Expected isolated test database only");
  await app.register(jwt,{secret:"test-only-extract-pg-jwt-secret"}); await registerAttachmentRoutes(app);
  const user=await db.user.create({data:{email:`extract-${suffix}@example.invalid`,passwordHash:"test",displayName:"Alice"}}); alice=user.id;
  const server=await db.server.create({data:{name:"QA",ownerId:alice,mode:"CLIENT"}}); serverId=server.id;
  await db.member.create({data:{userId:alice,serverId,role:"ADMIN"}});
  const channel=await db.channel.create({data:{name:"internal",slug:`qa-${suffix}`,serverId,internal:true}});channelId=channel.id;
  const message=await db.message.create({data:{content:"qa",userId:alice,channelId}});messageId=message.id;
  const attachment=await db.attachment.create({data:{messageId,filename:"voice.wav",mimeType:"audio/wav",size:2,url:"/uploads/attachments/qa.wav",transcript:"Это синтетическая транскрипция для локальной проверки.",transcriptStatus:"READY"}}); attachmentId=attachment.id;
  token=app.jwt.sign({sub:alice,email:`extract-${suffix}@example.invalid`},{expiresIn:"1h"});
 },30000);
 beforeEach(async()=>{
  vi.clearAllMocks(); mocks.chat.mockResolvedValue(answer);
  await db.actionItem.deleteMany({where:{sourceMessageId:messageId}});
  await db.member.upsert({where:{userId_serverId:{userId:alice,serverId}},create:{userId:alice,serverId,role:"ADMIN"},update:{role:"ADMIN"}});
 });
 afterAll(async()=>{
  await app.close();
  if(serverId)await db.server.delete({where:{id:serverId}});
  if(alice)await db.user.delete({where:{id:alice}});
  await dbBase.$disconnect();
 });
 it("saves a successful extraction on real PostgreSQL",async()=>{
  const response=await call();expect(response.statusCode).toBe(200);expect(await db.actionItem.count({where:{sourceMessageId:messageId}})).toBe(1);expect(mocks.emit).toHaveBeenCalledOnce();
 });
 it.each(["demote","remove"])("refuses %s during delayed AI without saving or returning output",async operation=>{
  const entered=deferred(),finish=deferred();
  mocks.chat.mockImplementation(async()=>{entered.resolve();await finish.promise;return answer});
  const request=call(); await entered.promise;
  if(operation==="demote")await db.member.update({where:{userId_serverId:{userId:alice,serverId}},data:{role:"GUEST"}});
  else await db.member.delete({where:{userId_serverId:{userId:alice,serverId}}});
  finish.resolve();const response=await request;
  expect(response.statusCode).toBe(404);expect(response.body).not.toContain("Проверочная задача");
  expect(await db.actionItem.count({where:{sourceMessageId:messageId}})).toBe(0);expect(mocks.emit).not.toHaveBeenCalled();
 });
 it("waits for a concurrent member update lock then observes the committed demotion",async()=>{
  const entered=deferred(),finish=deferred(),locked=deferred(),release=deferred();
  mocks.chat.mockImplementation(async()=>{entered.resolve();await finish.promise;return answer});
  const request=call(); await entered.promise;
  const writer=db.$transaction(async tx=>{
    await tx.member.update({where:{userId_serverId:{userId:alice,serverId}},data:{role:"GUEST"}});
    locked.resolve(); await release.promise;
  },{timeout:10000});
  await locked.promise; finish.resolve();
  try {
    const state=await Promise.race([request.then(()=>"settled"),new Promise<string>(r=>setTimeout(()=>r("waiting"),250))]);
    expect(state).toBe("waiting");
  } finally { release.resolve(); await writer; }
  const response=await request;expect(response.statusCode).toBe(404);
  expect(await db.actionItem.count({where:{sourceMessageId:messageId}})).toBe(0);expect(mocks.emit).not.toHaveBeenCalled();
 },15000);
});
