import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import type { ChannelMessagingAdapter } from "openclaw/plugin-sdk/core";
import { Bot } from "@maxhub/max-bot-api-client-ts";
import { type FetchLike } from "./src/api.js";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
export declare const MAX_CHANNEL_ID = "max";
export declare const DEFAULT_ACCOUNT_ID = "default";
/** MAX Bot API v2 base URL (platform-api.max.ru is deprecated since 2026-07-19). */
export declare const DEFAULT_API_BASE_URL = "https://platform-api2.max.ru";
export type ResolvedMaxMarkdownConfig = {
    tables?: "off" | "bullets" | "code" | "block";
};
export type ResolvedAccount = {
    accountId: string | null;
    token: string;
    tokenSource: "config" | "secret" | "file" | "env" | "none";
    enabled: boolean;
    configured: boolean;
    allowFrom: string[];
    dmPolicy: string | undefined;
    groupPolicy?: string;
    groupAllowFrom?: Array<string | number>;
    groups?: Record<string, any>;
    requireMention?: boolean;
    webhookUrl: string | undefined;
    webhookSecret: string | undefined;
    transport: "polling" | "webhook";
    webhookPath: string;
    apiBaseUrl: string;
    httpProxy: string | undefined;
    /** channels.max.commands — bot command menu (PATCH /me/commands at startup). */
    commands?: unknown;
    actions?: Record<string, boolean>;
    markdown?: ResolvedMaxMarkdownConfig;
    mediaMaxMb?: number;
    maxEventAgeMinutes?: number;
    markSeen?: boolean;
    logInboundPreview?: boolean;
    notify?: boolean;
    disableLinkPreview?: boolean;
    streaming?: boolean | Record<string, unknown>;
    eventNotifications?: {
        ownerUserId?: number | string;
        events?: string[];
        types?: string[];
        chats?: Array<string | number>;
    };
};
export declare function listMaxAccountIds(cfg: OpenClawConfig): string[];
export declare function resolveAccount(cfg: OpenClawConfig, accountId?: string | null): ResolvedAccount;
export declare function formatMaxOutboundText(text: string, markdown?: ResolvedMaxMarkdownConfig, bot?: Bot | null): string;
/** Strip routing prefixes ("max:", "max:group:") from a delivery target. */
export declare function stripMaxTarget(target: string): string;
/**
 * Normalize a delivery target: "max:123", "max:group:-45", "chat:123" → bare chat id;
 * "user:123" / "max:user:123" → "user:123" (kind prefix preserved — a user id is
 * NOT a chat id: sending it via chat_id fails with 404).
 */
export declare function normalizeMaxTarget(raw: string): string;
export declare function sendMaxMessage(bot: Bot, to: string, text: string, extra?: Record<string, unknown>): Promise<any>;
/**
 * Raw-structure send for attachment-only messages (stickers, contacts,
 * locations). Unlike `sendMaxMessage`, the text field is omitted entirely
 * when empty — MAX rejects sticker-only sends that carry an empty `text`.
 * These attachment kinds reference existing server-side objects (no fresh
 * upload), so the attachment.not.ready retry of `sendMaxMessage` is not
 * needed here.
 */
export declare function sendMaxBody(bot: Bot, to: string, body: {
    text?: string;
    attachments?: Array<Record<string, unknown>>;
    link?: {
        type: "reply" | "forward";
        mid: string;
    };
    format?: "markdown" | "html";
    notify?: boolean;
    disable_link_preview?: boolean;
}): Promise<string>;
/**
 * Target adapter for the `message` tool and `openclaw message send --channel max`.
 *
 * Without it the core's async target resolver has no channel-specific
 * `looksLikeId`, so `max:<chat_id>` is rejected as "Unknown target". This matters
 * for harnesses that deliver *every* visible reply through the message tool
 * (e.g. `deliveryDefaults.sourceVisibleReplies = "message_tool"`): inbound
 * messages are processed, but the agent ends with "visible channel turn
 * dispatched with no queued reply payloads" and the user never gets an answer.
 *
 * Note: for direct chats the bare delivery target is the **dialog chat id**
 * (positive, differs from the user id). To address a user by their MAX user id
 * directly, use the explicit `user:<id>` form (sent via sendMessageToUser).
 */
export declare const maxMessaging: ChannelMessagingAdapter;
type MaxUploadType = "image" | "video" | "audio" | "file";
export declare function resolveMaxUploadType(filename?: string, contentType?: string): MaxUploadType;
/**
 * Upload media through the raw uploads endpoint instead of the SDK helpers:
 * max-bot-api 0.2.5 drops the upload token on the Buffer path and never reads
 * it back from the multipart response. The token arrives either in the
 * getUploadUrl response (range-upload flow: video/audio/file) or in the upload
 * response JSON ("photos" map for image uploads, "token" otherwise).
 */
