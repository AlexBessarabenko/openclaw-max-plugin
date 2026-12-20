/**
 * Turn status (streaming.mode "progress"): one MAX message that core's
 * progress compositor keeps up to date while the agent works — status
 * headline, plan, approvals and a rolling tool log — and that is deleted once
 * the final answer landed.
 *
 * Transport only: core owns the text (createChannelProgressDraftCompositor)
 * and lifecycle (createLivePreviewLifecycle). Adapted from
 * aspalagin/openclaw-max src/progress-draft.ts (MIT).
 */
import type { ChannelLogSink } from "openclaw/plugin-sdk/channel-contract";
import {
  buildChannelProgressDraftLine,
  compactChannelProgressDraftLine,
  createChannelProgressDraftCompositor,
  createDraftStreamLoop,
  createLivePreviewLifecycle,
  resolveChannelProgressDraftMaxLineChars,
  resolveChannelStreamingPreviewCommandText,
} from "openclaw/plugin-sdk/channel-outbound";
import type { Bot } from "@maxhub/max-bot-api-client-ts";

export const MAX_PROGRESS_THROTTLE_MS = 1000;
const MAX_PROGRESS_MAX_CHARS = 4000;

type Compositor = ReturnType<typeof createChannelProgressDraftCompositor>;
type CompositorParams = Parameters<typeof createChannelProgressDraftCompositor>[0];
type ProgressEntry = CompositorParams["entry"];
type ProgressEventLineBuilder = NonNullable<CompositorParams["buildProgressEventLine"]>;
type ProgressDraftLine = NonNullable<ReturnType<typeof buildChannelProgressDraftLine>>;
type MaxCompositorParams = CompositorParams & { toolIcons?: boolean };

export type MaxProgressReplyOptions = {
  suppressDefaultToolProgressMessages: true;
  preserveProgressCallbackStartOrder: true;
  onVerboseProgressVisibility?: (isActive: () => boolean) => void;
  onVerboseProgressVisibilityAsync?: (isActive: () => boolean | Promise<boolean>) => void;
  onToolStart: (payload: Parameters<Compositor["pushToolEvent"]>[0]) => Promise<boolean>;
  onItemEvent: (payload: Parameters<Compositor["pushItemEvent"]>[0]) => Promise<boolean>;
  onPlanUpdate: (payload: {
    phase?: string;
    explanation?: string;
    explanationFormat?: "plain";
    steps?: Parameters<Compositor["pushPlanProgress"]>[0];
  }) => Promise<boolean>;
  onApprovalEvent: (payload: Parameters<Compositor["pushApprovalEvent"]>[0]) => Promise<boolean>;
  onAssistantMessageStart: () => Promise<boolean>;
};

export interface MaxProgressDraft {
  readonly replyOptions: MaxProgressReplyOptions;
  readonly messageId: string | undefined;
  deliverFinal(params: { isError: boolean; send: () => Promise<void> }): Promise<void>;
  close(params?: { failed?: boolean }): Promise<void>;
}

export function shapeMaxToolRow(
  line: ProgressDraftLine,
  maxLineChars = resolveChannelProgressDraftMaxLineChars(undefined),
): ProgressDraftLine {
  const parts = [line.icon, line.label].filter(Boolean);
  if (line.detail && line.detail !== line.label && line.detail !== line.status) {
    parts.push(`· ${line.detail}`);
  }
  const label = parts.join(" ");
  const text =
    line.status && line.status !== "completed"
      ? compactChannelProgressDraftLine(label, maxLineChars - Array.from(line.status).length - 2)
      : label;
  return {
    id: line.id,
    kind: line.kind,
    label: text,
    text,
    ...(line.status === undefined ? {} : { status: line.status }),
    toolName: line.toolName,
    prefix: false,
  };
}

function createMaxProgressEventLine(entry: ProgressEntry): ProgressEventLineBuilder {
  const maxLineChars = resolveChannelProgressDraftMaxLineChars(entry);
  const commandText = resolveChannelStreamingPreviewCommandText(entry);
  return (input, options) => {
    const line = buildChannelProgressDraftLine(input, {
      ...options,
      commandText: options?.commandText ?? commandText,
    });
    if (input.event !== "item" || !line || !line.toolName) return line;
    return shapeMaxToolRow(line, maxLineChars);
  };
}

