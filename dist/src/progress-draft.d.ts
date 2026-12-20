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
import { buildChannelProgressDraftLine, createChannelProgressDraftCompositor } from "openclaw/plugin-sdk/channel-outbound";
import type { Bot } from "@maxhub/max-bot-api-client-ts";
export declare const MAX_PROGRESS_THROTTLE_MS = 1000;
type Compositor = ReturnType<typeof createChannelProgressDraftCompositor>;
type CompositorParams = Parameters<typeof createChannelProgressDraftCompositor>[0];
type ProgressEntry = CompositorParams["entry"];
type ProgressDraftLine = NonNullable<ReturnType<typeof buildChannelProgressDraftLine>>;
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
    deliverFinal(params: {
        isError: boolean;
        send: () => Promise<void>;
    }): Promise<void>;
    close(params?: {
        failed?: boolean;
    }): Promise<void>;
}
export declare function shapeMaxToolRow(line: ProgressDraftLine, maxLineChars?: number): ProgressDraftLine;
export declare function createMaxProgressDraft(params: {
    bot: Bot | null;
    chatId: string;
    accountId: string;
    entry: ProgressEntry;
    log?: ChannelLogSink;
    replyToId?: string;
    sendChatId?: number;
    userId?: number;
}): MaxProgressDraft;
export {};
//# sourceMappingURL=progress-draft.d.ts.map