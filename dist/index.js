import { timingSafeEqual } from "node:crypto";
import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { registerPluginHttpRoute } from "openclaw/plugin-sdk/webhook-ingress";
import { createTypingCallbacks } from "openclaw/plugin-sdk/channel-outbound";
import { getBot, getMaxFetch, maxPlugin, normalizeMaxTarget, setMaxUpdateHandler, setMaxWebhookConsumerStarter, resolveGroupPolicyWarning, resolveMaxSendOptions, sendMaxMedia, resolveMaxUploadType, resolveAccount, listMaxAccountIds, formatMaxOutboundText, DEFAULT_ACCOUNT_ID, MAX_CHANNEL_ID, } from "./channel.js";
import { maxApiRequest } from "./src/api.js";
import { openMaxUpdateJournal, maxUpdateKey } from "./src/update-journal.js";
import { MaxWebhookQueue, isMaxGatewayDrainingError } from "./src/consumers.js";
import { sendMaxComment } from "./src/comments.js";
import { recentMaxDialogs, upsertMaxChat, markMaxChatRemoved } from "./src/chat-registry.js";
import { safeMaxMediaFilename } from "./src/media-temp.js";
import { createMaxProgressDraft } from "./src/progress-draft.js";
import { getAgentScopedMediaLocalRoots } from "openclaw/plugin-sdk/media-runtime";
import { resolvePayloadKeyboardButtons, toInlineKeyboardAttachment, } from "./src/keyboards.js";
import { downloadRemoteMedia, MAX_ATTACHMENT_BYTES, MAX_INBOUND_ATTACHMENTS, } from "./src/media-access.js";
import { createMaxSendFileTool } from "./src/send-file-tool.js";
import { isDuplicate, unmarkDuplicate } from "./src/dedup.js";
import { acquireChatSendSlot } from "./src/send-limiter.js";
import { decodeMaxPresentationCallback } from "./src/presentation.js";
import { resolveMaxRuntimeControlCallback } from "./src/runtime-controls.js";
import { rememberStickerCode } from "./src/stickers.js";
import { groupChatAdmission } from "./src/chat-policy.js";
import { resolveDmGroupAccessWithLists } from "openclaw/plugin-sdk/channel-policy";
import { createChannelPairingController } from "openclaw/plugin-sdk/channel-pairing";
/** MAX caps message text at 4000 chars. */
const MAX_TEXT_LIMIT = 4000;
function chunkText(text, limit) {
    const chunks = [];
    for (let i = 0; i < text.length; i += limit) {
        chunks.push(text.slice(i, i + limit));
    }
    return chunks.length > 0 ? chunks : [""];
}
/**
 * Mids of our own streaming-draft messages. MAX echoes the bot's edits back as
 * message_edited updates; without this filter every draft edit would re-enter
 * the inbound pipeline and loop the agent.
 */