export declare function rawUploadMaxMedia(bot: Bot, type: MaxUploadType, data: Buffer, filename: string): Promise<{
    type: MaxUploadType;
    payload: Record<string, unknown>;
}>;
/**
 * Resolve one media source (remote URL or local path) into a wire attachment.
 * Remote image URLs ride by URL (attachment payload.url) — MAX fetches the
 * link server-side, no upload round trip; the host is screened the same way
 * the download path is (private/loopback hosts are refused). Everything else
 * (non-image URLs, local files) goes through the SSRF-guarded
 * download + upload flow.
 */
export declare function resolveMaxMediaAttachment(bot: Bot, mediaUrl: string, params: {
    mediaReadFile?: (filePath: string) => Promise<Buffer>;
    mediaLocalRoots?: readonly string[];
}): Promise<Record<string, unknown>>;
export declare function sendMaxMedia(bot: Bot, params: {
    to: string;
    text?: string;
    mediaUrl: string;
    mediaReadFile?: (filePath: string) => Promise<Buffer>;
    mediaLocalRoots?: readonly string[];
    extra?: Record<string, unknown>;
}): Promise<string>;
/** MAX renders albums of up to 12 photo/video attachments in one message. */
export declare const MAX_ALBUM_SIZE = 12;
/**
 * Group outbound media into as few messages as MAX allows: images and videos
 * form albums of up to 12, audio/files always go one per message. Grouping is
 * decided by the upload type resolved from the filename/extension.
 */
export declare function groupMaxMediaUrls(mediaUrls: string[]): string[][];
/**
 * Send several media as few messages as MAX allows (albums of up to 12
 * images/videos; audio/files one per message). The caption rides on the first
 * message only. Returns the message id of each sent message.
 */
export declare function sendMaxMediaGroup(bot: Bot, params: {
    to: string;
    text?: string;
    mediaUrls: string[];
    mediaReadFile?: (filePath: string) => Promise<Buffer>;
    mediaLocalRoots?: readonly string[];
    extra?: Record<string, unknown>;
}): Promise<string[]>;
/**
 * Startup warning for the permissive group posture: with groupPolicy=open and
 * no groupAllowFrom the bot answers everyone in every group it is added to.
 */
export declare function resolveGroupPolicyWarning(section: any): string | null;
/** Scoped fetch for direct calls outside bot init (probes, attachment downloads). */
export declare function getMaxFetch(accountId?: string): FetchLike;
/**
 * Pairing approval notice, sent after `openclaw pairing approve` (with
 * --notify). The pairing id is a MAX user id — the reply goes through
 * sendMessageToUser (the bare user id is not a chat id).
 */
export declare function sendMaxPairingApproval(bot: Bot, id: string): Promise<void>;
/** Masked token preview for diagnostics: first/last 4 chars, never the secret. */
export declare function maskMaxToken(token: string): string | null;
/**
 * Per-message send options: `channelData.maxNotify` / `maxDisableLinkPreview`
 * override the channel config defaults (`channels.max.notify` /
 * `disableLinkPreview`). Unset fields are omitted — the MAX server default
 * (notify on, link preview on) applies.
 */
export declare function resolveMaxSendOptions(cfg: OpenClawConfig, channelData?: unknown): {
    notify?: boolean;
    disable_link_preview?: boolean;
};
/**
 * Convert a portable `presentation` payload into the one MAX payload shape
 * used by every outbound funnel: the full block set renders to MAX markdown
 * (title/tone line, context, dividers, monospace tables/charts), buttons and
 * select options become `channelData.maxInlineKeyboard` rows carrying private
 * callback envelopes (see src/presentation.ts). Called by the core via
 * `outbound.renderPresentation` after the presentation was adapted to
 * `presentationCapabilities`.
 */
export declare function canonicalizeMaxPresentationPayload(payload: ReplyPayload): ReplyPayload;
type InboundUpdateHandler = (update: any, token: string, accountId?: string) => Promise<void>;
export declare function setMaxUpdateHandler(handler: InboundUpdateHandler): void;
/** Registered by index.ts: starts the webhook queue consumer from the account task context. */
export declare function setMaxWebhookConsumerStarter(fn: ((accountId: string) => void) | null): void;
/**
 * Run `run` detached from any inherited gateway root-work admission context.
 *
 * The gateway may invoke channel startup inside a short-lived "root work"
 * admission (e.g. the restart-startup handshake). Long-lived work started from
 * there — the polling loop, post-ACK webhook processing — keeps that
 * AsyncLocalStorage context, and once the admission is released every
 * downstream dispatch is rejected with GatewayDrainingError. The admission
 * state lives in a process-wide singleton; exiting the ALS store makes the
 * work independent of the caller's admission lifetime.
 */
