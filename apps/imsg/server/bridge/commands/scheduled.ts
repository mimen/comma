import type { BBScheduledMessage } from "../../bb-types";
import { UnknownSendError } from "../../commands";
import { mapScheduledMessage } from "../../scheduled";
import { scheduledAlreadySent, ScheduledSendNow } from "../../scheduled-send-now";
import { mayHaveSentUnseen, publishScheduled } from "../scheduled-mirror";
import { accept, requireChat, type IMessageContext, type HandlerMap } from "./types";

async function scheduledTarget(ctx: IMessageContext, id: number): Promise<BBScheduledMessage> {
  if (!Number.isInteger(id) || id <= 0) throw new Error("invalid schedule id");
  const listed = await ctx.commands.bb.listScheduledMessages();
  if (!listed.ok) throw new Error(listed.error);
  const scheduled = listed.value.find((item) => Number(item.id) === id);
  if (!scheduled) throw new Error("scheduled message not found");
  if (!ctx.writer.siblingGuids(requireChat(ctx)).includes(scheduled.payload.chatGuid)) {
    throw new Error("scheduled message is not in this conversation");
  }
  return scheduled;
}

/**
 * BlueBubbles has already done it, so a list that could not be refreshed does not put the outcome in doubt: called
 * unknown, a saved Send later came back to the composer and went out twice. The mirror retries the refresh.
 */
async function publishAfterEffect(ctx: IMessageContext, label: string): Promise<void> {
  try {
    await publishScheduled(ctx.commands.bb, ctx.writer.deps.ingest);
  } catch (error) {
    console.error(`comma bridge scheduled: ${label}, but the list was not refreshed: ${String(error)}`);
    ctx.commands.scheduledChanged();
  }
}

/** Refuses to send or move a message that may have gone out before Convex could look for its copy, and tells Convex about it. */
function requireSeen(ctx: IMessageContext, target: BBScheduledMessage): void {
  if (!mayHaveSentUnseen(ctx.commands.bb, target)) return;
  ctx.commands.scheduledChanged();
  throw new Error("This may have gone out. Check the conversation before sending it again.");
}

async function scheduledResult(ctx: IMessageContext, raw: BBScheduledMessage) {
  await publishAfterEffect(ctx, "Scheduled message saved");
  return mapScheduledMessage(raw, ctx.writer.conversation(raw.payload.chatGuid, ctx.commands.names)?.displayName ?? raw.payload.chatGuid);
}

export const scheduledHandlers = {
  schedule: { execute: async (ctx, payload) => {
    const result = await ctx.commands.schedule({ ...payload, chatGuid: requireChat(ctx) });
    if (!result.ok) throw result.unknown ? new UnknownSendError(result.error) : new Error(result.error);
    return { kind: "schedule", scheduled: await scheduledResult(ctx, result.value) };
  } },
  editScheduled: { execute: async (ctx, payload) => {
    const target = await scheduledTarget(ctx, payload.bbId);
    if (scheduledAlreadySent(target)) throw new Error("scheduled message was already sent");
    requireSeen(ctx, target);
    const result = await ctx.commands.schedule({ ...payload, chatGuid: target.payload.chatGuid }, payload.bbId);
    if (!result.ok) throw result.unknown ? new UnknownSendError(result.error) : new Error(result.error);
    return { kind: "editScheduled", scheduled: await scheduledResult(ctx, result.value) };
  } },
  cancelScheduled: { execute: async (ctx, payload) => {
    const target = await scheduledTarget(ctx, payload.bbId);
    if (scheduledAlreadySent(target)) throw new Error("scheduled message was already sent");
    accept(await ctx.commands.cancelScheduled(payload.bbId));
    await publishAfterEffect(ctx, "Scheduled message cancelled");
    return { kind: "cancelScheduled", ok: true };
  } },
  sendScheduledNow: { execute: async (ctx, payload) => {
    requireSeen(ctx, await scheduledTarget(ctx, payload.bbId));
    try {
      accept(await new ScheduledSendNow(ctx.commands.bb).send(payload.bbId));
    } catch (error) {
      // The list then shows whether BlueBubbles took it.
      if (error instanceof UnknownSendError) ctx.commands.scheduledChanged();
      throw error;
    }
    await publishAfterEffect(ctx, "Scheduled message sent now");
    return { kind: "sendScheduledNow", ok: true };
  } },
} satisfies Partial<HandlerMap>;