const ownDraftMids = new Set();
const OWN_DRAFT_MIDS_LIMIT = 1000;
function noteOwnDraftMid(mid) {
    if (!mid)
        return;
    if (ownDraftMids.size >= OWN_DRAFT_MIDS_LIMIT)
        ownDraftMids.clear();
    ownDraftMids.add(mid);
}
/** Normalize a raw MAX update (webhook or polling) into inbound facts. */
function extractInboundFacts(update, accountId = DEFAULT_ACCOUNT_ID) {
    const type = update?.update_type;
    if ((type === "message_created" || type === "message_edited" || type === "comment_created") && update.message) {
        const isEdit = type === "message_edited";
        const isComment = type === "comment_created";
        const m = update.message;
        const sender = m.sender ?? {};
        const recipient = m.recipient ?? {};
        const body = m.body ?? {};
        const chatId = recipient.chat_id ?? m.chat_id ?? update.chat_id;
        const senderId = sender.user_id ?? m.sender_id;
        if (chatId == null || senderId == null)
            return null;
        const rawMid = body.mid ?? m.id;
        // Our own streaming-draft edits echo back as message_edited — drop them
        // (a non-bot sender with a known draft mid is still our own edit).
        if (isEdit && rawMid != null && ownDraftMids.has(String(rawMid)))
            return null;
        const senderName = sender.name ||
            [sender.first_name, sender.last_name].filter(Boolean).join(" ") ||
            "Unknown";
        // Forwards with visible attribution carry the content in link.message (body
        // is empty); hidden-attribution forwards and replies keep content in body.
        const link = m.link ?? undefined;
        const linkBody = link?.message ?? {};
        let text = body.text ?? m.text ?? "";
        let attachments = m.attachments ?? body.attachments ?? undefined;
        const markup = Array.isArray(body.markup) ? body.markup : undefined;
        const linkSenderName = link
            ? link.sender?.name ||
                [link.sender?.first_name, link.sender?.last_name].filter(Boolean).join(" ")
            : "";
        const replyToSender = link?.type === "reply"
            ? { replyToSenderId: link.sender?.user_id != null ? String(link.sender.user_id) : undefined,
                replyToSenderIsBot: Boolean(link.sender?.is_bot) }
            : {};
        if (link?.type === "forward") {
            if (!text && linkBody.text)
                text = linkBody.text;
            if (!attachments && linkBody.attachments)
                attachments = linkBody.attachments;
            const marker = linkSenderName ? `[Forwarded from ${linkSenderName}]` : "[Forwarded]";
            text = text ? `${marker}\n${text}` : marker;
        }
        else if (link?.type === "reply") {
            const quote = typeof linkBody.text === "string"
                ? linkBody.text.replace(/\s+/g, " ").trim()
                : "";
            const clipped = quote.length > 200 ? `${quote.slice(0, 199)}…` : quote;
            const marker = clipped
                ? `[Reply to ${linkSenderName || "unknown"}: "${clipped}"]`
                : `[Reply to ${linkSenderName || "unknown"}]`;
            text = text ? `${marker}\n${text}` : marker;
        }
        if (isEdit) {
            // The event carries the full new text (no refetch needed). The unique
            // suffix keeps the edit from being swallowed by mid dedup.
            const editedTs = m.timestamp ?? update.timestamp ?? Date.now();
            return {
                accountId,
                messageId: `${rawMid ?? `${chatId}:${body.seq ?? editedTs}`}_edited_${editedTs}`,
                text: text ? `[Edited]\n${text}` : "[Edited]",
                senderId: String(senderId),
                senderName,
                senderIsBot: Boolean(sender.is_bot),
                chatId: String(chatId),
                isGroup: (recipient.chat_type ?? m.chat_type ?? "dialog") !== "dialog",
                timestamp: m.timestamp ?? update.timestamp,
                attachments,
                markup,
                ...replyToSender,
            };
        }
        const mid = body.mid ?? m.id ?? `${chatId}:${body.seq ?? m.timestamp ?? Date.now()}`;
        const postId = isComment && recipient.post_id != null ? String(recipient.post_id) : undefined;
        return {
            accountId,
            messageId: isComment ? `comment:${mid}` : String(mid),
            text,
            senderId: String(senderId),
            senderName,
            senderIsBot: Boolean(sender.is_bot),
            chatId: String(chatId),
            isGroup: isComment ? false : (recipient.chat_type ?? m.chat_type ?? "dialog") !== "dialog",
            timestamp: m.timestamp,
            attachments: isComment ? undefined : attachments,
            markup,
            ...(postId ? { commentPostId: postId, commentId: String(mid) } : {}),
            ...replyToSender,
        };
    }
    // "Начать" button pressed in a dialog; payload carries the deep-link parameter
    if (type === "bot_started") {
        const user = update.user ?? {};
        const chatId = update.chat_id ?? user.user_id;
        if (chatId == null || user.user_id == null)
            return null;
        const payload = typeof update.payload === "string" && update.payload ? ` ${update.payload}` : "";
        return {
            accountId,
            messageId: `bot_started:${chatId}:${update.timestamp ?? Date.now()}`,
            text: `/start${payload}`,
            senderId: String(user.user_id),
            senderName: user.name || [user.first_name, user.last_name].filter(Boolean).join(" ") || "Unknown",
            senderIsBot: false,
            chatId: String(chatId),
            isGroup: false,
            timestamp: update.timestamp,
        };
    }
    // Inline keyboard button press: synthesize a regular inbound message from the
    // callback payload (donor `processCallback` pattern). The button label is not
    // echoed by MAX — agents receive the payload, so button payloads should be
    // self-describing (plain strings become payload=text in the send path). The
    // text of the message the button was attached to usually is echoed, so it is
    // quoted after the payload to give the agent the context of the press.
    if (type === "message_callback") {
        const cb = update.callback;
        if (!cb?.user?.user_id || !cb.callback_id)
            return null;
        const payload = typeof cb.payload === "string" ? cb.payload : "";
        if (!payload.trim())
            return null;
        const user = cb.user;
        const msgChatId = update.message?.recipient?.chat_id ?? update.message?.chat_id ?? update.chat_id;
        const chatId = msgChatId ?? user.user_id;
        const sourceText = typeof update.message?.body?.text === "string"
            ? update.message.body.text.replace(/\s+/g, " ").trim()
            : "";
        const clipped = sourceText.length > 200 ? `${sourceText.slice(0, 199)}…` : sourceText;
        // Presentation envelopes (mxcb1:) reach the agent labelled, never as a
        // slash command; approval/question envelopes are intercepted in
        // handleUpdate and resolved through the gateway runtimes instead.
        const envelope = decodeMaxPresentationCallback(payload);
        const displayPayload = envelope?.kind === "callback" ? `callback_data: ${envelope.value}` : payload;
        const text = clipped ? `${displayPayload}\n[Button on: "${clipped}"]` : displayPayload;
        return {
            accountId,
            messageId: `callback:${cb.callback_id}`,
            text,
            senderId: String(user.user_id),
            senderName: user.name || [user.first_name, user.last_name].filter(Boolean).join(" ") || "Unknown",
            senderIsBot: Boolean(user.is_bot),
            chatId: String(chatId),
            replyTarget: msgChatId != null ? undefined : `max:user:${user.user_id}`,
            isGroup: (update.message?.recipient?.chat_type ?? "dialog") !== "dialog",
            timestamp: cb.timestamp,
            callbackId: cb.callback_id,
            callbackPayload: payload,
            callbackSourceText: sourceText || undefined,
        };
    }
    return null;
}
function attachmentContentType(att) {
    if (att?.type === "image")
        return "image/jpeg";
    if (att?.type === "video")
        return "video/mp4";
    if (att?.type === "file") {
        return att?.payload?.filename?.endsWith(".pdf") ? "application/pdf" : "application/octet-stream";
    }
    return "application/octet-stream";
}
/** Attachment URLs live on MAX infrastructure and accept the bot/file token. */
function attachmentNeedsAuth(url) {
    try {
        const host = new URL(url).hostname;
        return /(^|\.)max\.ru$/.test(host) || /(^|\.)oneme\.ru$/.test(host);
    }
    catch {
        return false;
    }
}
async function downloadAttachment(url, token, maxBytes = MAX_ATTACHMENT_BYTES, accountId = DEFAULT_ACCOUNT_ID) {
    const headers = token && attachmentNeedsAuth(url) ? { Authorization: `Bearer ${token}` } : undefined;
    // SSRF-guarded; the size limit is enforced before/while buffering.
    const { buffer } = await downloadRemoteMedia({
        url,
        fetchImpl: getMaxFetch(accountId),
        headers,
        maxBytes,
    });
    return buffer;
}
/** Sanitized error text for logs: never leak signed attachment URLs. */
function sanitizeMaxErrorForLog(err) {
    const msg = err instanceof Error ? err.message : String(err);
    return msg.replace(/https?:\/\/\S+/gi, "<url>").slice(0, 240);
}
function formatMegabytes(bytes) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function declaredAttachmentSize(att) {
    const raw = att?.payload?.size ?? att?.size;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
}
function attachmentDisplayName(att, index) {
    const raw = att?.payload?.filename ??
        att?.filename ??
        (att?.type === "audio" ? "voice.ogg" : `${att?.type ?? "file"}-${index + 1}`);
    return safeMaxMediaFilename(raw, `file-${index + 1}`);
}
/** Refetch an incomplete dialog message; recover a body-less update by timestamp. */
async function recoverMaxUpdate(api, update, token, accountId) {
    if (update?.update_type !== "message_created")
        return;
    const cfg = api.runtime?.config?.current?.() ?? api.config ?? {};
    const account = resolveAccount(cfg, accountId);
    const apiCtx = { fetchImpl: getMaxFetch(accountId), baseUrl: account.apiBaseUrl, token, accountId };
    const hasContent = (m) => {
        if (!m)
            return false;
        const text = m.body?.text ?? m.text;
        const attachments = m.body?.attachments ?? m.attachments;
        const linkContent = m.link?.message;
        return Boolean((typeof text === "string" && text.trim()) ||
            (Array.isArray(attachments) && attachments.length > 0) ||
            (linkContent && (linkContent.text || (Array.isArray(linkContent.attachments) && linkContent.attachments.length > 0))));
    };
    const msg = update.message;
    if (msg) {
        const mid = msg.body?.mid ?? msg.id;
        const incomplete = !msg.sender || !hasContent(msg);
        if (!incomplete || msg.recipient?.chat_type !== "dialog" || mid == null)
            return;
        try {
            const fetched = await maxApiRequest({
                fetchImpl: apiCtx.fetchImpl,
                baseUrl: apiCtx.baseUrl,
                token,
                method: "GET",
                path: `/messages/${encodeURIComponent(String(mid))}`,
            });
            if (fetched && hasContent(fetched) && fetched.sender) {
                update.message = fetched;
                api.logger.info(`[MAX] incomplete message ${mid} refetched by mid`);
            }
        }
        catch (err) {
            api.logger.warn(`[MAX] incomplete message ${mid} refetch failed: ${sanitizeMaxErrorForLog(err)}`);
        }
        return;
    }
    // message_created without a message body (large file, forwarded file): MAX
    // names no chat, only the update timestamp. Search recent admitted dialogs.
    if (typeof update.timestamp !== "number")
        return;
    const dialogs = recentMaxDialogs(accountId, 3);
    const deadline = Date.now() + 10_000;
    for (const chatId of dialogs) {
        const left = deadline - Date.now();
        if (left <= 0)
            break;
        try {
            const res = await maxApiRequest({
                fetchImpl: apiCtx.fetchImpl,
                baseUrl: apiCtx.baseUrl,
                token,
                method: "GET",
                path: "/messages",
                query: { chat_id: chatId, count: 10 },
                timeoutMs: Math.min(left, 5000),
            });
            const messages = Array.isArray(res?.messages) ? res.messages : [];
            const found = messages.find((m) => m?.timestamp === update.timestamp &&
                m?.body?.mid &&
                m?.sender?.is_bot !== true);
            if (found) {
                update.message = found;
                api.logger.info(`[MAX] body-less message_created recovered by timestamp: ${found.body.mid} in chat ${chatId}`);
                return;
            }
        }
        catch (err) {
            api.logger.warn(`[MAX] message recovery lookup in chat ${chatId} failed: ${sanitizeMaxErrorForLog(err)}`);
        }
    }
    api.logger.warn("[MAX] message_created without a message body could not be recovered");
}
/**
 * One retry after a short pause absorbs transient network failures (a bare
 * `fetch failed` while the gateway is still coming up).
 */
async function withTransientRetry(run, pauseMs = 1000) {
    try {
        return await run();
    }
    catch {
        await new Promise((resolve) => setTimeout(resolve, pauseMs));
        return run();
    }
}
/**
 * Transcribe a saved audio file through the core media-understanding pipeline.
 * Provider, API key and language all come from the gateway operator's
 * `tools.media.audio` config; returns null when no STT provider is configured.
 */
async function transcribeSavedAudio(api, filePath, mime) {
    const mu = api.runtime?.mediaUnderstanding;
    if (!mu?.transcribeAudioFile)
        return null;
    try {
        const cfg = api.runtime.config.current();
        const res = await mu.transcribeAudioFile({ filePath, cfg, mime });
        return res?.text ?? null;
    }
    catch (err) {
        api.logger.warn(`[MAX] audio transcription skipped: ${err.message}`);
        return null;
    }
}
/**
 * Inbound video attachments often carry only a token. Resolve a playback URL
 * via getVideoInfo (best available mp4, hls as fallback); urls === null means
 * the video is not ready/available — the message then keeps the plain marker.
 */
