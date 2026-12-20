export type MaxChatEntry = {
    chatId: number;
    type: "dialog" | "chat" | "channel";
    title?: string;
    addedAt: number;
    lastInboundAt?: number;
    removedAt?: number;
};
export type MaxChatRegistryState = {
    chats: Record<string, MaxChatEntry>;
};
export declare function resolveMaxChatRegistryPath(accountId: string): string;
export declare function resetMaxChatRegistryForTests(): void;
export declare function getMaxChatRegistry(accountId: string): MaxChatRegistryState;
export declare function upsertMaxChat(accountId: string, entry: Partial<MaxChatEntry> & {
    chatId: number;
    type: MaxChatEntry["type"];
}): Promise<void>;
export declare function markMaxChatRemoved(accountId: string, chatId: number): Promise<void>;
/** Most recently active dialogs, newest first. */
export declare function recentMaxDialogs(accountId: string, limit?: number): number[];
//# sourceMappingURL=chat-registry.d.ts.map