import { randomUUID } from "node:crypto";
import type { Attachment } from "@prisma/client";
import { db } from "./db.js";
import {
  AttachmentStorageError,
  AttachmentValidationError,
  kickoffTranscription,
  processAttachment,
  unlinkNewAttachmentFiles,
  type AttachmentInput,
  type ProcessedAttachment,
} from "./attachments.js";

export type AttachmentTx = Omit<typeof db, "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends">;

export class AttachmentPermissionError extends Error {}

export class AttachmentBatchError extends Error {
  constructor(public readonly statusCode: 400 | 403 | 500, message: string) { super(message); }
}

/** Stage files before publishing any message. DB rows commit together. */
export async function createMessageWithAttachments<T extends { id: string }>(
  inputs: AttachmentInput[],
  context: { channelId?: string | null; conversationId?: string | null },
  createMessage: (tx: AttachmentTx, id: string) => Promise<T>,
  reportFailure: (stage: string) => void,
  finalize?: (tx: AttachmentTx) => Promise<void>,
): Promise<{ message: T; attachments: Attachment[] }> {
  const messageId = randomUUID();
  const urls: string[] = [];
  const staged: ProcessedAttachment[] = [];
  const cleanStaged = async () => {
    try { await unlinkNewAttachmentFiles(urls); }
    catch {
      reportFailure("file_cleanup");
      throw new AttachmentBatchError(500, "Не все временные файлы удалось очистить.");
    }
  };
  try {
    for (let i = 0; i < inputs.length; i++) {
      const proc = await processAttachment(inputs[i], messageId, i);
      urls.push(proc.url);
      if (proc.thumbnailUrl) urls.push(proc.thumbnailUrl);
      staged.push(proc);
    }
  } catch (error) {
    if (error instanceof AttachmentStorageError && error.cleanupFailed) reportFailure("partial_write_cleanup");
    await cleanStaged();
    if (error instanceof AttachmentValidationError) {
      throw new AttachmentBatchError(400, "Не удалось обработать вложение. Проверьте тип и размер файла.");
    }
    throw new AttachmentBatchError(500, "Не удалось сохранить вложения. Попробуйте позже.");
  }

  let result: { message: T; attachments: Attachment[] };
  let bodyFailed = false;
  try {
    result = await db.$transaction(async (tx) => {
      try {
        const message = await createMessage(tx, messageId);
        const rows: Attachment[] = [];
        for (const proc of staged) {
          rows.push(await tx.attachment.create({ data: {
            messageId, filename: proc.filename, mimeType: proc.mimeType, size: proc.size,
            url: proc.url, width: proc.width, height: proc.height,
            thumbnailUrl: proc.thumbnailUrl, position: proc.position,
            waveformPeaks: proc.waveformPeaks ?? undefined,
          } }));
        }
        if (finalize) await finalize(tx);
        return { message, attachments: rows };
      } catch (error) {
        // The callback did not return; no COMMIT is requested for this transaction.
        bodyFailed = true;
        throw error;
      }
    });
  } catch (error) {
    // A dropped connection after the callback can leave COMMIT ambiguous. A
    // single read is not a commit barrier: keep files without querying/deleting.
    if (!bodyFailed) {
      reportFailure("commit_unknown");
      throw new AttachmentBatchError(500, "Не удалось подтвердить отправку. Проверьте чат перед повтором.");
    }
    await cleanStaged();
    if (error instanceof AttachmentPermissionError) throw new AttachmentBatchError(403, "Доступ изменился. Обновите страницу.");
    throw new AttachmentBatchError(500, "Не удалось сохранить сообщение. Попробуйте позже.");
  }
  // External transcription begins only after all rows are committed.
  for (let i = 0; i < result.attachments.length; i++) {
    const proc = staged[i];
    kickoffTranscription(result.attachments[i].id, proc.audioBuffer, proc.mimeType, proc.filename, context);
  }
  return result;
}