async function resolveVideoPlaybackUrl(api, token) {
    const bot = getBot();
    if (!bot)
        return undefined;
    try {
        const info = await bot.api.getVideoInfo(token);
        const urls = info?.urls;
        if (!urls)
            return undefined;
        return (urls.mp4_1080 ??
            urls.mp4_720 ??
            urls.mp4_480 ??
            urls.mp4_360 ??
            urls.mp4_240 ??
            urls.mp4_144 ??
            urls.hls ??
            undefined);
    }
    catch (err) {
        api.logger.warn(`[MAX] getVideoInfo failed: ${err?.message ?? err}`);
        return undefined;
    }
}
/** Download attachments into the media store; voice is transcribed by the core media-understanding pipeline (`tools.media.audio`). */
async function buildTextAndMedia(api, facts, token) {
    const rt = api.runtime?.channel;
    const media = [];
    let text = facts.text;
    const factsAccountId = facts.accountId ?? DEFAULT_ACCOUNT_ID;
    const cfgNow = api.runtime?.config?.current?.() ?? api.config ?? {};
    const accountNow = resolveAccount(cfgNow, factsAccountId);
    const mediaLimitMb = accountNow.mediaMaxMb ?? Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024));
    const mediaLimitBytes = mediaLimitMb * 1024 * 1024;
    const attachments = facts.attachments ?? [];
    if (attachments.length > MAX_INBOUND_ATTACHMENTS) {
        api.logger.warn(`[MAX] message has ${attachments.length} attachments, only the first ${MAX_INBOUND_ATTACHMENTS} are processed`);
    }
    outer: for (let attIndex = 0; attIndex < Math.min(attachments.length, MAX_INBOUND_ATTACHMENTS); attIndex++) {
        const att = attachments[attIndex];
        const safeName = attachmentDisplayName(att, attIndex);
        const declaredSize = declaredAttachmentSize(att);
        const downloadable = att?.type === "image" || att?.type === "video" || att?.type === "audio" || att?.type === "file";
        if (downloadable && declaredSize != null && declaredSize > mediaLimitBytes) {
            const marker = att.type === "file"
                ? `[file: ${safeName}, ${formatMegabytes(declaredSize)} — не загружен: превышает лимит ${mediaLimitMb} MB]`
                : `[${att.type}: ${safeName} — не загружен: превышает лимит ${mediaLimitMb} MB]`;
            text = text ? `${text}\n${marker}` : marker;
            continue outer;
        }
        // Stickers: no downloadable media — cache the code per chat (so the agent
        // can resend it) and surface it to the agent as a text marker.
        if (att?.type === "sticker") {
            const code = typeof att?.payload?.code === "string" ? att.payload.code : "";
            if (code)
                rememberStickerCode(facts.chatId, code);
            const emoji = typeof att?.payload?.emoji === "string" ? att.payload.emoji : "";
            const marker = code
                ? emoji
                    ? `[Sticker ${emoji} (code ${code})]`
                    : `[Sticker (code ${code})]`
                : "[Sticker]";
            text = text ? `${text}\n${marker}` : marker;
            continue;
        }
        // Location: coordinates are top-level fields (ll=lon,lat on Yandex Maps).
        if (att?.type === "location") {
            const lat = att?.latitude ?? att?.payload?.latitude;
            const lon = att?.longitude ?? att?.payload?.longitude;
            if (lat != null && lon != null) {
                const url = `https://yandex.ru/maps/?ll=${encodeURIComponent(`${lon},${lat}`)}&z=15`;
                const marker = `[Location: ${lat}, ${lon}](${url})`;
                text = text ? `${text}\n${marker}` : marker;
            }
            continue;
        }
        // Contact: display name from the VCard FN line, or the linked MAX profile.
        if (att?.type === "contact") {
            const raw = att?.payload?.vcf_info ?? "";
            const fn = String(raw)
                .split("\n")
                .find((line) => line.startsWith("FN:"))
                ?.slice(3);
            const maxInfo = att?.payload?.max_info;
            const maxName = maxInfo
                ? [maxInfo.first_name, maxInfo.last_name].filter(Boolean).join(" ") ||
                    (typeof maxInfo.name === "string" ? maxInfo.name : "")
                : "";
            const name = fn || maxName;
            const marker = `[Contact${name ? `: ${name}` : ""}]`;
            text = text ? `${text}\n${marker}` : marker;
            continue;
        }
        // Share: forwarded post/contact cards carry a title and/or payload.url.
        if (att?.type === "share") {
            const title = typeof att?.title === "string" ? att.title : "";
            const shareUrl = typeof att?.payload?.url === "string" ? att.payload.url : "";
            const label = title && shareUrl ? `${title} (${shareUrl})` : title || shareUrl;
            const marker = `[Shared${label ? `: ${label}` : ""}]`;
            text = text ? `${text}\n${marker}` : marker;
            continue;
        }
        // Anything else we cannot render: tell the agent something arrived instead
        // of dropping it silently.
        const knownMediaType = att?.type === "image" || att?.type === "video" || att?.type === "audio" || att?.type === "file";
        if (att?.type && !knownMediaType) {
            const marker = `[Unsupported attachment: ${att.type}]`;
            text = text ? `${text}\n${marker}` : marker;
            continue;
        }
        let url = att?.payload?.url ?? (Array.isArray(att?.payload?.ls) ? att.payload.ls[0] : undefined);
        if (!url && att?.type === "video" && att?.payload?.token) {
            url = await resolveVideoPlaybackUrl(api, att.payload.token);
        }
        if (!url)
            continue;
        if (att.type === "audio") {
            const audioContentType = att?.payload?.contentType ?? "audio/ogg";
            // Server-side transcription wins (AudioAttachment.transcription, schema
            // 0.0.33): MAX currently does not send it, so the gateway STT path below
            // stays the fallback.
            const serverTranscript = typeof att?.transcription === "string" && att.transcription.trim()
                ? att.transcription.trim()
                : null;
            try {
                const buf = await withTransientRetry(() => downloadAttachment(url, att?.payload?.token ?? token, mediaLimitBytes, factsAccountId));
                if (!rt?.media?.saveMediaBuffer) {
                    if (serverTranscript) {
                        text = text ? `${text}\n[Voice]: ${serverTranscript}` : `[Voice]: ${serverTranscript}`;
                    }
                    media.push({
                        url,
                        contentType: audioContentType,
                        kind: "audio",
                        transcribed: Boolean(serverTranscript),
                    });
                    continue;
                }
                const saved = await rt.media.saveMediaBuffer(buf, audioContentType, "inbound", undefined, safeName);
                const transcript = serverTranscript ??
                    (await transcribeSavedAudio(api, saved.path, saved.contentType ?? audioContentType));
                if (transcript) {
                    text = text ? `${text}\n[Voice]: ${transcript}` : `[Voice]: ${transcript}`;
                }
                media.push({
                    path: saved.path,
                    url: saved.path,
                    contentType: saved.contentType ?? audioContentType,
                    kind: "audio",
                    transcribed: Boolean(transcript),
                });
            }
            catch (err) {
                api.logger.warn(`[MAX] audio attachment handling failed (${safeName}): ${sanitizeMaxErrorForLog(err)}`);
                const marker = `[audio: ${safeName} — не загружен: ошибка загрузки]`;
                text = text ? `${text}\n${marker}` : marker;
            }
            continue;
        }
        const kind = att.type === "image" ? "image" : att.type === "video" ? "video" : att.type === "file" ? "document" : "unknown";
        if (kind === "unknown")
            continue;
        const contentType = attachmentContentType(att);
        try {
            const buf = await downloadAttachment(url, att?.payload?.token ?? token, mediaLimitBytes, factsAccountId);
            if (rt?.media?.saveMediaBuffer) {
                const saved = await rt.media.saveMediaBuffer(buf, contentType, "inbound", undefined, safeName);
                media.push({ path: saved.path, url: saved.path, contentType: saved.contentType ?? contentType, kind });
            }
            else {
                media.push({ url, contentType, kind });
            }
        }
        catch (err) {
            api.logger.warn(`[MAX] ${kind} attachment download failed (${safeName}): ${sanitizeMaxErrorForLog(err)}`);
            const label = kind === "document" ? "file" : kind;
            const marker = `[${label}: ${safeName} — не загружен: ошибка загрузки]`;
            text = text ? `${text}\n${marker}` : marker;
        }
    }
    return { text, media };
}
/** Feed one normalized inbound message into the OpenClaw runtime. */
async function runInbound(api, facts, token) {
    const rt = api.runtime?.channel;
    if (!rt?.inbound?.run) {
        api.logger.warn("[MAX] api.runtime.channel not available, skipping inbound");
        return;
    }
    const { text, media } = await buildTextAndMedia(api, facts, token);
    const { chatId, senderId, senderName, isGroup } = facts;
    const inboundAccountId = facts.accountId ?? DEFAULT_ACCOUNT_ID;
    const currentCfg = api.runtime?.config?.current?.() ?? api.config ?? {};
    const inboundAccount = resolveAccount(currentCfg, inboundAccountId);
    // Inbound log is metadata-only by default; channels.max.logInboundPreview
    // opts back into a 50-char text preview for debugging.
    const logInboundPreview = inboundAccount.logInboundPreview === true;
    api.logger.info(`[MAX] inbound: chat=${chatId} type=${isGroup ? "group" : "direct"} from=${senderId}` +
        (logInboundPreview ? ` preview="${text.substring(0, 50)}"` : ` chars=${text.length}`));
    await rt.inbound.run({
        channel: MAX_CHANNEL_ID,
        accountId: inboundAccountId,
        raw: facts,
        adapter: {
            ingest: (raw) => ({
                id: raw.messageId,
                timestamp: raw.timestamp,
                rawText: text,
                textForAgent: text,
                textForCommands: text,
                raw,
            }),
            resolveTurn: async () => {
                const cfg = api.runtime.config.current();
                // Canonical routing: bindings may map this peer to a specific agent
                const route = rt.routing.resolveAgentRoute({
                    cfg,
                    channel: MAX_CHANNEL_ID,
                    accountId: inboundAccountId,
                    peer: { kind: isGroup ? "group" : "direct", id: isGroup ? chatId : senderId },
                });
                // Default-route DMs get per-peer sessions instead of collapsing into
                // the agent main session (same override the Telegram channel applies)
                let sessionKey = route.sessionKey;
                if (!isGroup && route.matchedBy === "default") {
                    sessionKey = rt.routing.buildAgentSessionKey({
                        agentId: route.agentId,
                        channel: MAX_CHANNEL_ID,
                        accountId: inboundAccountId,
                        peer: { kind: "direct", id: senderId },
                        dmScope: "per-account-channel-peer",
                        identityLinks: cfg.session?.identityLinks,
                    });
                }
                const storePath = rt.session.resolveStorePath(cfg.session?.store, { agentId: route.agentId });
                const commentSessionSuffix = facts.commentPostId ? `:comment:${chatId}:${facts.commentPostId}` : "";
                if (commentSessionSuffix)
                    sessionKey = `${sessionKey}${commentSessionSuffix}`;
                const ctxPayload = rt.inbound.buildContext({
                    channel: MAX_CHANNEL_ID,
                    accountId: inboundAccountId,
                    provider: "max",
                    surface: "max",
                    messageId: facts.messageId,
                    timestamp: facts.timestamp,
                    from: isGroup ? `max:group:${chatId}` : `max:${senderId}`,
                    sender: { id: senderId, name: senderName, isBot: facts.senderIsBot },
                    conversation: {
                        kind: isGroup ? "group" : "direct",
                        id: chatId,
                        label: isGroup ? `MAX chat ${chatId}` : senderName,
                    },
                    route: {
                        agentId: route.agentId,
                        accountId: route.accountId,
                        routeSessionKey: sessionKey,
                        mainSessionKey: route.mainSessionKey,
                    },
                    reply: { to: facts.replyTarget ?? `max:${chatId}` },
                    message: {
                        inboundEventKind: "user_request",
                        rawBody: text,
                        body: text,
                        bodyForAgent: text,
                        commandBody: text,
                    },
                    access: {
                        commands: {
                            authorized: resolveAccount(cfg, inboundAccountId).allowFrom
                                .map((id) => normalizeMaxTarget(String(id)).replace(/^user:/i, ""))
                                .includes(String(senderId)),
                            useAccessGroups: false,
                            allowTextCommands: true,
                        },
                    },
                    media: media.length > 0 ? media : undefined,
                });
                // mark_seen once per inbound message (channels.max.markSeen, default
                // true): the sender sees the bot has read the message. Fired from the
                // first typing tick; the typing keepalive must not repeat it.
                let markSeenSent = false;
                const sendTyping = async () => {
                    const bot = getBot(inboundAccountId);
                    // sendAction needs a real chat id — no chat exists on the user-target path
                    if (bot && replyUserId == null && !facts.commentPostId) {
                        if (!markSeenSent && accountMarkSeen !== false) {
                            markSeenSent = true;
                            bot.api.sendAction(Number(chatId), "mark_seen").catch(() => { });
                        }
                        await bot.api.sendAction(Number(chatId), "typing_on");
                    }
                };
                // message_callback without a source message: there is no chat to reply
                // into (the bare user id as chat_id 404s), so answer the user directly.
                const replyUserId = facts.replyTarget != null
                    ? Number(facts.replyTarget.replace(/^max:user:/i, ""))
                    : null;
                const sendReplyMessage = (bot, text, extra) => {
                    if (facts.commentPostId) {
                        const format = extra?.format === "html" ? "html" : "markdown";
                        return sendMaxComment({
                            fetchImpl: getMaxFetch(inboundAccountId),
                            apiBaseUrl: resolveAccount(cfg, inboundAccountId).apiBaseUrl,
                            token,
                            disableLinkPreview: resolveAccount(cfg, inboundAccountId).disableLinkPreview,
                        }, facts.commentPostId, text, { format }).then((mid) => ({ message: { body: { mid } } }));
                    }
                    if (extra?.format === "markdown")
                        text = formatMaxOutboundText(text, resolveAccount(cfg, inboundAccountId).markdown, bot);
                    return replyUserId != null
                        ? acquireChatSendSlot(`user:${replyUserId}`).then(() => bot.api.sendMessageToUser(replyUserId, text, extra))
                        : acquireChatSendSlot(`chat:${chatId}`).then(() => bot.api.sendMessageToChat(Number(chatId), text, extra));
                };
                // --- Draft streaming: cumulative partial replies edit one draft message ---
                const accountMarkSeen = resolveAccount(cfg, inboundAccountId).markSeen;
                const streamingSetting = resolveAccount(cfg, inboundAccountId).streaming;
                const progressMode = !facts.commentPostId &&
                    Boolean(streamingSetting && typeof streamingSetting === "object" && streamingSetting.mode === "progress");
                const streamingEnabled = !facts.commentPostId &&
                    !progressMode &&
                    streamingSetting !== false &&
                    !(streamingSetting && typeof streamingSetting === "object" && streamingSetting.mode === "off");
                const ttsAuto = String(cfg?.tts?.auto ?? cfg?.messages?.tts?.auto ?? "").toLowerCase();
                const ttsRepliesOn = ttsAuto !== "" && ttsAuto !== "off";
                // When the reply will be spoken, a streaming draft is pure flicker —
                // it gets deleted at delivery time, so skip it for voice turns.
                const inboundHasVoice = (facts.attachments ?? []).some((a) => a?.type === "audio");
                const voiceTurnExpected = ttsRepliesOn && (ttsAuto === "always" || inboundHasVoice);
                const STREAM_EDIT_INTERVAL_MS = 800;
                const draft = {
                    mid: null,
                    accumulated: "",
                    lastEditAt: 0,
                    finalized: false,
                    chain: Promise.resolve(),
                };
                // One voice message per turn: tool-TTS + auto-TTS would otherwise
                // deliver two syntheses of the same reply.
                let turnAudioSent = false;
                const extractMid = (sent) => {
                    const mid = sent?.message?.body?.mid ?? sent?.body?.mid ?? sent?.id;
                    return mid != null ? String(mid) : null;
                };
                /** Edit the draft message in place (called only inside draft.chain). */
                const applyDraftEdit = async (text, final, attachments) => {
                    const bot = getBot(inboundAccountId);
                    if (!bot || !draft.mid)
                        return;
                    try {
                        await bot.api.editMessage(draft.mid, {
                            text: formatMaxOutboundText(text, resolveAccount(cfg, inboundAccountId).markdown, bot),
                            format: "markdown",
                            ...(attachments ? { attachments } : {}),
                        });
                    }
                    catch {
                        // invalid markdown must not lose the reply
                        try {
                            await bot.api.editMessage(draft.mid, { text, ...(attachments ? { attachments } : {}) });
                        }
                        catch {
                            // best-effort preview
                        }
                    }
                    draft.lastEditAt = Date.now();
                    if (!final) {
                        // MAX clears the typing indicator on edit — renew it
                        if (replyUserId == null)
                            bot.api.sendAction(Number(chatId), "typing_on").catch(() => { });
                    }
                };
                const editDraft = (text, final, attachments) => {
                    draft.chain = draft.chain.then(() => applyDraftEdit(text, final, attachments));
                    return draft.chain;
                };
                const onPartialReply = async (payload) => {
                    if (progressMode || !streamingEnabled || voiceTurnExpected)
                        return false;
                    const text = typeof payload?.text === "string" ? payload.text : "";
                    if (!text.trim())
                        return false;
                    const bot = getBot(inboundAccountId);
                    if (!bot)
                        return false;
                    let result = false;
                    // Serialize draft creation/edits on draft.chain: deliver() awaits the
                    // chain before choosing between editing the draft and sending a new
                    // message. Without this, a partial still in flight when the final
                    // arrives creates an orphan "text …" message next to the answer.
                    const job = draft.chain.then(async () => {
                        if (draft.finalized)
                            return;
                        draft.accumulated = text;
                        const preview = text.slice(0, MAX_TEXT_LIMIT - 2) + " …";
                        if (!draft.mid) {
                            try {
                                draft.mid = extractMid(await sendReplyMessage(bot, preview, { format: "markdown" }));
                                noteOwnDraftMid(draft.mid);
                            }
                            catch {
                                draft.mid = null;
                            }
                            draft.lastEditAt = Date.now();
                            result = Boolean(draft.mid);
                            return;
                        }
                        // Throttle edits; deliver() writes the authoritative final text
                        if (Date.now() - draft.lastEditAt < STREAM_EDIT_INTERVAL_MS) {
                            result = true;
                            return;
                        }
                        await applyDraftEdit(preview, false);
                        result = true;
                    });
                    draft.chain = job.catch(() => { });
                    await job.catch(() => { });
                    return result;
                };
                const topSection = cfg?.channels?.[MAX_CHANNEL_ID] ?? {};
                const namedSection = inboundAccountId !== DEFAULT_ACCOUNT_ID
                    ? (topSection?.accounts?.[inboundAccountId] ?? {})
                    : {};
                const rawAccountSection = { ...topSection, ...namedSection };
                const progress = progressMode && replyUserId == null && !facts.commentPostId
                    ? createMaxProgressDraft({
                        bot: getBot(inboundAccountId),
                        chatId: String(chatId),
                        sendChatId: Number(chatId),
                        accountId: inboundAccountId,
                        entry: rawAccountSection,
                        log: api.logger,
                    })
                    : null;
                let progressClosed = false;
                const closeProgress = async (failed = false) => {
                    if (!progress || progressClosed)
                        return;
                    progressClosed = true;
                    await progress.close({ failed }).catch(() => { });
                };
                return {
                    channel: MAX_CHANNEL_ID,
                    accountId: inboundAccountId,
                    routeSessionKey: sessionKey,
                    storePath,
                    ctxPayload,
                    recordInboundSession: rt.session.recordInboundSession,
                    record: {
                        updateLastRoute: {
                            sessionKey,
                            channel: MAX_CHANNEL_ID,
                            to: facts.replyTarget ?? `max:${chatId}`,
                            accountId: route.accountId,
                        },
                        onRecordError: (err) => api.logger.warn(`[MAX] session record failed: ${err?.message ?? err}`),
                    },
                    runDispatch: async () => {
                        try {
                            return await rt.reply.dispatchReplyWithBufferedBlockDispatcher({
                                ctx: ctxPayload,
                                cfg,
                                dispatcherOptions: {
                                    typingCallbacks: createTypingCallbacks({
                                        start: sendTyping,
                                        onStartError: () => {
                                            // typing is best-effort
                                        },
                                        keepaliveIntervalMs: 4000,
                                        maxDurationMs: 120000,
                                    }),
                                    deliver: async (payload) => {
                                        await closeProgress(payload?.isError === true);
                                        // Wait for any in-flight streaming draft creation, then stop
                                        // further partials: the final answer must edit the draft, not
                                        // arrive as a second message next to an orphan "text …".
                                        await draft.chain.catch(() => { });
                                        draft.finalized = true;
                                        const bot = getBot(inboundAccountId);
                                        const out = typeof payload?.text === "string" ? payload.text : "";
                                        if (!bot)
                                            return undefined;
                                        // Inline keyboard: explicit channelData.maxInlineKeyboard
                                        // wins; otherwise portable `interactive` / `presentation`
                                        // buttons blocks are mapped onto MAX rows. It is attached
                                        // only to the final authoritative message — never to
                                        // streaming draft edits.
                                        let keyboardButtons = null;
                                        try {
                                            keyboardButtons = resolvePayloadKeyboardButtons(payload);
                                        }
                                        catch (err) {
                                            api.logger.warn(`[MAX] invalid inline keyboard, sending without keyboard: ${err?.message ?? err}`);
                                        }
                                        const keyboardAttachment = keyboardButtons
                                            ? toInlineKeyboardAttachment(keyboardButtons)
                                            : undefined;
                                        // Per-message send options: channelData.maxNotify /
                                        // maxDisableLinkPreview override the channel config defaults.
                                        const sendOpts = resolveMaxSendOptions(cfg, payload?.channelData);
                                        // Reply-path media (TTS audio, tool attachments): payloads may
                                        // carry mediaUrl/mediaUrls (media-store paths or URLs). The
                                        // text is delivered separately, so media goes without a
                                        // caption; a media-only payload skips the text path entirely.
                                        const mediaUrls = [
                                            ...new Set([payload?.mediaUrl, ...(Array.isArray(payload?.mediaUrls) ? payload.mediaUrls : [])]
                                                .filter((u) => typeof u === "string" && Boolean(u.trim()))
                                                .map((u) => u.trim())),
                                        ];
                                        // Voice (TTS) payloads are delivered as audio only: MAX
                                        // renders an auto-transcript under voice messages, so a text
                                        // copy would duplicate the reply. At most one audio goes out
                                        // per turn: the tts tool result and the auto-TTS supplement
                                        // otherwise deliver the same spoken reply twice — and the
                                        // tool copy can arrive on a payload WITHOUT the voice
                                        // markers, so the dedup must not rely on them. When the
                                        // agent has TTS replies enabled (messages.tts.auto != off),
                                        // ANY audio on the reply path is treated as the spoken
                                        // reply: no separate text bubble, no leftover streaming
                                        // draft. Without audio (TTS failed) text is the fallback.
                                        const isAudioMedia = (u) => resolveMaxUploadType(u.split("?")[0].split("#")[0].split("/").pop()) === "audio";
                                        const isVoicePayload = payload?.audioAsVoice === true || typeof payload?.spokenText === "string";
                                        let sendText = true;
                                        let deliverMediaUrls = mediaUrls;
                                        {
                                            const audio = mediaUrls.filter(isAudioMedia);
                                            const rest = mediaUrls.filter((u) => !isAudioMedia(u));
                                            if (audio.length > 0) {
                                                const voiceTurn = isVoicePayload || ttsRepliesOn;
                                                if (turnAudioSent) {
                                                    api.logger.info("[MAX] duplicate reply audio skipped (audio already sent this turn)");
                                                    deliverMediaUrls = rest;
                                                    if (voiceTurn)
                                                        sendText = false;
                                                }
                                                else if (voiceTurn) {
                                                    if (audio.length > 1) {
                                                        api.logger.info("[MAX] extra TTS audio attachments skipped in one delivery");
                                                    }
                                                    deliverMediaUrls = [audio[0], ...rest];
                                                    sendText = false;
                                                }
                                            }
                                        }
                                        const includesAudio = deliverMediaUrls.some(isAudioMedia);
                                        const sendReplyMedia = async () => {
                                            if (facts.commentPostId)
                                                return [];
                                            const ids = [];
                                            const to = replyUserId != null ? `user:${replyUserId}` : String(chatId);
                                            for (const mediaUrl of deliverMediaUrls) {
                                                try {
                                                    const mid = await sendMaxMedia(bot, {
                                                        to,
                                                        text: "",
                                                        mediaUrl,
                                                        mediaLocalRoots: getAgentScopedMediaLocalRoots(cfg),
                                                        extra: sendOpts,
                                                    });
                                                    if (mid)
                                                        ids.push(mid);
                                                }
                                                catch (err) {
                                                    api.logger.warn(`[MAX] reply media send failed: ${err?.message ?? err}`);
                                                }
                                            }
                                            if (ids.length > 0 && includesAudio)
                                                turnAudioSent = true;
                                            return ids;
                                        };
                                        if (draft.mid && !sendText) {
                                            // Voice-only reply: drop the streaming draft, the audio
                                            // says it all.
                                            try {
                                                await bot.api.deleteMessage(draft.mid);
                                            }
                                            catch {
                                                // best-effort cleanup
                                            }
                                            const messageIds = await sendReplyMedia();
                                            return messageIds.length > 0 ? { messageIds } : undefined;
                                        }
                                        if (draft.mid) {
                                            // The draft exists: edit it into the authoritative final text
                                            // (no cursor), then send any overflow chunks as new messages.
                                            // The keyboard rides on the final edit of the draft message.
                                            const finalText = out.trim() ? out : draft.accumulated;
                                            const chunks = chunkText(finalText, MAX_TEXT_LIMIT);
                                            await editDraft(chunks[0] ?? "", true, keyboardAttachment ? [keyboardAttachment] : undefined);
                                            const messageIds = [draft.mid];
                                            for (const chunk of chunks.slice(1)) {
                                                let sent;
                                                try {
                                                    sent = await sendReplyMessage(bot, chunk, { format: "markdown", ...sendOpts });
                                                }
                                                catch {
                                                    sent = await sendReplyMessage(bot, chunk, { ...sendOpts });
                                                }
                                                const mid = extractMid(sent);
                                                if (mid)
                                                    messageIds.push(mid);
                                            }
                                            messageIds.push(...(await sendReplyMedia()));
                                            return { messageIds };
                                        }
                                        if ((!sendText || !out.trim()) && deliverMediaUrls.length === 0)
                                            return undefined;
                                        const messageIds = [];
                                        if (sendText && out.trim()) {
                                            const formattedOut = formatMaxOutboundText(out, resolveAccount(cfg, inboundAccountId).markdown, bot);
                                            const chunks = chunkText(formattedOut, MAX_TEXT_LIMIT);
                                            for (let i = 0; i < chunks.length; i++) {
                                                const chunk = chunks[i];
                                                // Keyboard goes on the last chunk — the final message.
                                                const attachments = i === chunks.length - 1 && keyboardAttachment ? [keyboardAttachment] : undefined;
                                                let sent;
                                                try {
                                                    sent = await sendReplyMessage(bot, chunk, {
                                                        format: "markdown",
                                                        ...sendOpts,
                                                        ...(attachments ? { attachments } : {}),
                                                    });
                                                }
                                                catch {
                                                    // invalid markdown must not lose the reply
                                                    sent = await sendReplyMessage(bot, chunk, {
                                                        ...sendOpts,
                                                        ...(attachments ? { attachments } : {}),
                                                    });
                                                }
                                                const mid = extractMid(sent);
                                                if (mid)
                                                    messageIds.push(mid);
                                            }
                                        }
                                        messageIds.push(...(await sendReplyMedia()));
                                        return messageIds.length > 0 ? { messageIds } : undefined;
                                    },
                                    onError: (err) => {
                                        api.logger.error(`[MAX] reply dispatch error: ${err?.message ?? err}`);
                                    },
                                },
                                replyOptions: { ...(progress?.replyOptions ?? {}), onPartialReply },
                            });
                        }
                        finally {
                            await closeProgress();
                        }
                    },
                };
            },
        },
    });
}
/**
 * DM access gate — runs BEFORE any attachment download or disk write, so a
 * blocked sender cannot make the plugin fetch or store anything. Group chats
 * are not gated here (group policy is a separate surface). Config policies map
 * onto the SDK vocabulary: "closed" → "disabled"; unset → "allowlist"
 * (matches the security.dm defaultPolicy the plugin reports to core).
 */
