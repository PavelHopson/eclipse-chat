import type { FastifyInstance } from "fastify";
import type { AttachmentTx } from "../attachmentBatch.js";
import {
  actionItemInclude,
  serializeActionItem,
} from "../actionItems.js";
import { AINotConfiguredError, chat } from "../ai/provider.js";
import { getUserId, requireJwt } from "../auth/requireJwt.js";
import { db } from "../db.js";
import { emitActionItemCreated } from "../realtime.js";
import { defaultActionPriority } from "../lib/actionCreate.js";
import { hasPermission } from "../lib/permissions.js";

/**
 * v0.79 #22 phase 1: Live voice intelligence.
 *
 * Endpoint POST /api/attachments/:id/extract-actions:
 *   Берёт READY-transcript аудио-attachment'а, прогоняет через AI chat()
 *   с prompt'ом «извлеки задачи/решения/follow-up». Парсит JSON-результат,
 *   создаёт ActionItem'ы в исходный канал, связывает с source-message.
 *
 * Real-time live transcription через LiveKit Egress + Whisper streaming —
 * phase 2 slice (требует Docker compose update + Egress service). Phase 1
 * работает с existing v0.58 batch transcription pipeline: записал voice
 * message → автоматически транскрибировался → ткни «Извлечь задачи».
 *
 * Permissions: любой member server'а где attachment lives (через message →
 * channel → serverId). MEMBER может вызвать; результат уйдёт в общий feed,
 * extracted action items с createdByUserId = текущий user.
 */

type ExtractedAction = {
  type: "TASK" | "DECISION" | "FOLLOW_UP" | "RISK" | "REQUIREMENT";
  title: string;
};

function buildSystem(): string {
  return [
    "Ты — operational ассистент Eclipse Chat. Твоя задача —",
    "выделить из транскрипта аудио (звонок / голосовое сообщение)",
    "конкретные операционные элементы:",
    "  • TASK — действие, которое кто-то должен выполнить",
    "  • DECISION — принятое решение / выбор",
    "  • FOLLOW_UP — что нужно уточнить / проверить позже",
    "  • RISK — явная угроза, блокер или неопределенность, которую нужно снизить",
    "  • REQUIREMENT — обязательное условие или ограничение, которое нужно соблюсти",
    "",
    "Правила:",
    " 1. Выводи ТОЛЬКО валидный JSON-массив, без markdown, без preamble.",
    "    Формат: [{\"type\":\"TASK|DECISION|FOLLOW_UP|RISK|REQUIREMENT\",\"title\":\"...\"}]",
    " 2. Каждый title — короткая повелительная формулировка (до 120 символов),",
    "    на русском. Без буллетов, без двоеточий.",
    " 3. Максимум 8 элементов — приоритезируй главные.",
    " 4. Если ничего конкретного не нашёл — верни пустой массив [].",
    " 5. Никаких general-purpose summaries — только actionable items.",
  ].join("\n");
}