export declare function runOutsideInheritedRootWork<T>(run: () => T): T;
type MaxProbe = {
    ok: boolean;
    error?: string;
    bot?: {
        username?: string;
        name?: string;
    };
};
export declare const maxPlugin: import("openclaw/plugin-sdk/channel-core").ChannelPlugin<ResolvedAccount, MaxProbe, unknown, 1>;
export declare function initializeBot(token: string, apiBaseUrl?: string, httpProxy?: string, opts?: {
    accountId?: string;
    markdown?: ResolvedMaxMarkdownConfig;
}): Bot;
export declare function getBot(accountId?: string): Bot | null;
export declare function resetMaxBotInstancesForTests(): void;
/**
 * Outbound sends also run outside the gateway lifecycle (e.g. the
 * `openclaw message send` CLI loads the plugin in-process), where
 * `initializeBot` was never called. Fall back to a send-only client built
 * from the configured token; `Bot` only starts polling on `.startPolling()`.
 */
export declare function ensureBotForOutbound(cfg: OpenClawConfig, accountId?: string): Bot;
/** Update types long polling asks for. */
export declare const MAX_POLL_UPDATE_TYPES: readonly ["message_created", "message_callback", "message_edited", "message_removed", "comment_created", "comment_edited", "comment_removed", "bot_started", "bot_stopped", "bot_added", "bot_removed", "dialog_cleared", "dialog_removed", "chat_title_changed", "user_added", "user_removed", "dialog_muted", "dialog_unmuted"];
/** Webhook additionally receives admin permission changes (webhook only per MAX schema). */
export declare const MAX_WEBHOOK_UPDATE_TYPES: readonly ["message_created", "message_callback", "message_edited", "message_removed", "comment_created", "comment_edited", "comment_removed", "bot_started", "bot_stopped", "bot_added", "bot_removed", "dialog_cleared", "dialog_removed", "chat_title_changed", "user_added", "user_removed", "dialog_muted", "dialog_unmuted", "bot_admin_permissions_changed"];
/**
 * Subscribe the account's webhook URL (POST /subscriptions). Shared by
 * startup and the watchdog re-subscribe path.
 */
export declare function subscribeMaxWebhook(account: ResolvedAccount): Promise<void>;
/**
 * Register the bot command menu (PATCH /me/commands, schema BotCommandsPatch:
 * ≤32 commands, name 1..64 chars, description ≤128). Invalid entries are
 * dropped with a warning; over-128 descriptions are truncated.
 */
export declare function registerMaxBotCommands(params: {
    commands: unknown;
    apiBaseUrl: string;
    token: string;
    accountId?: string;
    fetchImpl?: FetchLike;
    log?: {
        info?: (msg: string) => void;
        warn?: (msg: string) => void;
    };
}): Promise<number>;
/**
 * MAX drops a webhook subscription after ~8h of failed deliveries. In webhook
 * mode, re-check every 12 minutes and re-create ours when it is gone; in
 * polling mode the watchdog is never started. Returns a stop function.
 */
export declare function startMaxWebhookWatchdog(params: {
    account: ResolvedAccount;
    log?: {
        info?: (msg: string) => void;
        warn?: (msg: string) => void;
    };
    intervalMs?: number;
}): () => void;
/**
 * Long-polling loop with a persistent marker (at-least-once delivery).
 *
 * The SDK's own Polling advances its marker in memory before processing; a
 * gateway restart then loses or replays updates inside the server retention
 * window. Here the marker (plus the tail of the dedup list) is persisted only
 * AFTER the whole batch has been handed to the inbound handler. A crash
 * mid-batch replays at most one batch; the persisted dedup ids make the
 * replay a no-op. A failed update is retried up to two more times with a
 * short backoff (500ms, 1000ms); if it still fails the batch stops, the
 * marker is NOT advanced and the batch is redelivered by the next poll.
 * Already handled updates are absorbed by the dedup filter.
 */
export declare function runPollingLoop(params: {
    bot: Bot;
    accountId: string;
    token: string;
    handler: InboundUpdateHandler;
    signal?: AbortSignal;
    log?: {
        info?: (msg: string) => void;
        warn?: (msg: string) => void;
        error?: (msg: string) => void;
    };
}): Promise<void>;
export {};
//# sourceMappingURL=channel.d.ts.map