async function checkDmAccess(api, facts, accountId) {
    if (facts.isGroup)
        return true;
    const rt = api.runtime;
    const cfg = rt?.config?.current?.() ?? api.config ?? {};
    const account = resolveAccount(cfg, accountId);
    const rawPolicy = account.dmPolicy ?? "allowlist";
    const dmPolicy = rawPolicy === "closed" ? "disabled" : rawPolicy;
    if (dmPolicy === "open")
        return true;
    let storeAllowFrom = [];
    try {
        storeAllowFrom =
            (await rt?.channel?.pairing?.readAllowFromStore?.({
                channel: MAX_CHANNEL_ID,
                accountId,
            })) ?? [];
    }
    catch (err) {
        api.logger.warn(`[MAX] pairing allowlist read failed: ${err?.message ?? err}`);
    }
    const { decision, reason } = resolveDmGroupAccessWithLists({
        isGroup: false,
        dmPolicy,
        allowFrom: account.allowFrom ?? [],
        storeAllowFrom,
        isSenderAllowed: (allowFrom) => allowFrom.some((entry) => normalizeMaxTarget(String(entry)).replace(/^user:/i, "") === String(facts.senderId)),
    });
    if (decision === "allow")
        return true;
    api.logger.info(`[MAX] inbound dropped by dmPolicy=${rawPolicy}: ${reason} (sender=${facts.senderId})`);
    if (decision === "pairing") {
        try {
            const pairing = createChannelPairingController({
                core: rt,
                channel: MAX_CHANNEL_ID,
                accountId,
            });
            const bot = getBot(accountId);
            await pairing.issueChallenge({
                senderId: String(facts.senderId),
                senderIdLine: `maxUserId: ${facts.senderId}`,
                sendPairingReply: async (text) => {
                    if (bot) {
                        await acquireChatSendSlot(`user:${facts.senderId}`);
                        await bot.api.sendMessageToUser(Number(facts.senderId), text, { format: "markdown" });
                    }
                },
            });
        }
        catch (err) {
            api.logger.warn(`[MAX] pairing challenge failed: ${err?.message ?? err}`);
        }
    }
    return false;
}
function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/**
 * Cached bot identity (user id + username) for group mention detection.
 * Fetched lazily via getBot() on first use — through the exported getter so
 * tests and re-initialization both see the current bot.
 */
