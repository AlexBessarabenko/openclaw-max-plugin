import { buildChannelProgressDraftLine, compactChannelProgressDraftLine, createChannelProgressDraftCompositor, createDraftStreamLoop, createLivePreviewLifecycle, resolveChannelProgressDraftMaxLineChars, resolveChannelStreamingPreviewCommandText, } from "openclaw/plugin-sdk/channel-outbound";
export const MAX_PROGRESS_THROTTLE_MS = 1000;
const MAX_PROGRESS_MAX_CHARS = 4000;
export function shapeMaxToolRow(line, maxLineChars = resolveChannelProgressDraftMaxLineChars(undefined)) {
    const parts = [line.icon, line.label].filter(Boolean);
    if (line.detail && line.detail !== line.label && line.detail !== line.status) {
        parts.push(`· ${line.detail}`);
    }
    const label = parts.join(" ");
    const text = line.status && line.status !== "completed"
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
function createMaxProgressEventLine(entry) {
    const maxLineChars = resolveChannelProgressDraftMaxLineChars(entry);
    const commandText = resolveChannelStreamingPreviewCommandText(entry);
    return (input, options) => {
        const line = buildChannelProgressDraftLine(input, {
            ...options,
            commandText: options?.commandText ?? commandText,
        });
        if (input.event !== "item" || !line || !line.toolName)
            return line;
        return shapeMaxToolRow(line, maxLineChars);
    };
}
export function createMaxProgressDraft(params) {
    const { bot, chatId, accountId, log } = params;
    let messageId;
    let stopped = false;
    let asyncVisibility;
    let syncVisibility;
    const sendOrEdit = async (text) => {
        if (!bot)
            return false;
        const body = text.length > MAX_PROGRESS_MAX_CHARS ? text.slice(0, MAX_PROGRESS_MAX_CHARS) : text;
        if (!messageId) {
            if (lifecycle.finalStarted)
                return false;
            const extra = { notify: false };
            if (params.replyToId)
                extra.link = { type: "reply", mid: params.replyToId };
            const res = params.userId != null
                ? await bot.api.sendMessageToUser(params.userId, body, extra)
                : await bot.api.sendMessageToChat(params.sendChatId ?? Number(chatId), body, extra);
            const mid = res?.message?.body?.mid ?? res?.body?.mid ?? res?.id;
            messageId = mid != null ? String(mid) : undefined;
            return Boolean(messageId);
        }
        await bot.api.editMessage(messageId, { text: body });
        return true;
    };
    const stopOnError = (err) => {
        stopped = true;
        log?.debug?.(`[${accountId}] MAX progress status failed: ${String(err)}`);
    };
    const loop = createDraftStreamLoop({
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
    const lifecycle = createLivePreviewLifecycle({
        draft: {
            flush: () => loop.flush().catch(stopOnError),
            id: () => messageId,
            discardPending: stopUpdates,
            clear: async () => {
                if (!messageId || !bot)
                    return true;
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
    const compositorParams = {
        preparedItems: true,
        entry: params.entry,
        mode: "progress",
        active: true,
        seed: `${accountId}:${chatId}`,
        toolIcons: true,
        buildProgressEventLine: createMaxProgressEventLine(params.entry),
        update: async (text, options) => {
            if (stopped)
                return false;
            loop.update(text);
            if (options.flush)
                await loop.flush().catch(stopOnError);
            return !stopped;
        },
        deleteCurrent: async () => {
            loop.resetPending();
            await loop.waitForInFlight().catch(() => undefined);
            const current = messageId;
            if (!current || !bot)
                return;
            messageId = undefined;
            await bot.api.deleteMessage(current).catch((err) => {
                log?.warn?.(`[${accountId}] MAX progress status delete failed: ${String(err)}`);
            });
        },
    };
    const compositor = createChannelProgressDraftCompositor(compositorParams);
    const ended = () => stopped || lifecycle.finalStarted;
    let pending = Promise.resolve(false);
    const enqueue = (event) => {
        if (ended())
            return Promise.resolve(false);
        pending = pending.then(async () => {
            if (ended())
                return false;
            try {
                return await event();
            }
            catch (err) {
                stopOnError(err);
                return false;
            }
        });
        return pending;
    };
    const push = (event) => enqueue(async () => {
        const active = asyncVisibility ? await asyncVisibility() : syncVisibility?.() ?? false;
        if (active || ended())
            return false;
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
            onPlanUpdate: (payload) => payload.phase === "update"
                ? push(() => compositor.pushPlanProgress(payload.steps, {
                    explanation: payload.explanation,
                    explanationFormat: payload.explanationFormat,
                }))
                : Promise.resolve(false),
            onApprovalEvent: (payload) => push(() => compositor.pushApprovalEvent(payload)),
            onAssistantMessageStart: () => enqueue(() => {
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
//# sourceMappingURL=progress-draft.js.map