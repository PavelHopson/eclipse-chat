import Fastify from "fastify";
import jwt from "@fastify/jwt";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ user:vi.fn(), attachment:vi.fn(), member:vi.fn(), query:vi.fn(), tx:vi.fn(), actionFind:vi.fn(), actionCreate:vi.fn(), chat:vi.fn(), emit:vi.fn() }));
vi.mock("../src/db.js", () => ({ db: {
  user:{findUnique:m.user}, attachment:{findUnique:m.attachment}, member:{findUnique:m.member},
  $transaction:m.tx,
} }));
vi.mock("../src/actionItems.js", () => ({ actionItemInclude:{}, serializeActionItem:(item:unknown)=>item }));
vi.mock("../src/realtime.js", () => ({ emitActionItemCreated:m.emit }));
vi.mock("../src/ai/provider.js", () => ({ AINotConfiguredError:class extends Error {}, chat:m.chat }));
import { registerAttachmentRoutes } from "../src/routes/attachments.js";

let app:ReturnType<typeof Fastify>;
let token:string;
let source:any;
let member:any;
let user:any;
const tx = { $queryRaw:m.query, user:{findUnique:m.user}, attachment:{findUnique:m.attachment}, member:{findUnique:m.member}, actionItem:{findUnique:m.actionFind, create:m.actionCreate} };
const endpoint="/api/attachments/asset/extract-actions";
const post=()=>app.inject({method:"POST",url:endpoint,headers:{authorization:`Bearer ${token}`}});

beforeEach(async()=>{
  vi.resetAllMocks();
  source={id:"asset",transcriptStatus:"READY",transcript:"Эта тестовая транскрипция содержит достаточно длинный текст",message:{id:"message",channelId:"channel",conversationId:null,deletedAt:null,expiresAt:null,channel:{id:"channel",serverId:"server",internal:false,server:{mode:"ENGINEERING",suspendedAt:null}}}};
  member={role:"MEMBER"}; user={bannedAt:null,deletedAt:null};
  m.user.mockImplementation(async()=>user); m.member.mockImplementation(async()=>member); m.attachment.mockImplementation(async()=>source);
  m.query.mockResolvedValue([]); m.tx.mockImplementation(async fn=>fn(tx));
  m.actionFind.mockResolvedValue(null); m.actionCreate.mockImplementation(async ({data})=>({id:"new-action",...data}));
  m.chat.mockResolvedValue({text:JSON.stringify([{type:"TASK",title:"Тестовое действие"}])});
  app=Fastify({logger:false}); await app.register(jwt,{secret:"test-only-extract-authorization-signing-key"});
  await registerAttachmentRoutes(app); token=app.jwt.sign({sub:"alice",email:"alice@example.invalid"},{expiresIn:"1h"});
});
afterEach(async()=>{await app.close()});

describe("voice transcript action extraction authorization",()=>{
  it("rejects missing and invalid JWT before AI",async()=>{
    expect((await app.inject({method:"POST",url:endpoint})).statusCode).toBe(401);
    expect((await app.inject({method:"POST",url:endpoint,headers:{authorization:"Bearer invalid"}})).statusCode).toBe(401);
    expect(m.chat).not.toHaveBeenCalled();
  });
  it("allows a current member and creates the action after locked revalidation",async()=>{
    const response=await post(); expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toMatch(/no-store/);
    expect(response.json().createdActions).toHaveLength(1);
    expect(m.chat).toHaveBeenCalledOnce(); expect(m.query).toHaveBeenCalledTimes(6);
    expect(m.actionCreate).toHaveBeenCalledOnce(); expect(m.emit).toHaveBeenCalledOnce();
    expect(m.member).toHaveBeenCalledTimes(2);
  });
  it("denies non-members and internal CLIENT guests before sending transcript to AI",async()=>{
    member=null; expect((await post()).statusCode).toBe(404);
    member={role:"GUEST"}; source.message.channel.internal=true; source.message.channel.server.mode="CLIENT";
    expect((await post()).statusCode).toBe(404); expect(m.chat).not.toHaveBeenCalled();
  });
  it("allows a privileged internal member but denies roles without task creation",async()=>{
    source.message.channel.internal=true; source.message.channel.server.mode="CLIENT"; member={role:"ADMIN"};
    expect((await post()).statusCode).toBe(200);
    m.chat.mockClear(); member={role:"VIEWER"}; expect((await post()).statusCode).toBe(404); expect(m.chat).not.toHaveBeenCalled();
  });
  it("never sends DM, deleted or expired transcripts to AI",async()=>{
    source.message.channelId=null;source.message.channel=null;source.message.conversationId="dm";
    expect((await post()).statusCode).toBe(404);
    source.message.channelId="channel";source.message.conversationId=null;source.message.channel={id:"channel",serverId:"server",internal:false,server:{mode:"ENGINEERING",suspendedAt:null}};
    source.message.deletedAt=new Date(); expect((await post()).statusCode).toBe(404);
    source.message.deletedAt=null; source.message.expiresAt=new Date(Date.now()-1000); expect((await post()).statusCode).toBe(404);
    expect(m.chat).not.toHaveBeenCalled();
  });
  it("denies deleted/banned users and suspended workspaces before AI",async()=>{
    user=null; expect((await post()).statusCode).toBe(404);
    user={bannedAt:new Date(),deletedAt:null}; expect((await post()).statusCode).toBe(404);
    user={bannedAt:null,deletedAt:new Date()}; expect((await post()).statusCode).toBe(404);
    user={bannedAt:null,deletedAt:null};source.message.channel.server.suspendedAt=new Date();expect((await post()).statusCode).toBe(404);
    expect(m.chat).not.toHaveBeenCalled();
  });
  it.each(["revoked", "role", "deleted", "expired", "changed"])("after AI, denies %s and creates no action",async change=>{
    m.chat.mockImplementation(async()=>{
      if(change==="revoked")member=null;
      if(change==="role"){member={role:"GUEST"};source.message.channel.internal=true;source.message.channel.server.mode="CLIENT";}
      if(change==="deleted")source.message.deletedAt=new Date();
      if(change==="expired")source.message.expiresAt=new Date(Date.now()-1000);
      if(change==="changed")source.transcript="A new and completely different transcript";
      return {text:JSON.stringify([{type:"TASK",title:"Private output"}])};
    });
    const response=await post(); expect(response.statusCode).toBe(404);
    expect(response.body).not.toContain("Private output");
    expect(m.actionCreate).not.toHaveBeenCalled(); expect(m.emit).not.toHaveBeenCalled();
  });
  it("hides upstream exception details",async()=>{
    m.chat.mockRejectedValue(new Error("secret transcript"));
    const response=await post(); expect(response.statusCode).toBe(502);expect(response.body).not.toContain("secret transcript");
  });
});
