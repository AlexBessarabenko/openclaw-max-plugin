/**
 * MAX channel message actions adapter — plugin-owned actions on the shared
 * `message` tool: send (HTML, share cards, forwards, comments, pin), edit,
 * delete, pin/unpin, sticker, sendAttachment (location/contact/share/forward),
 * read (history, chat info, members/admins, pins, comments) and owner-only
 * chat administration with preview/maxConfirm.
 *
 * Moderation/read actions are scoped by group policy; members/admins and chat
 * management require the trusted owner flag from OpenClaw.
 */
import { createHash, createHmac } from "node:crypto";
import { jsonResult } from "openclaw/plugin-sdk/agent-runtime";
import { readStringParam } from "openclaw/plugin-sdk/param-readers";
import { MAX_CHANNEL_ID, DEFAULT_ACCOUNT_ID, ensureBotForOutbound, getMaxFetch, normalizeMaxTarget, resolveAccount, resolveMaxSendOptions, sendMaxBody, sendMaxMessage, } from "../channel.js";
import { maxApiRequest } from "./api.js";
import { assertMaxCommentPost, deleteMaxComment, editMaxComment, getMaxComment, listMaxComments, sendMaxComment, } from "./comments.js";
import { toMaxMarkdown, resolveMaxTableMode } from "./format.js";
import { toInlineKeyboardAttachment, parseInlineKeyboardInput } from "./keyboards.js";
import { getLastStickerCode } from "./stickers.js";
import { groupChatAdmission } from "./chat-policy.js";
// ---------------------------------------------------------------------------
// Scoping / gates
// ---------------------------------------------------------------------------
const messageChatCache = new Map();
const MESSAGE_CHAT_CACHE_MAX = 1000;
export function resetActionChatCachesForTest() {
    messageChatCache.clear();
}
/** channels.max.actions.<name>: false disables; true/default enables; admin is opt-in. */
export function maxActionEnabled(account, action) {
    const actions = account.actions;
    const value = actions?.[action];
    if (action === "admin")
        return value === true;
    if (typeof value === "boolean")
        return value;
    return true;
}
function assertActionEnabled(account, action) {
    if (!maxActionEnabled(account, action)) {
        throw new Error(`MAX action "${action}" is disabled by channels.max.actions`);
    }
}
function accountIdOf(ctx) {
    return ctx.accountId ?? DEFAULT_ACCOUNT_ID;
}
function apiContext(cfg, accountId, account) {
    return {
        fetchImpl: getMaxFetch(accountId),
        apiBaseUrl: account.apiBaseUrl,
        baseUrl: account.apiBaseUrl,
        token: account.token,
        disableLinkPreview: account.disableLinkPreview,
    };
}
function formatTextForAccount(text, account, format) {
    if (format === "html")
        return text;
    return toMaxMarkdown(text, { tableMode: resolveMaxTableMode({ markdown: account.markdown }) });
}
function assertChatIdAdmitted(cfg, chatId, action, accountId = DEFAULT_ACCOUNT_ID) {
    if (chatId >= 0)
        return;
    const admission = groupChatAdmission(cfg, chatId, accountId);
    if (!admission.admitted) {
        throw new Error(`${action}: chat ${chatId} is not admitted by the channels.max group policy (${admission.reason})`);
    }
}
function assertActionTargetAdmitted(cfg, rawTo, action, accountId = DEFAULT_ACCOUNT_ID) {
    const t = normalizeMaxTarget(rawTo);
    if (/^user:/i.test(t))
        return;
    const chatId = Number(t);
    if (!Number.isFinite(chatId))
        return;
    assertChatIdAdmitted(cfg, chatId, action, accountId);
}
async function resolveMessageChat(cfg, accountId, account, messageId, bot) {
    void cfg;
    void accountId;
    void account;
    const cached = messageChatCache.get(messageId);
    if (cached)
        return cached;
    if (!bot?.api?.getMessage)
        throw new Error("MAX getMessage is unavailable");
    const msg = await bot.api.getMessage(messageId);
    const info = {
        chatId: typeof msg?.recipient?.chat_id === "number" ? msg.recipient.chat_id : null,
        chatType: typeof msg?.recipient?.chat_type === "string" ? msg.recipient.chat_type : null,
        senderUserId: msg?.sender?.user_id != null ? Number(msg.sender.user_id) : null,
    };
    if (messageChatCache.size >= MESSAGE_CHAT_CACHE_MAX) {
        messageChatCache.delete(messageChatCache.keys().next().value);
    }
    messageChatCache.set(messageId, info);
    return info;
}
async function assertMessageActionAdmitted(cfg, accountId, account, messageId, action, owner = false, bot) {
    let info;
    try {
        info = await resolveMessageChat(cfg, accountId, account, messageId, bot);
    }
    catch (err) {
        throw new Error(`${action}: cannot resolve the chat of message ${messageId}; refusing to run (fail-closed): ${err?.message ?? err}`);
    }
    if (info.chatType === "dialog")
        return info;
    if (info.chatType === "chat" || info.chatType === "channel") {
        if (info.chatId == null) {
            throw new Error(`${action}: message ${messageId} is in a ${info.chatType} without a resolvable chat id; refusing to run (fail-closed)`);
        }
        if (!owner)
            assertChatIdAdmitted(cfg, info.chatId, action, accountId);
        return info;
    }
    if (info.chatId == null)
        throw new Error(`${action}: message ${messageId} has no resolvable chat; refusing to run (fail-closed)`);
    if (!owner)
        assertChatIdAdmitted(cfg, info.chatId, action, accountId);
    return info;
}
function stripTargetPrefix(value) {
    if (!value)
        return value;
    return value.startsWith(`${MAX_CHANNEL_ID}:`) ? value.slice(MAX_CHANNEL_ID.length + 1) : value;
}
const MESSAGE_ACTION_PLACEHOLDER = "__message_action__";
const BASE_ACTIONS = ["send", "edit", "delete", "pin", "unpin", "sticker", "sendAttachment"];
const READ_ACTIONS = ["read", "list-pins", "channel-info", "member-info", "role-info", "permissions"];
const ADMIN_ACTIONS = ["channel-edit", "kick", "role-add", "role-remove"];
function maxConfigured(cfg) {
    const account = resolveAccount(cfg, undefined);
    return account.enabled && Boolean(account.token);
}
function resolveStickerCode(rawStickerId, fallbackChat) {
    const id = Array.isArray(rawStickerId)
        ? String(rawStickerId[0] ?? "").trim()
        : typeof rawStickerId === "string"
            ? rawStickerId.trim()
            : "";
    if (id)
        return id;
    const last = getLastStickerCode(fallbackChat) ?? getLastStickerCode();
    return last ?? undefined;
}
function parseLocation(params) {
    const latParam = params.latitude != null ? Number(params.latitude) : NaN;
    const lngParam = params.longitude != null ? Number(params.longitude) : NaN;
    if (Number.isFinite(latParam) && Number.isFinite(lngParam))
        return { latitude: latParam, longitude: lngParam };
    const locationStr = readStringParam(params, "location");
    if (!locationStr)
        return null;
    const m = locationStr.match(/(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)/);
    if (!m)
        return null;
    const latitude = parseFloat(m[1]);
    const longitude = parseFloat(m[2]);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude))
        return null;
    return { latitude, longitude };
}
function resolveChatId(rawTo, action) {
    const t = normalizeMaxTarget(rawTo);
    if (/^user:/i.test(t))
        throw new Error(`${action}: pass the chat id (user:<id> targets are not chats)`);
    const chatId = Number(t);
    if (!Number.isFinite(chatId))
        throw new Error(`${action}: invalid chat target "${rawTo}"`);
    return chatId;
}
function readTarget(params, required = true) {
    const raw = readStringParam(params, "to") ??
        readStringParam(params, "target", { required: required }) ??
        readStringParam(params, "chatId");
    return raw ? stripTargetPrefix(raw) : undefined;
}
function readThreadId(params) {
    const t = readStringParam(params, "threadId");
    return t && t.trim() ? t.trim() : undefined;
}
function isOwner(ctx) {
    return ctx.senderIsOwner === true;
}
function canUseAdmin(ctx, account) {
    return isOwner(ctx) && maxActionEnabled(account, "admin");
}
// ---------------------------------------------------------------------------
// Share / forward / keyboard helpers
// ---------------------------------------------------------------------------
function parseShareAttachment(params, account) {
    const rawUrl = readStringParam(params, "maxShareUrl") ?? (params.type === "share" ? readStringParam(params, "url") : undefined);
    if (rawUrl == null)
        return undefined;
    let url;
    try {
        url = new URL(rawUrl);
    }
    catch {
        throw new Error("maxShareUrl must be a valid http(s) URL");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new Error("maxShareUrl must be an http(s) URL");
    if (url.username || url.password)
        throw new Error("maxShareUrl must not contain credentials");
    const explicitFormat = readStringParam(params, "maxFormat");
    if (interactiveParamsPresent(params)) {
        throw new Error("MAX share cannot be combined with a presentation or keyboard");
    }
    void account;
    return { type: "share", payload: { url: url.href } };
}
function interactiveParamsPresent(params) {
    return params.presentation != null || params.maxButtons != null || params.maxInlineKeyboard != null;
}
function parseForwardLink(params) {
    const raw = params.maxForward;
    if (raw == null)
        return undefined;
    let obj = raw;
    if (typeof raw === "string") {
        try {
            obj = JSON.parse(raw);
        }
        catch {
            throw new Error("maxForward must be {fromChatId, messageId}");
        }
    }
    const chatId = Number(obj?.fromChatId ?? obj?.chatId);
    const mid = typeof (obj?.messageId ?? obj?.mid) === "string" ? String(obj.messageId ?? obj.mid) : "";
    if (!Number.isFinite(chatId) || !mid)
        throw new Error("maxForward must be {fromChatId, messageId}");
    return { chatId, mid };
}
function parseButtonsAttachment(params) {
    if (!("maxButtons" in params))
        return undefined;
    if (params.maxButtons == null || (Array.isArray(params.maxButtons) && params.maxButtons.length === 0)) {
        return null; // explicit empty keyboard → clear
    }
    const rows = parseInlineKeyboardInput(params.maxButtons);
    return toInlineKeyboardAttachment(rows);
}
function deliveryPinRequested(params) {
    const delivery = params.delivery && typeof params.delivery === "object" ? params.delivery : undefined;
    const pin = params.pin ?? delivery?.pin;
    if (pin == null)
        return undefined;
    if (typeof pin === "boolean")
        return { enabled: pin };
    if (typeof pin === "object") {
        const p = pin;
        return {
            enabled: p.enabled !== false,
            ...(typeof p.notify === "boolean" ? { notify: p.notify } : {}),
            ...(p.required === true ? { required: true } : {}),
        };
    }
    if (pin === "true")
        return { enabled: true };
    return undefined;
}
async function pinMessageApi(bot, chatId, messageId, notify) {
    try {
        await bot.api.pinMessage(chatId, messageId, notify !== undefined ? { notify } : undefined);
    }
    catch (err) {
        throw new Error(`MAX pin failed in chat ${chatId}: ${err?.message ?? err} ` +
            `(the bot needs permission to pin messages in this chat)`);
    }
}
// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------
export const maxMessageActions = {
    describeMessageTool: ({ cfg, accountId, senderIsOwner }) => {
        if (!maxConfigured(cfg))
            return null;
        const account = resolveAccount(cfg, accountId ?? undefined);
        const reads = maxActionEnabled(account, "read") ? READ_ACTIONS.filter((name) => maxActionEnabled(account, name)) : [];
        const admin = senderIsOwner !== false && account.enabled && Boolean(account.token) && maxActionEnabled(account, "admin") ? [...ADMIN_ACTIONS] : [];
        const actions = [...BASE_ACTIONS, ...reads, ...admin].filter((name) => maxActionEnabled(account, name));
        return {
            actions: actions,
            schema: [
                {
                    visibility: "all-configured",
                    properties: {
                        maxShareUrl: { type: "string", description: "MAX link preview URL (public http/https)" },
                        maxForward: { type: "object", description: "MAX native forward {fromChatId, messageId}" },
                        maxFormat: { type: "string", enum: ["markdown", "html"], description: "MAX message format" },
                        maxButtons: { type: "array", description: "Inline keyboard rows for MAX" },
                        threadId: { type: "string", description: "MAX comments: mid of the channel post" },
                        maxConfirm: { type: "string", description: "Owner-admin confirmation token from a preview" },
                        maxView: { type: "string", enum: ["chat", "members", "admins", "permissions", "pins"], description: "MAX read view" },
                        maxTitle: { type: "string", description: "New chat title (channel-edit)" },
                        maxDescription: { type: "string", description: "New chat description (channel-edit)" },
                        permissions: { type: "array", items: { type: "string" }, description: "Admin permissions (role-add)" },
                        userId: { type: ["integer", "string"], description: "MAX user id (kick/role-add/role-remove)" },
                        block: { type: "boolean", description: "Block user on kick" },
                    },
                },
            ],
            capabilities: maxActionEnabled(account, "pin") ? ["presentation", "delivery-pin"] : ["presentation"],
        };
    },
    supportsAction: ({ action }) => [...BASE_ACTIONS, ...READ_ACTIONS, ...ADMIN_ACTIONS].includes(action),
    prepareSendPayload: ({ payload, ctx, to }) => {
        const accountId = accountIdOf(ctx ?? {});
        const cfg = ctx?.cfg;
        if (cfg) {
            const account = resolveAccount(cfg, accountId);
            assertActionEnabled(account, "send");
            if (to)
                assertActionTargetAdmitted(cfg, to, "send", accountId);
            if (payload?.delivery?.pin != null) {
                const p = typeof payload.delivery.pin === "boolean" ? { enabled: payload.delivery.pin } : payload.delivery.pin;
                if (p?.enabled && !maxActionEnabled(account, "pin")) {
                    if (p.required)
                        throw new Error('MAX action "pin" is disabled by channels.max.actions');
                }
            }
        }
        return payload;
    },
    messageActionTargetAliases: {
        edit: { aliases: ["messageId"] },
        delete: { aliases: ["messageId"] },
        read: { aliases: ["messageId", "threadId"] },
    },
    extractToolSend: ({ args }) => {
        let to = typeof args.target === "string" ? args.target : typeof args.to === "string" ? args.to : undefined;
        if (!to) {
            to =
                typeof args.messageId === "string" || typeof args.threadId === "string" || typeof args.chatId === "string"
                    ? MESSAGE_ACTION_PLACEHOLDER
                    : undefined;
        }
        if (!to)
            return null;
        to = stripTargetPrefix(to);
        const accountId = typeof args.accountId === "string" ? args.accountId.trim() : undefined;
        const threadId = typeof args.threadId === "string" ? args.threadId : undefined;
        return { to, accountId, ...(threadId ? { threadId } : {}) };
    },
    handleAction: async (ctx) => {
        const { action, params, cfg } = ctx;
        const accountId = accountIdOf(ctx);
        const account = resolveAccount(cfg, accountId);
        if (!account.token)
            throw new Error("MAX bot token not configured");
        const bot = ensureBotForOutbound(cfg, accountId);
        const api = apiContext(cfg, accountId, account);
        const owner = isOwner(ctx);
        const threadId = readThreadId(params);
        // ---------------- send ----------------
        if (action === "send") {
            assertActionEnabled(account, "send");
            const to = readTarget(params);
            if (!to)
                throw new Error("send: target is required");
            const text = readStringParam(params, "message") ?? readStringParam(params, "text") ?? "";
            const replyTo = readStringParam(params, "replyTo") ?? readStringParam(params, "replyToId");
            const format = readStringParam(params, "maxFormat") === "html" ? "html" : "markdown";
            const share = parseShareAttachment(params, account);
            const forward = parseForwardLink(params);
            const buttons = parseButtonsAttachment(params);
            const pinReq = deliveryPinRequested(params);
            const opts = resolveMaxSendOptions(cfg, params.channelData);
            if (params.silent === true)
                opts.notify = false;
            if (threadId) {
                // Comments: text only under the channel post.
                const chatId = resolveChatId(to, "send");
                if (!owner)
                    assertChatIdAdmitted(cfg, chatId, "send", accountId);
                if (share || forward || params.media || params.mediaUrl || buttons) {
                    throw new Error("MAX comments support text only");
                }
                await assertMaxCommentPost(api, String(chatId), threadId);
                const mid = await sendMaxComment(api, threadId, text, {
                    format,
                    replyTo: replyTo && replyTo !== threadId ? replyTo : undefined,
                });
                return jsonResult({ ok: true, to, messageId: mid, comment: true, postId: threadId });
            }
            if (forward) {
                for (const name of ["read", "forward", "send", "sendAttachment"])
                    assertActionEnabled(account, name);
                if (!owner) {
                    const targetChat = resolveChatId(to, "send");
                    if (targetChat !== forward.chatId)
                        throw new Error("MAX cross-chat forwards require the owner");
                }
                if (share || buttons || (text && text.trim()) || params.media || params.mediaUrl) {
                    throw new Error("MAX forward does not support text, media, buttons or share");
                }
                assertActionTargetAdmitted(cfg, to, "sendAttachment", accountId);
                const mid = await sendMaxBody(bot, to, {
                    link: { type: "forward", mid: forward.mid },
                    ...(opts.notify !== undefined ? { notify: opts.notify } : {}),
                });
                return jsonResult({ ok: true, to, messageId: mid, forwarded: true });
            }
            // Owner/admin check for cross-chat actions.
            assertActionTargetAdmitted(cfg, to, "send", accountId);
            if (share) {
                const mid = await sendMaxBody(bot, to, {
                    text: text ? formatTextForAccount(text, account, format) : undefined,
                    attachments: [share],
                    ...(format ? { format: format === "html" ? "html" : "markdown" } : {}),
                    ...(opts.notify !== undefined ? { notify: opts.notify } : {}),
                    ...(opts.disable_link_preview !== undefined ? { disable_link_preview: opts.disable_link_preview } : {}),
                    ...(replyTo ? { link: { type: "reply", mid: replyTo } } : {}),
                });
                return jsonResult({ ok: true, to, messageId: mid, share: true });
            }
            const attachments = [];
            if (buttons)
                attachments.push(buttons);
            const stickerIdParam = readStringParam(params, "stickerId");
            if (stickerIdParam) {
                assertActionEnabled(account, "sticker");
                if (share || forward || text.trim() || params.media || params.mediaUrl || buttons) {
                    throw new Error("MAX sticker send cannot be combined with text, media, buttons or share");
                }
                const messageId = await sendMaxBody(bot, to, {
                    attachments: [{ type: "sticker", payload: { code: stickerIdParam } }],
                    ...(opts.notify !== undefined ? { notify: opts.notify } : {}),
                    ...(replyTo ? { link: { type: "reply", mid: replyTo } } : {}),
                });
                return jsonResult({ ok: true, to, stickerCode: stickerIdParam, messageId });
            }
            const mediaUrls = [
                ...(typeof params.media === "string" ? [params.media] : Array.isArray(params.media) ? params.media : []),
                ...(typeof params.mediaUrl === "string" ? [params.mediaUrl] : []),
            ].filter((u) => typeof u === "string" && u.trim().length > 0);
            const extra = {
                format,
                ...opts,
                ...(attachments.length > 0 ? { attachments } : {}),
                ...(replyTo ? { link: { type: "reply", mid: replyTo } } : {}),
            };
            let messageId;
            if (mediaUrls.length > 0) {
                const { sendMaxMediaGroup } = await import("../channel.js");
                const ids = await sendMaxMediaGroup(bot, {
                    to,
                    text: text ? formatTextForAccount(text, account, format) : "",
                    mediaUrls,
                    mediaReadFile: ctx.mediaReadFile,
                    mediaLocalRoots: ctx.mediaLocalRoots,
                    extra,
                });
                messageId = ids[ids.length - 1] ?? "";
            }
            else {
                const formatted = text ? formatTextForAccount(text, account, format) : "";
                if (!formatted && attachments.length === 0)
                    throw new Error("send: message or media is required");
                const sent = await sendMaxMessage(bot, to, formatted, {
                    ...extra,
                    format: format === "html" ? "html" : "markdown",
                });
                messageId = extractMidAny(sent);
            }
            if (pinReq?.enabled) {
                assertActionEnabled(account, "pin");
                const chatId = resolveChatId(to, "pin");
                await pinMessageApi(bot, chatId, messageId, pinReq.notify);
            }
            return jsonResult({ ok: true, to, messageId });
        }
        // ---------------- edit ----------------
        if (action === "edit") {
            assertActionEnabled(account, "edit");
            const messageId = readStringParam(params, "messageId", { required: true });
            const text = readStringParam(params, "message", { allowEmpty: true }) ?? readStringParam(params, "text", { allowEmpty: true }) ?? "";
            const format = readStringParam(params, "maxFormat") === "html" ? "html" : "markdown";
            const buttons = parseButtonsAttachment(params);
            if (threadId) {
                const chatId = resolveChatId(readTarget(params, false) ?? "", "edit");
                if (!owner)
                    assertChatIdAdmitted(cfg, chatId, "edit", accountId);
                await editMaxComment(api, threadId, messageId, text, format);
                return jsonResult({ ok: true, messageId, comment: true });
            }
            await assertMessageActionAdmitted(cfg, accountId, account, messageId, "edit", owner, bot);
            try {
                const body = { text: formatTextForAccount(text, account, format), format };
                const rawMedia = typeof params.media === "string" ? params.media : typeof params.mediaUrl === "string" ? params.mediaUrl : undefined;
                if (rawMedia !== undefined) {
                    const { resolveMaxMediaAttachment } = await import("../channel.js");
                    const attachment = await resolveMaxMediaAttachment(bot, rawMedia, {
                        mediaReadFile: ctx.mediaReadFile,
                        mediaLocalRoots: ctx.mediaLocalRoots,
                    });
                    body.attachments = buttons === null ? [attachment] : buttons ? [attachment, buttons] : [attachment];
                }
                else if (buttons !== undefined) {
                    body.attachments = buttons ? [buttons] : [];
                }
                await bot.api.editMessage(messageId, body);
            }
            catch (err) {
                throw new Error(`MAX edit failed for ${messageId}: ${err?.message ?? err} ` +
                    `(edit limits: 7 days in dialogs; no time limit with an inline keyboard ` +
                    `or in groups/channels; at most 2 edits/sec per chat)`);
            }
            return jsonResult({ ok: true, messageId });
        }
        // ---------------- delete ----------------
        if (action === "delete") {
            assertActionEnabled(account, "delete");
            const messageId = readStringParam(params, "messageId", { required: true });
            if (threadId) {
                const chatId = resolveChatId(readTarget(params, false) ?? "", "delete");
                if (!owner)
                    assertChatIdAdmitted(cfg, chatId, "delete", accountId);
                await deleteMaxComment(api, threadId, messageId);
                return jsonResult({ ok: true, messageId, comment: true });
            }
            await assertMessageActionAdmitted(cfg, accountId, account, messageId, "delete", owner, bot);
            try {
                await bot.api.deleteMessage(messageId);
            }
            catch (err) {
                throw new Error(`MAX delete failed for ${messageId}: ${err?.message ?? err} ` +
                    `(delete has no time limit for the bot's own messages; ` +
                    `at most 2 deletes/sec per chat)`);
            }
            return jsonResult({ ok: true, messageId });
        }
        // ---------------- pin / unpin ----------------
        if (action === "pin" || action === "unpin") {
            assertActionEnabled(account, action);
            const to = readTarget(params);
            const normalized = normalizeMaxTarget(to);
            const numericTarget = Number(normalized);
            const isDialogTarget = /^user:/i.test(normalized) || (Number.isFinite(numericTarget) && numericTarget > 0);
            if (isDialogTarget) {
                return jsonResult(action === "pin"
                    ? { to, pinned: false, reason: "pins are not supported in direct chats" }
                    : { to, unpinned: false, reason: "pins are not supported in direct chats" });
            }
            const chatId = resolveChatId(to, action);
            if (!owner)
                assertChatIdAdmitted(cfg, chatId, action, accountId);
            if (action === "pin") {
                const messageId = readStringParam(params, "messageId", { required: true });
                const rawNotify = params.notify;
                const notify = rawNotify === undefined || rawNotify === null ? undefined : rawNotify === true || rawNotify === "true";
                await pinMessageApi(bot, chatId, messageId, notify);
                return jsonResult({ ok: true, to, messageId });
            }
            try {
                await bot.api.unpinMessage(chatId);
            }
            catch (err) {
                throw new Error(`MAX unpin failed in chat ${chatId}: ${err?.message ?? err} ` +
                    `(the bot needs permission to pin messages in this chat)`);
            }
            return jsonResult({ ok: true, to });
        }
        // ---------------- sticker ----------------
        if (action === "sticker") {
            assertActionEnabled(account, "sticker");
            const to = readTarget(params);
            const replyTo = readStringParam(params, "replyTo");
            const stickerCode = resolveStickerCode(params.stickerId, normalizeMaxTarget(to));
            assertActionTargetAdmitted(cfg, to, action, accountId);
            if (!stickerCode) {
                throw new Error("stickerId is required: pass a sticker code, or receive a sticker in this chat first (only stickers the bot has seen can be resent)");
            }
            const messageId = await sendMaxBody(bot, to, {
                attachments: [{ type: "sticker", payload: { code: stickerCode } }],
                ...(replyTo ? { link: { type: "reply", mid: replyTo } } : {}),
            });
            return jsonResult({ ok: true, to, stickerCode, messageId });
        }
        // ---------------- sendAttachment ----------------
        if (action === "sendAttachment") {
            assertActionEnabled(account, "sendAttachment");
            const to = readTarget(params);
            const replyTo = readStringParam(params, "replyTo");
            const caption = readStringParam(params, "message") ?? readStringParam(params, "caption") ?? "";
            const attachType = readStringParam(params, "type") ?? readStringParam(params, "attachmentType") ?? "";
            const format = readStringParam(params, "maxFormat") === "html" ? "html" : "markdown";
            const share = parseShareAttachment(params, account);
            const forward = parseForwardLink(params);
            assertActionTargetAdmitted(cfg, to, action, accountId);
            if (forward) {
                for (const name of ["read", "forward", "send", "sendAttachment"])
                    assertActionEnabled(account, name);
                if (!owner) {
                    const targetChat = resolveChatId(to, "sendAttachment");
                    if (targetChat !== forward.chatId)
                        throw new Error("MAX cross-chat forwards require the owner");
                }
                if (share || (caption && caption.trim()))
                    throw new Error("MAX forward does not support text or share");
                const messageId = await sendMaxBody(bot, to, { link: { type: "forward", mid: forward.mid } });
                return jsonResult({ ok: true, to, messageId, forwarded: true });
            }
            if (share) {
                const messageId = await sendMaxBody(bot, to, {
                    text: caption ? formatTextForAccount(caption, account, format) : undefined,
                    attachments: [share],
                    ...(caption ? { format } : {}),
                    ...(replyTo ? { link: { type: "reply", mid: replyTo } } : {}),
                });
                return jsonResult({ ok: true, to, messageId, share: true });
            }
            const location = parseLocation(params);
            if (attachType === "location" || location) {
                if (!location)
                    throw new Error("Invalid location: provide latitude/longitude or location='LAT,LNG'");
                const messageId = await sendMaxBody(bot, to, {
                    text: caption || undefined,
                    attachments: [{ type: "location", latitude: location.latitude, longitude: location.longitude }],
                    ...(replyTo ? { link: { type: "reply", mid: replyTo } } : {}),
                });
                return jsonResult({ ok: true, to, latitude: location.latitude, longitude: location.longitude, messageId });
            }
            const contactName = readStringParam(params, "contactName") ?? readStringParam(params, "name");
            if (attachType === "contact" || contactName) {
                const contactId = params.contactId != null ? Number(params.contactId) : NaN;
                const vcfPhone = readStringParam(params, "vcfPhone") ?? readStringParam(params, "phone");
                const payload = {};
                if (Number.isFinite(contactId)) {
                    payload.max_info = { user_id: contactId };
                }
                else {
                    const name = contactName ?? "Unknown";
                    const vcfParts = ["BEGIN:VCARD", "VERSION:3.0", `FN:${name}`];
                    if (vcfPhone)
                        vcfParts.push(`TEL:${vcfPhone}`);
                    vcfParts.push("END:VCARD");
                    const vcf = vcfParts.join("\n");
                    payload.vcf_info = vcf;
                    payload.hash = createHmac("sha256", account.token).update(vcf).digest("hex");
                }
                const messageId = await sendMaxBody(bot, to, {
                    attachments: [{ type: "contact", payload }],
                    ...(replyTo ? { link: { type: "reply", mid: replyTo } } : {}),
                });
                return jsonResult({ ok: true, to, messageId });
            }
            throw new Error("sendAttachment: unknown type. Use type='location', type='contact', maxShareUrl or maxForward");
        }
        // ---------------- read / channel-info / member-info / role-info / permissions / list-pins ----------------
        if (READ_ACTIONS.includes(action)) {
            assertActionEnabled(account, "read");
            assertActionEnabled(account, action);
            const to = readTarget(params, false);
            const messageId = readStringParam(params, "messageId");
            const viewParam = readStringParam(params, "maxView");
            const view = action === "list-pins"
                ? "pins"
                : action === "channel-info"
                    ? "chat"
                    : action === "member-info"
                        ? "members"
                        : action === "role-info" || action === "permissions"
                            ? "permissions"
                            : viewParam;
            if (threadId) {
                const chatId = resolveChatId(to ?? "", "read");
                if (!owner)
                    assertChatIdAdmitted(cfg, chatId, "read", accountId);
                await assertMaxCommentPost(api, String(chatId), threadId);
                if (messageId) {
                    return jsonResult({ ok: true, comment: await getMaxComment(api, threadId, messageId) });
                }
                const limit = Math.min(100, Math.max(1, Number(params.limit ?? 20) || 20));
                const messages = await listMaxComments(api, threadId, { count: limit });
                return jsonResult({ ok: true, postId: threadId, count: messages.length, comments: messages });
            }
            const chatId = to != null ? resolveChatId(to, "read") : messageId ? (await assertMessageActionAdmitted(cfg, accountId, account, messageId, "read", owner, bot)).chatId : null;
            if (chatId == null)
                throw new Error("MAX read requires a chat target or messageId");
            if (!owner)
                assertChatIdAdmitted(cfg, chatId, "read", accountId);
            if (messageId && !view) {
                const msg = await maxApiRequest({ ...api, method: "GET", path: `/messages/${encodeURIComponent(messageId)}` });
                return jsonResult({ ok: true, message: msg });
            }
            if (view === "chat") {
                const chat = await maxApiRequest({ ...api, method: "GET", path: `/chats/${chatId}` });
                return jsonResult({ ok: true, chat });
            }
            if (view === "pins") {
                const pins = await maxApiRequest({ ...api, method: "GET", path: `/chats/${chatId}/pin`, attempts: 1 }).catch((err) => {
                    if (err?.status === 400 || err?.status === 404)
                        return { message: null };
                    throw err;
                });
                return jsonResult({ ok: true, chatId, pins });
            }
            if (view === "permissions") {
                const membership = await maxApiRequest({ ...api, method: "GET", path: `/chats/${chatId}/members/me`, attempts: 1 });
                return jsonResult({ ok: true, chatId, permissions: membership });
            }
            if (view === "members" || view === "admins") {
                if (!owner)
                    throw new Error("MAX members/admins lists are available only to the owner");
                const limit = Math.min(100, Math.max(1, Number(params.limit ?? 20) || 20));
                const query = { count: limit };
                if (params.pageToken ?? params.marker)
                    query.marker = Number(params.pageToken ?? params.marker);
                if (params.userId != null)
                    query.user_ids = String(params.userId);
                if (Array.isArray(params.maxUserIds))
                    query.user_ids = params.maxUserIds.map(String).join(",");
                const res = await maxApiRequest({
                    ...api,
                    method: "GET",
                    path: view === "admins" ? `/chats/${chatId}/members/admins` : `/chats/${chatId}/members`,
                    query,
                });
                return jsonResult({ ok: true, chatId, view, result: res });
            }
            // History: GET /messages?chat_id&count&from/to
            const limit = Math.min(100, Math.max(1, Number(params.limit ?? 20) || 20));
            const query = { chat_id: chatId, count: limit };
            if (params.after != null)
                query.from = Number(params.after);
            if (params.before != null)
                query.to = Number(params.before);
            if (params.since != null)
                query.from = Number(params.since);
            if (params.until != null)
                query.to = Number(params.until);
            const res = await maxApiRequest({ ...api, method: "GET", path: "/messages", query });
            return jsonResult({ ok: true, chatId, history: res });
        }
        // ---------------- owner-only chat administration (preview + maxConfirm) ----------------
        if (ADMIN_ACTIONS.includes(action)) {
            assertActionEnabled(account, "admin");
            if (!maxActionEnabled(account, "admin"))
                throw new Error("MAX admin actions are disabled (channels.max.actions.admin=true required)");
            if (!owner)
                throw new Error("MAX admin actions require the owner");
            const to = readTarget(params);
            const chatId = resolveChatId(to, action);
            assertChatIdAdmitted(cfg, chatId, action, accountId);
            const userId = params.userId != null ? Number(params.userId) : NaN;
            if (action === "kick" || action === "role-add" || action === "role-remove") {
                if (!Number.isFinite(userId) || userId <= 0)
                    throw new Error(`${action}: userId is required`);
            }
            if (action === "role-add") {
                if (!Array.isArray(params.permissions) || params.permissions.length === 0) {
                    throw new Error("role-add: permissions array is required");
                }
            }
            const op = { action, chatId, ...(Number.isFinite(userId) ? { userId } : {}), ...(params.maxTitle != null ? { title: String(params.maxTitle) } : {}), ...(params.maxDescription != null ? { description: String(params.maxDescription) } : {}), ...(Array.isArray(params.permissions) ? { permissions: params.permissions.map(String) } : {}), ...(params.block != null ? { block: params.block === true || params.block === "true" } : {}) };
            const confirm = createHash("sha256").update(JSON.stringify({ accountId, ...op })).digest("hex").slice(0, 16);
            const requested = readStringParam(params, "maxConfirm");
            if (requested !== confirm) {
                return jsonResult({ applied: false, preview: { ...op, accountId }, maxConfirm: confirm, note: "повторите вызов с тем же набором параметров и maxConfirm после подтверждения владельцем" });
            }
            let result;
            if (action === "channel-edit") {
                if (op.title == null && op.description == null)
                    throw new Error("channel-edit: maxTitle or maxDescription is required");
                result = await maxApiRequest({
                    ...api,
                    method: "PATCH",
                    path: `/chats/${chatId}`,
                    body: { ...(op.title != null ? { title: op.title } : {}), ...(op.description != null ? { description: op.description } : {}) },
                });
            }
            else if (action === "kick") {
                result = await maxApiRequest({
                    ...api,
                    method: "DELETE",
                    path: `/chats/${chatId}/members`,
                    query: { user_id: userId, ...(op.block !== undefined ? { block: Boolean(op.block) } : {}) },
                });
            }
            else if (action === "role-add") {
                result = await maxApiRequest({
                    ...api,
                    method: "POST",
                    path: `/chats/${chatId}/members/admins`,
                    body: { admins: [{ user_id: userId, permissions: op.permissions }] },
                });
            }
            else if (action === "role-remove") {
                result = await maxApiRequest({
                    ...api,
                    method: "DELETE",
                    path: `/chats/${chatId}/members/admins/${userId}`,
                });
            }
            return jsonResult({ applied: true, ...op, result });
        }
        throw new Error(`Action ${action} is not supported for provider max.`);
    },
};
function extractMidAny(sent) {
    const mid = sent?.message?.body?.mid ?? sent?.body?.mid ?? sent?.id ?? sent;
    return mid != null ? String(mid) : String(Date.now());
}
//# sourceMappingURL=actions.js.map