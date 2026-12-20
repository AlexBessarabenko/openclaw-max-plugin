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
import type { ChannelMessageActionAdapter } from "openclaw/plugin-sdk/channel-contract";
import { type ResolvedAccount } from "../channel.js";
export declare function resetActionChatCachesForTest(): void;
/** channels.max.actions.<name>: false disables; true/default enables; admin is opt-in. */
export declare function maxActionEnabled(account: ResolvedAccount, action: string): boolean;
export declare const maxMessageActions: ChannelMessageActionAdapter;
//# sourceMappingURL=actions.d.ts.map