const botIdentities = new Map();
const botIdentityPromises = new Map();
export function resetMaxBotIdentityForTests() {
    botIdentities.clear();
    botIdentityPromises.clear();
}
async function ensureBotIdentity(accountId = DEFAULT_ACCOUNT_ID) {
    const cached = botIdentities.get(accountId);
    if (cached)
        return cached;
    let pending = botIdentityPromises.get(accountId);
    if (!pending) {
        pending = (async () => {
            try {
                const me = await getBot(accountId)?.api.getMyInfo();
                const identity = { userId: me?.user_id, username: me?.username };
                botIdentities.set(accountId, identity);
                return identity;
            }
            catch {
                botIdentities.set(accountId, {});
                return {};
            }
        })();
        botIdentityPromises.set(accountId, pending);
    }
    return pending;
}
/**
 * Group access gate — runs BEFORE any attachment download or disk write (same
 * principle as the DM gate). Defaults preserve the pre-0.5 behavior: without
 * config, groups are open and no mention is required.
 *
 * - groupPolicy "disabled" → all group traffic is ignored;
 * - "allowlist" → the chat must appear in `groups` (or via the "*" wildcard)
 *   and, when groupAllowFrom is non-empty, the sender must be listed;
 * - per-group `enabled: false` switches a single group off;
 * - requireMention (per-group → "*" → top-level, default false): the bot
 *   answers only when @-mentioned by username or replied to. Button presses
 *   (message_callback) are interactions with the bot's own message and always
 *   count as a mention.
 */
