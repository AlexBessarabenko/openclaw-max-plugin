/**
 * MAX channel post comments (text only). Comments are addressed by the post
 * mid, never by the channel chat id alone.
 * Wire formats adapted from aspalagin/openclaw-max src/comments.ts / api/methods.ts (MIT).
 */
import { type FetchLike } from "./api.js";
import { toMaxMarkdown, resolveMaxTableMode } from "./format.js";
export type MaxCommentsConfig = {
    token: string;
    apiBaseUrl: string;
    fetchImpl: FetchLike;
    disableLinkPreview?: boolean;
};
export declare function commentMid(value: unknown): string;
export declare function sendMaxComment(cfg: MaxCommentsConfig, postId: string, text: string, opts?: {
    format?: "markdown" | "html";
    replyTo?: string | null;
    tableMode?: Parameters<typeof toMaxMarkdown>[1];
}): Promise<string>;
export declare function listMaxComments(cfg: MaxCommentsConfig, postId: string, params?: {
    count?: number;
    before?: number;
    after?: number;
}): Promise<any[]>;
export declare function getMaxComment(cfg: MaxCommentsConfig, postId: string, commentId: string): Promise<any>;
export declare function editMaxComment(cfg: MaxCommentsConfig, postId: string, commentId: string, text: string, format?: "markdown" | "html"): Promise<void>;
export declare function deleteMaxComment(cfg: MaxCommentsConfig, postId: string, commentId: string): Promise<void>;
/** Verify the post belongs to the target channel and is a post (not a comment). */
export declare function assertMaxCommentPost(cfg: MaxCommentsConfig, targetChatId: string, postId: string): Promise<void>;
export { resolveMaxTableMode };
//# sourceMappingURL=comments.d.ts.map