function parseExtracted(text: string): ExtractedAction[] {
  const trimmed = text.trim();
  // Strip ``` fences if провайдер добавил вопреки prompt'у.
  const cleaned = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  let raw: unknown;
  try {
    raw = JSON.parse(cleaned);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: ExtractedAction[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as { type?: unknown; title?: unknown };
    const type =
      obj.type === "TASK" ||
      obj.type === "DECISION" ||
      obj.type === "FOLLOW_UP" ||
      obj.type === "RISK" ||
      obj.type === "REQUIREMENT"
        ? obj.type
        : null;
    const title =
      typeof obj.title === "string" ? obj.title.replace(/\s+/g, " ").trim() : "";
    if (!type || !title) continue;
    out.push({ type, title: title.slice(0, 160) });
    if (out.length >= 8) break;
  }
  return out;
}

// Revalidate user, source and membership both before and after the AI call.
type AccessClient = Pick<AttachmentTx, "user" | "attachment" | "member">;
class ExtractAccessDenied extends Error {}
async function accessibleTranscript(client: AccessClient, attachmentId: string, userId: string) {
  const user = await client.user.findUnique({ where: { id: userId }, select: { bannedAt: true, deletedAt: true } });
  if (!user || user.bannedAt || user.deletedAt) throw new ExtractAccessDenied();
  const attachment = await client.attachment.findUnique({
    where: { id: attachmentId },
    select: {
      id: true, transcript: true, transcriptStatus: true,
      message: { select: {
        id: true, channelId: true, conversationId: true, deletedAt: true, expiresAt: true,
        channel: { select: { id: true, serverId: true, internal: true,
          server: { select: { mode: true, suspendedAt: true } } } },
      } },
    },
  });
  const source = attachment?.message;
  // DM extraction is not supported; do not reveal whether it exists.
  if (!attachment || !source || !source.channelId || source.conversationId || !source.channel ||
      source.deletedAt || (source.expiresAt && source.expiresAt.getTime() <= Date.now()) ||
      source.channel.server.suspendedAt) throw new ExtractAccessDenied();
  const channel = source.channel;
  const member = await client.member.findUnique({
    where: { userId_serverId: { userId, serverId: channel.serverId } }, select: { role: true },
  });
  if (!member || !hasPermission(member.role, "AI_USE") || !hasPermission(member.role, "TASK_CREATE") ||
      (channel.server.mode === "CLIENT" && channel.internal && !hasPermission(member.role, "ROOM_VIEW_INTERNAL"))) {
    throw new ExtractAccessDenied();
  }
  return { attachment, serverId: channel.serverId, channelId: source.channelId, sourceMessageId: source.id };
}

export async function registerAttachmentRoutes(app: FastifyInstance) {
  app.post(
    "/api/attachments/:id/extract-actions",
    { onRequest: [requireJwt] },
    async (req, reply) => {
      reply.header("Cache-Control", "private, no-store");
      const userId = getUserId(req);
      if (!userId) return reply.status(401).send({ error: "Unauthorized" });
      const { id: attachmentId } = req.params as { id: string };
      const notFound = () => reply.status(404).send({ error: "Attachment not found" });
      let source: Awaited<ReturnType<typeof accessibleTranscript>>;
      try {
        source = await accessibleTranscript(db, attachmentId, userId);
      } catch (err) {
        if (err instanceof ExtractAccessDenied) return notFound();
        throw err;
      }
      if (source.attachment.transcriptStatus !== "READY" || !source.attachment.transcript ||
          source.attachment.transcript.trim().length < 20) {
        return reply.status(400).send({ error: "Transcript is not ready or too short" });
      }
      const transcript = source.attachment.transcript;
      let extracted: ExtractedAction[] = [];
      try {
        const result = await chat(
          [{ role: "system", content: buildSystem() },
           { role: "user", content: `Транскрипт:\n${transcript.slice(0, 6000)}` }],
          { temperature: 0.2, maxTokens: 600,
            route: { task: "structured_extract", objective: "quality", sensitivity: "sensitive" } },
        );
        extracted = parseExtracted(result.text);
      } catch (err) {
        if (err instanceof AINotConfiguredError) return reply.status(503).send({ error: "AI provider не сконфигурирован" });
        // Provider errors can contain transcript text, credentials, or URLs.
        req.log.warn({ attachmentId }, "extract-actions chat failed");
        return reply.status(502).send({ error: "AI провайдер недоступен; попробуй позже" });
      }
      let createdActions: Array<ReturnType<typeof serializeActionItem>>;
      try {
        createdActions = await db.$transaction(async tx => {
          // Lock rows before the post-AI check; the message lock also serializes
          // extraction of duplicate types for the same source.
          await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR SHARE`;
          await tx.$queryRaw`SELECT "id" FROM "Server" WHERE "id" = ${source.serverId} FOR SHARE`;
          await tx.$queryRaw`SELECT "id" FROM "Channel" WHERE "id" = ${source.channelId} FOR SHARE`;
          await tx.$queryRaw`SELECT "id" FROM "Member" WHERE "userId" = ${userId} AND "serverId" = ${source.serverId} FOR SHARE`;
          await tx.$queryRaw`SELECT "id" FROM "Message" WHERE "id" = ${source.sourceMessageId} FOR UPDATE`;
          await tx.$queryRaw`SELECT "id" FROM "Attachment" WHERE "id" = ${attachmentId} FOR SHARE`;
          const current = await accessibleTranscript(tx, attachmentId, userId);
          if (current.sourceMessageId !== source.sourceMessageId || current.channelId !== source.channelId ||
              current.serverId !== source.serverId || current.attachment.transcriptStatus !== "READY" ||
              current.attachment.transcript !== transcript) throw new ExtractAccessDenied();
          const created: Array<ReturnType<typeof serializeActionItem>> = [];
          for (const e of extracted) {
            const existing = await tx.actionItem.findUnique({
              where: { sourceMessageId_type: { sourceMessageId: source.sourceMessageId, type: e.type } },
              select: { id: true },
            });
            if (existing) continue;
            const item = await tx.actionItem.create({
              data: {
                title: e.title, type: e.type, priority: defaultActionPriority(e.type),
                serverId: source.serverId, channelId: source.channelId,
                sourceMessageId: source.sourceMessageId, createdByUserId: userId,
                activities: { create: { userId, type: "CREATED", payload: JSON.stringify({
                  source: "voice-extract", attachmentId, type: e.type,
                }) } },
              },
              include: actionItemInclude,
            });
            created.push(serializeActionItem(item));
          }
          return created;
        });
      } catch (err) {
        if (err instanceof ExtractAccessDenied) return notFound();
        throw err;
      }
      for (const action of createdActions) emitActionItemCreated(source.channelId, action);
      return {
        attachmentId, extracted, createdActions,
        note: extracted.length === 0 ? "Конкретных задач/решений из транскрипта не выделено." : null,
      };
    },
  );
}