async function checkGroupAccess(api, facts, accountId) {
    if (!facts.isGroup)
        return true;
    const rt = api.runtime;
    const cfg = rt?.config?.current?.() ?? api.config ?? {};
    const account = resolveAccount(cfg, accountId);
    const section = {
        groupPolicy: account.groupPolicy,
        groups: account.groups ?? {},
        groupAllowFrom: account.groupAllowFrom ?? [],
        requireMention: account.requireMention,
    };
    const drop = (reason) => {
        api.logger.info(`[MAX] group message dropped: ${reason} (chat=${facts.chatId})`);
        return false;
    };
    const admission = groupChatAdmission(cfg, facts.chatId, accountId);
    if (!admission.admitted)
        return drop(admission.reason);
    const groupPolicy = section.groupPolicy ?? "open";
    const groups = section.groups ?? {};
    const groupCfg = groups[facts.chatId] ?? groups["*"];
    if (groupPolicy === "allowlist") {
        const groupAllowFrom = section.groupAllowFrom ?? [];
        if (groupAllowFrom.length > 0) {
            const allowed = groupAllowFrom.some((entry) => normalizeMaxTarget(String(entry)).replace(/^user:/i, "") === String(facts.senderId));
            if (!allowed)
                return drop("sender not in groupAllowFrom");
        }
    }
    const requireMention = typeof groupCfg?.requireMention === "boolean"
        ? groupCfg.requireMention
        : typeof section.requireMention === "boolean"
            ? section.requireMention
            : false;
    if (!requireMention)
        return true;
    // Button presses on the bot's own keyboard are implicit mentions.
    if (facts.callbackId)
        return true;
    // Reply to one of the bot's messages counts as a mention (Telegram-style).
    if (facts.replyToSenderIsBot)
        return true;
    const identity = await ensureBotIdentity(accountId);
    if (facts.replyToSenderId &&
        identity.userId != null &&
        facts.replyToSenderId === String(identity.userId)) {
        return true;
    }
    if (identity.username) {
        const mentionRe = new RegExp(`@${escapeRegExp(identity.username)}\\b`, "i");
        if (mentionRe.test(facts.text))
            return true;
    }
    // Structured mentions: a body.markup user_mention element references the bot
    // by user_id or user_link even when the visible text has no plain @username.
    for (const el of facts.markup ?? []) {
        if (el?.type !== "user_mention")
            continue;
        if (identity.userId != null && el.user_id != null && Number(el.user_id) === identity.userId) {
            return true;
        }
        const link = typeof el.user_link === "string" ? el.user_link.replace(/^@/, "") : "";
        if (identity.username && link.toLowerCase() === identity.username.toLowerCase())
            return true;
    }
    return drop("bot not mentioned (requireMention)");
}
/**
 * Update types defined by the MAX API schema that are consumed by the
 * event-notification/registry layer (not by the agent pipeline).
 */
