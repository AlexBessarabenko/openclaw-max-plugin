/**
 * MAX channel post comments (text only). Comments are addressed by the post
 * mid, never by the channel chat id alone.
 * Wire formats adapted from aspalagin/openclaw-max src/comments.ts / api/methods.ts (MIT).
 */
import { maxApiRequest } from "./api.js";
import { toMaxMarkdown, resolveMaxTableMode } from "./format.js";
export function commentMid(value) {
    if (typeof value !== "string" || !/^(?:mid\.)?[A-Za-z0-9_-]+$/.test(value)) {
        throw new Error("MAX comments require a valid string mid");
    }
    return value;
}
function commentBody(text, format, tableMode) {
    const formatted = format === "html" ? text : toMaxMarkdown(text, tableMode);
    if (!formatted.trim() || formatted.length > 4000) {
        throw new Error("MAX comments require 1–4000 characters of text");
    }
    return { text: formatted, format };
}
export async function sendMaxComment(cfg, postId, text, opts = {}) {
    const post = commentMid(postId);
    const format = opts.format ?? "markdown";
    const body = commentBody(text, format, opts.tableMode ? opts.tableMode : { tableMode: "auto" });
    if (opts.replyTo && opts.replyTo !== post) {
        body.link = { type: "reply", mid: commentMid(opts.replyTo) };
    }
    const res = await maxApiRequest({
        fetchImpl: cfg.fetchImpl,
        baseUrl: cfg.apiBaseUrl,
        token: cfg.token,
        method: "POST",
        path: `/messages/${encodeURIComponent(post)}/comments`,
        query: cfg.disableLinkPreview ? { disable_link_preview: true } : undefined,
        body,
    });
    const mid = res?.message?.body?.mid ?? res?.message?.id ?? res?.body?.mid;
    if (!mid)
        throw new Error("MAX comment sent but no message id was returned");
    return String(mid);
}
export async function listMaxComments(cfg, postId, params = {}) {
    const res = await maxApiRequest({
        fetchImpl: cfg.fetchImpl,
        baseUrl: cfg.apiBaseUrl,
        token: cfg.token,
        method: "GET",
        path: `/messages/${encodeURIComponent(commentMid(postId))}/comments`,
        query: params,
    });
    return Array.isArray(res?.messages) ? res.messages : [];
}
export async function getMaxComment(cfg, postId, commentId) {
    return maxApiRequest({
        fetchImpl: cfg.fetchImpl,
        baseUrl: cfg.apiBaseUrl,
        token: cfg.token,
        method: "GET",
        path: `/messages/${encodeURIComponent(commentMid(postId))}/comments/${encodeURIComponent(commentMid(commentId))}`,
    });
}
export async function editMaxComment(cfg, postId, commentId, text, format = "markdown") {
    await maxApiRequest({
        fetchImpl: cfg.fetchImpl,
        baseUrl: cfg.apiBaseUrl,
        token: cfg.token,
        method: "PUT",
        path: `/messages/${encodeURIComponent(commentMid(postId))}/comments`,
        query: { comment_id: commentMid(commentId) },
        body: commentBody(text, format, { tableMode: "auto" }),
    });
}
export async function deleteMaxComment(cfg, postId, commentId) {
    await maxApiRequest({
        fetchImpl: cfg.fetchImpl,
        baseUrl: cfg.apiBaseUrl,
        token: cfg.token,
        method: "DELETE",
        path: `/messages/${encodeURIComponent(commentMid(postId))}/comments`,
        query: { comment_id: commentMid(commentId) },
    });
}
/** Verify the post belongs to the target channel and is a post (not a comment). */
export async function assertMaxCommentPost(cfg, targetChatId, postId) {
    if (!/^-?\d+$/.test(targetChatId))
        throw new Error("MAX comments require a channel chat ID as target");
    const post = await maxApiRequest({
        fetchImpl: cfg.fetchImpl,
        baseUrl: cfg.apiBaseUrl,
        token: cfg.token,
        method: "GET",
        path: `/messages/${encodeURIComponent(commentMid(postId))}`,
    });
    const recipient = post?.recipient ?? {};
    if (recipient.chat_type !== "channel" ||
        String(recipient.chat_id) !== targetChatId ||
        recipient.post_id ||
        (post?.body?.mid && String(post.body.mid) !== postId)) {
        throw new Error("MAX threadId is not a post of the target channel");
    }
}
export { resolveMaxTableMode };
//# sourceMappingURL=comments.js.map