export function createMaxProgressDraft(params: {
  bot: Bot | null;
  chatId: string;
  accountId: string;
  entry: ProgressEntry;
  log?: ChannelLogSink;
  replyToId?: string;
  sendChatId?: number;
  userId?: number;
}): MaxProgressDraft {
  const { bot, chatId, accountId, log } = params;
  let messageId: string | undefined;
  let stopped = false;
  let asyncVisibility: (() => boolean | Promise<boolean>) | undefined;
  let syncVisibility: (() => boolean) | undefined;

  const sendOrEdit = async (text: string): Promise<boolean> => {
    if (!bot) return false;
    const body = text.length > MAX_PROGRESS_MAX_CHARS ? text.slice(0, MAX_PROGRESS_MAX_CHARS) : text;
    if (!messageId) {
      if (lifecycle.finalStarted) return false;
      const extra: Record<string, unknown> = { notify: false };
      if (params.replyToId) extra.link = { type: "reply", mid: params.replyToId };
      const res =
        params.userId != null
          ? await bot.api.sendMessageToUser(params.userId, body, extra as any)
          : await bot.api.sendMessageToChat(params.sendChatId ?? Number(chatId), body, extra as any);
      const mid = (res as any)?.message?.body?.mid ?? (res as any)?.body?.mid ?? (res as any)?.id;
      messageId = mid != null ? String(mid) : undefined;
      return Boolean(messageId);
    }
    await bot.api.editMessage(messageId, { text: body });
    return true;
  };

  const stopOnError = (err: unknown) => {
    stopped = true;
    log?.debug?.(`[${accountId}] MAX progress status failed: ${String(err)}`);
  };

  const loop = createDraftStreamLoop<string>({
    throttleMs: MAX_PROGRESS_THROTTLE_MS,
    coalesceInFlight: true,
    isStopped: () => stopped,
    sendOrEditStreamMessage: sendOrEdit,
    onBackgroundFlushError: stopOnError,
  });

  const stopUpdates = async () => {
    stopped = true;
    loop.stop();
    await loop.waitForInFlight().catch(() => undefined);
  };

  const lifecycle = createLivePreviewLifecycle<void, string>({
    draft: {
      flush: () => loop.flush().catch(stopOnError),
      id: () => messageId,
      discardPending: stopUpdates,
      clear: async () => {
        if (!messageId || !bot) return true;
        await bot.api.deleteMessage(messageId);
        messageId = undefined;
        return true;
      },
    },
    retainOnError: true,
    cleanupUndelivered: true,
    onFinalStarted: () => {
      compositor.markFinalReplyStarted();
      loop.resetPending();
    },
    onFinalDelivered: () => compositor.markFinalReplyDelivered(),
    onCleanupFailure: (err) => {
      log?.warn?.(`[${accountId}] MAX progress status delete failed: ${String(err)}`);
    },
  });

  const compositorParams: MaxCompositorParams = {
    preparedItems: true,
    entry: params.entry,
    mode: "progress",
    active: true,
    seed: `${accountId}:${chatId}`,
    toolIcons: true,
    buildProgressEventLine: createMaxProgressEventLine(params.entry),
    update: async (text, options) => {
      if (stopped) return false;
      loop.update(text);
      if (options.flush) await loop.flush().catch(stopOnError);
      return !stopped;
    },
    deleteCurrent: async () => {
      loop.resetPending();
      await loop.waitForInFlight().catch(() => undefined);
      const current = messageId;
      if (!current || !bot) return;
      messageId = undefined;
      await bot.api.deleteMessage(current).catch((err: unknown) => {
        log?.warn?.(`[${accountId}] MAX progress status delete failed: ${String(err)}`);
      });
    },
  };
  const compositor = createChannelProgressDraftCompositor(compositorParams);

  const ended = () => stopped || lifecycle.finalStarted;
  let pending = Promise.resolve(false);
  const enqueue = (event: () => boolean | Promise<boolean>): Promise<boolean> => {
    if (ended()) return Promise.resolve(false);
    pending = pending.then(async () => {
      if (ended()) return false;
      try {
        return await event();
      } catch (err) {
        stopOnError(err);
        return false;
      }
    });
    return pending;
  };
  const push = (event: () => Promise<boolean>) =>
    enqueue(async () => {
      const active = asyncVisibility ? await asyncVisibility() : syncVisibility?.() ?? false;
      if (active || ended()) return false;
      return event();
    });

  return {
    get messageId() {
      return messageId;
    },
    replyOptions: {
      suppressDefaultToolProgressMessages: true,
      preserveProgressCallbackStartOrder: true,
      onVerboseProgressVisibility: (isActive) => {
        syncVisibility = isActive;
      },
      onVerboseProgressVisibilityAsync: (isActive) => {
        asyncVisibility = isActive;
      },
      onToolStart: (payload) => push(() => compositor.pushToolEvent(payload)),
      onItemEvent: (payload) => push(() => compositor.pushItemEvent(payload)),
      onPlanUpdate: (payload) =>
        payload.phase === "update"
          ? push(() =>
              compositor.pushPlanProgress(payload.steps, {
                explanation: payload.explanation,
                explanationFormat: payload.explanationFormat,
              }),
            )
          : Promise.resolve(false),
      onApprovalEvent: (payload) => push(() => compositor.pushApprovalEvent(payload)),
      onAssistantMessageStart: () =>
        enqueue(() => {
          compositor.beginAssistantMessage();
          return false;
        }),
    },
    deliverFinal: async ({ isError, send }) => {
      await lifecycle.deliver({
        kind: "final",
        payload: undefined,
        isError,
        deliverNormally: async () => {
          await send();
          return { visibleReplySent: true };
        },
      });
    },
    close: async (options) => {
      stopped = true;
      compositor.cancel();
      await lifecycle.cleanup({ failed: options?.failed === true });
      await stopUpdates();
    },
  };
}