export const MAX_IGNORED_UPDATE_TYPES = [
    "bot_stopped",
    "user_added",
    "user_removed",
    "dialog_cleared",
    "dialog_muted",
    "dialog_unmuted",
];
/** Update types this channel handles. */
export const MAX_HANDLED_UPDATE_TYPES = [
    "message_created",
    "message_edited",
    "message_callback",
    "bot_started",
    "message_removed",
    "comment_created",
    "comment_edited",
    "comment_removed",
    "bot_added",
    "bot_removed",
    "chat_title_changed",
    "bot_admin_permissions_changed",
    "dialog_removed",
    ...MAX_IGNORED_UPDATE_TYPES,
];
const loggedIgnoredUpdateTypes = new Set();
/** One debug note per update type per process — never the update payload. */
function noteIgnoredUpdateType(api, type) {
    if (typeof type !== "string" || loggedIgnoredUpdateTypes.has(type))
        return;
    loggedIgnoredUpdateTypes.add(type);
    api.logger.debug?.(`[MAX] ignored update type: ${type}`);
}
const MAX_MODERATION_EVENTS = new Set([
    "message_removed",
    "comment_removed",
    "bot_removed",
    "bot_stopped",
    "dialog_removed",
    "dialog_cleared",
    "user_removed",
    "bot_admin_permissions_changed",
]);
/** Send a private owner notification (eventNotifications, off by default). */
async function notifyMaxOwner(api, account, accountId, eventType, chatId, text) {
    const ev = account.eventNotifications;
    if (!ev || ev.ownerUserId == null)
        return;
    const types = Array.isArray(ev.types) ? ev.types : Array.isArray(ev.events) ? ev.events : undefined;
    if (types && !types.includes(eventType) && !types.includes("*"))
        return;
    if (Array.isArray(ev.chats) && ev.chats.length > 0 && (!chatId || !ev.chats.map(String).includes(chatId)))
        return;
    const owner = Number(String(ev.ownerUserId).replace(/^user:/i, ""));
    if (!Number.isFinite(owner))
        return;
    const bot = getBot(accountId);
    if (!bot)
        return;
    try {
        await acquireChatSendSlot(`user:${owner}`);
        await bot.api.sendMessageToUser(owner, text, { format: "markdown" });
    }
    catch (err) {
        api.logger.warn(`[MAX] owner notification failed: ${sanitizeMaxErrorForLog(err)}`);
    }
}
const EVENT_UPDATE_TYPES = new Set([
    "message_removed",
    "comment_edited",
    "comment_removed",
    "bot_added",
    "bot_removed",
    "chat_title_changed",
    "bot_admin_permissions_changed",
    "dialog_cleared",
    "dialog_removed",
    "dialog_muted",
    "dialog_unmuted",
    "user_added",
    "user_removed",
    "bot_stopped",
]);
/** Handle non-message updates: chat registry, moderation logs and owner notices. */
async function handleMaxEventUpdate(api, update, token, accountId) {
    const type = update?.update_type;
    if (typeof type !== "string" || !EVENT_UPDATE_TYPES.has(type))
        return false;
    const cfg = api.runtime?.config?.current?.() ?? api.config ?? {};
    const account = resolveAccount(cfg, accountId);
    const chatIdRaw = update?.chat_id ?? update?.message?.recipient?.chat_id ?? update?.chat?.chat_id;
    const chatId = chatIdRaw != null ? String(chatIdRaw) : undefined;
    if (type === "bot_added" || type === "chat_title_changed") {
        if (chatId && Number.isFinite(Number(chatId))) {
            const chatType = update?.chat_type === "channel"
                ? "channel"
                : update?.chat_type === "chat"
                    ? "chat"
                    : Number(chatId) < 0
                        ? "chat"
                        : "dialog";
            const title = typeof update?.title === "string"
                ? update.title
                : typeof update?.chat?.title === "string"
                    ? update.chat.title
                    : undefined;
            await upsertMaxChat(accountId, { chatId: Number(chatId), type: chatType, title }).catch(() => { });
        }
        if (type === "bot_added") {
            api.logger.info(`[MAX] bot added to chat ${chatId ?? "?"}`);
            await notifyMaxOwner(api, account, accountId, type, chatId, `🤖 Бот добавлен в чат ${chatId ?? "?"}`);
        }
        return true;
    }
    if (type === "bot_removed" || type === "dialog_removed" || type === "dialog_cleared") {
        if (chatId && Number.isFinite(Number(chatId))) {
            await markMaxChatRemoved(accountId, Number(chatId)).catch(() => { });
        }
        api.logger.info(`[MAX] chat removed/cleared: ${type} ${chatId ?? ""}`.trim());
        await notifyMaxOwner(api, account, accountId, type, chatId, `🚪 Событие в MAX: ${type}, чат ${chatId ?? "?"}`);
        return true;
    }
    if (type === "bot_admin_permissions_changed") {
        const perms = Array.isArray(update?.permissions) ? update.permissions.join(",") : "?";
        api.logger.warn(`[MAX] bot admin permissions changed: chat=${chatId ?? "?"} permissions=${perms}`);
        await notifyMaxOwner(api, account, accountId, type, chatId, `🛡 Права администратора бота изменены в чате ${chatId ?? "?"}: ${perms}`);
        return true;
    }
    if (type === "message_removed" || type === "comment_removed") {
        if (MAX_MODERATION_EVENTS.has(type)) {
            const what = type === "message_removed" ? "сообщение" : "комментарий";
            const mid = update?.message_id ?? update?.comment_id ?? "?";
            api.logger.info(`[MAX] ${type}: chat=${chatId ?? "?"} id=${mid}`);
            await notifyMaxOwner(api, account, accountId, type, chatId, `🧹 Удалено ${what} в чате ${chatId ?? "?"} (id ${mid})`);
        }
        return true;
    }
    if (type === "comment_edited")
        return true;
    if (type === "user_added" || type === "user_removed") {
        await notifyMaxOwner(api, account, accountId, type, chatId, `👥 ${type} в чате ${chatId ?? "?"}`);
        return true;
    }
    if (type === "bot_stopped") {
        await notifyMaxOwner(api, account, accountId, type, chatId, `⏸ Бот остановлен в чате ${chatId ?? "?"}`);
        return true;
    }
    // Remaining event types in EVENT_UPDATE_TYPES (dialog_muted/unmuted).
    return true;
}
/** `/models` menu: inline keyboard with callback payloads `mxmodel:<model>`. */
async function sendMaxModelsMenu(api, facts, token, accountId) {
    const cfg = api.runtime?.config?.current?.() ?? api.config ?? {};
    const account = resolveAccount(cfg, accountId);
    const bot = getBot(accountId);
    if (!bot)
        return false;
    const defaults = cfg?.agents?.defaults ?? {};
    const allowed = Array.isArray(defaults?.modelPolicy?.allow)
        ? defaults.modelPolicy.allow.filter((m) => typeof m === "string")
        : [];
    const configured = defaults?.models && typeof defaults.models === "object" ? Object.keys(defaults.models) : [];
    const models = [...new Set(allowed.length > 0 ? allowed : configured)].slice(0, 30);
    if (models.length === 0)
        return false;
    const rows = [];
    for (let i = 0; i < models.length; i += 2) {
        rows.push(models.slice(i, i + 2).map((m) => {
            const alias = defaults?.models?.[m]?.alias;
            return { text: String(alias || m), payload: `mxmodel:${m}` };
        }));
    }
    const keyboard = toInlineKeyboardAttachment(rows);
    const text = "Выберите модель:";
    try {
        if (facts.replyTarget) {
            const userId = Number(facts.replyTarget.replace(/^max:user:/i, ""));
            await acquireChatSendSlot(`user:${userId}`);
            await bot.api.sendMessageToUser(userId, text, { attachments: [keyboard] });
        }
        else {
            await acquireChatSendSlot(`chat:${facts.chatId}`);
            await bot.api.sendMessageToChat(Number(facts.chatId), text, { attachments: [keyboard] });
        }
        return true;
    }
    catch (err) {
        api.logger.warn(`[MAX] models menu failed: ${sanitizeMaxErrorForLog(err)}`);
        return false;
    }
}
/** Shared update handler for webhook and polling transports. */
export async function handleUpdate(api, update, token, accountId = DEFAULT_ACCOUNT_ID) {
    const type = update?.update_type;
    const cfgNow = api.runtime?.config?.current?.() ?? api.config ?? {};
    const accountNow = resolveAccount(cfgNow, accountId);
    // Stale events (after downtime) must not trigger new turns.
    if (accountNow.maxEventAgeMinutes != null &&
        accountNow.maxEventAgeMinutes > 0 &&
        typeof update?.timestamp === "number" &&
        (type === "message_created" || type === "bot_started" || type === "comment_created")) {
        const ageMs = Date.now() - update.timestamp;
        if (ageMs > accountNow.maxEventAgeMinutes * 60_000) {
            api.logger.info(`[MAX] stale update ignored: type=${type} age=${Math.round(ageMs / 1000)}s`);
            return;
        }
    }
    await recoverMaxUpdate(api, update, token, accountId);
    if (await handleMaxEventUpdate(api, update, token, accountId))
        return;
    let facts = extractInboundFacts(update, accountId);
    if (!facts) {
        noteIgnoredUpdateType(api, type);
        return;
    }
    // Loop protection: never react to other bots (or our own echo)
    if (facts.senderIsBot)
        return;
    // Model picker callback: turn the press into the regular `/model <id>` command.
    if (facts.callbackId && facts.callbackPayload?.startsWith("mxmodel:")) {
        const bot = getBot(accountId);
        const model = facts.callbackPayload.slice("mxmodel:".length);
        if (bot) {
            try {
                await bot.api.answerOnCallback(facts.callbackId, { notification: "Модель выбрана" });
            }
            catch (err) {
                api.logger.warn(`[MAX] answerOnCallback failed: ${err?.message ?? err}`);
            }
        }
        facts = {
            ...facts,
            messageId: `callback:${facts.callbackId}:model`,
            text: `/model ${model}`,
            callbackId: undefined,
            callbackPayload: undefined,
        };
    }
    if (isDuplicate(facts.messageId)) {
        api.logger.info(`[MAX] duplicate message ${facts.messageId} ignored`);
        return;
    }
    // Comments follow group access/mention rules for the channel chat.
    if (facts.commentPostId)
        facts.isGroup = true;
    // Operator controls (approval / ask_user buttons on presentation keyboards)
    // resolve through the canonical gateway runtimes and never enter the agent
    // pipeline. The callback answer replaces the keyboard message with a status
    // line, so a resolved control cannot be pressed twice.
    if (facts.callbackId && facts.callbackPayload) {
        const control = decodeMaxPresentationCallback(facts.callbackPayload);
        if (control?.kind === "approval" || control?.kind === "question") {
            const bot = getBot(accountId);
            if (bot) {
                const cfg = api.runtime?.config?.current?.() ?? api.config ?? {};
                const section = cfg?.channels?.[MAX_CHANNEL_ID] ?? {};
                await resolveMaxRuntimeControlCallback({
                    action: control,
                    cfg,
                    accountId,
                    senderId: facts.senderId,
                    allowFrom: Array.isArray(section.allowFrom) ? section.allowFrom : [],
                    sourceText: facts.callbackSourceText,
                    answerCallback: async (body) => {
                        await bot.api.answerOnCallback(facts.callbackId, body);
                    },
                    log: { warn: (m) => api.logger.warn(m), error: (m) => api.logger.error(m) },
                });
            }
            return;
        }
    }
    // Inline keyboard callbacks: MAX shows a spinner on the button until the
    // bot answers; acknowledge immediately. A zero-width-space notification
    // renders as a blank toast.
    if (facts.callbackId) {
        const bot = getBot(accountId);
        if (bot) {
            try {
                await bot.api.answerOnCallback(facts.callbackId, { notification: "\u200b" });
            }
            catch (err) {
                api.logger.warn(`[MAX] answerOnCallback failed: ${err?.message ?? err}`);
            }
        }
    }
    // Access gate BEFORE any download, session record or last-route write: a
    // blocked sender causes zero fetches and zero disk writes.
    if (!(await checkDmAccess(api, facts, accountId)))
        return;
    if (!(await checkGroupAccess(api, facts, accountId)))
        return;
    // Remember the admitted dialog for timestamp-based recovery of body-less
    // message_created updates and directory listings.
    if (!facts.isGroup && Number.isFinite(Number(facts.chatId))) {
        void upsertMaxChat(accountId, {
            chatId: Number(facts.chatId),
            type: "dialog",
            lastInboundAt: Date.now(),
        }).catch(() => { });
    }
    if (!facts.callbackId && facts.text.trim() === "/models" && !facts.commentPostId) {
        if (await sendMaxModelsMenu(api, facts, token, accountId))
            return;
    }
    try {
        await runInbound(api, facts, token);
    }
    catch (err) {
        // A gateway-draining refusal happens before core adopted the turn: undo
        // the dedup mark so the queued retry is processed instead of ignored.
        if (isMaxGatewayDrainingError(err))
            unmarkDuplicate(facts.messageId);
        throw err;
    }
}
export default defineChannelPluginEntry({
    id: MAX_CHANNEL_ID,
    name: "MAX Messenger",
    description: "MAX Messenger channel plugin for OpenClaw",
    plugin: maxPlugin,
    registerCliMetadata(api) {
        api.registerCli(({ program }) => {
            program.command("max").description("MAX Messenger management");
        }, {
            descriptors: [
                {
                    name: "max",
                    description: "MAX Messenger management",
                    hasSubcommands: false,
                },
            ],
        });
    },
    async registerFull(api) {
        const cfg = api.config;
        const ids = listMaxAccountIds(cfg);
        const accounts = ids
            .map((id) => resolveAccount(cfg, id))
            .filter((account) => account.enabled);
        const configured = accounts.filter((account) => account.token);
        for (const account of accounts) {
            const warning = resolveGroupPolicyWarning({
                groupPolicy: account.groupPolicy,
                groupAllowFrom: account.groupAllowFrom,
            });
            if (warning)
                api.logger.warn(`[MAX] ${warning}`);
        }
        if (configured.length === 0) {
            api.logger.warn("[MAX] No token found, bot not initialized");
        }
        // The channel gateway lifecycle (gateway.startAccount) owns bot startup;
        // here we expose the inbound handler, tools and per-account webhook routes.
        setMaxUpdateHandler((update, handlerToken, handlerAccountId) => handleUpdate(api, update, handlerToken, handlerAccountId ?? DEFAULT_ACCOUNT_ID));
        // Agent tool: send a file into the current MAX chat.
        api.registerTool((toolCtx) => createMaxSendFileTool(toolCtx));
        const webhookQueues = new Map();
        setMaxWebhookConsumerStarter((id) => webhookQueues.get(id)?.start());
        for (const account of configured) {
            const accountId = account.accountId ?? DEFAULT_ACCOUNT_ID;
            const token = account.token;
            if (account.transport !== "webhook" || !account.webhookUrl)
                continue;
            // Durable journal before the webhook ACK + ordered per-chat queue.
            const journal = await openMaxUpdateJournal({ accountId, warn: (m) => api.logger.warn(m) });
            const queue = new MaxWebhookQueue({
                journal,
                // Dispatch runs from the queue consumer started by the account task
                // (gateway.startAccount), never from the HTTP request context.
                handler: (update) => handleUpdate(api, update, token, accountId),
                log: api.logger,
            });
            webhookQueues.set(accountId, queue);
            for (const entry of await journal.listPending()) {
                queue.enqueue({ key: entry.key, file: entry.file, update: entry.update });
            }
            registerPluginHttpRoute({
                path: account.webhookPath,
                auth: "plugin",
                match: "exact",
                pluginId: "max",
                source: "max-webhook",
                accountId,
                replaceExisting: true,
                throwOnFailure: true,
                log: (msg) => api.logger.warn(`[MAX] webhook route: ${msg}`),
                handler: async (req, res) => {
                    try {
                        if (account.webhookSecret) {
                            const header = req.headers["x-max-bot-api-secret"];
                            const provided = Array.isArray(header) ? header[0] : header;
                            const expected = String(account.webhookSecret);
                            const authorized = typeof provided === "string" &&
                                provided.length === expected.length &&
                                timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
                            if (!authorized) {
                                res.statusCode = 403;
                                res.end("forbidden");
                                return true;
                            }
                        }
                        const body = await new Promise((resolve, reject) => {
                            let data = "";
                            req.on("data", (chunk) => (data += chunk));
                            req.on("end", () => resolve(data));
                            req.on("error", reject);
                        });
                        let update;
                        try {
                            update = JSON.parse(body);
                        }
                        catch {
                            res.statusCode = 400;
                            res.end("bad request");
                            return true;
                        }
                        if (!update || typeof update !== "object") {
                            res.statusCode = 400;
                            res.end("bad request");
                            return true;
                        }
                        // Dedupe tombstones + durable append happen BEFORE the HTTP 200:
                        // a crash after ACK still replays the update after restart.
                        const key = maxUpdateKey(update);
                        if (key && journal.isCompleted(key)) {
                            res.statusCode = 200;
                            res.end("ok");
                            return true;
                        }
                        const appended = await journal.append(update, key);
                        res.statusCode = 200;
                        res.end("ok");
                        queue.enqueue({ key: appended.key, file: appended.file, update });
                        return true;
                    }
                    catch (err) {
                        api.logger.error("[MAX] Webhook error: " + sanitizeMaxErrorForLog(err));
                        if (!res.headersSent) {
                            res.statusCode = 500;
                            res.end("error");
                        }
                        return true;
                    }
                },
            });
        }
    },
});
//# sourceMappingURL=index.js.map