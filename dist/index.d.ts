import { type ResolvedAccount } from "./channel.js";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
export declare function resetMaxBotIdentityForTests(): void;
/**
 * Update types defined by the MAX API schema that are consumed by the
 * event-notification/registry layer (not by the agent pipeline).
 */
export declare const MAX_IGNORED_UPDATE_TYPES: readonly ["bot_stopped", "user_added", "user_removed", "dialog_cleared", "dialog_muted", "dialog_unmuted"];
/** Update types this channel handles. */
export declare const MAX_HANDLED_UPDATE_TYPES: readonly ["message_created", "message_edited", "message_callback", "bot_started", "message_removed", "comment_created", "comment_edited", "comment_removed", "bot_added", "bot_removed", "chat_title_changed", "bot_admin_permissions_changed", "dialog_removed", "bot_stopped", "user_added", "user_removed", "dialog_cleared", "dialog_muted", "dialog_unmuted"];
/** Shared update handler for webhook and polling transports. */
export declare function handleUpdate(api: OpenClawPluginApi, update: any, token: string, accountId?: string): Promise<void>;
declare const _default: {
    id: string;
    name: string;
    description: string;
    configSchema: import("node_modules/openclaw/dist/zod-schema.implicit-mentions-BaCldYtW.js").p;
    register: (api: OpenClawPluginApi) => void;
    channelPlugin: import("openclaw/plugin-sdk/channel-core").ChannelPlugin<ResolvedAccount, {
        ok: boolean;
        error?: string;
        bot?: {
            username?: string;
            name?: string;
        };
    }, unknown, 1>;
    setChannelRuntime?: (runtime: import("openclaw/plugin-sdk/channel-core").PluginRuntime) => void;
};
export default _default;
//# sourceMappingURL=index.d.ts.map