export declare const MAX_JOURNAL_COMPLETED_TTL_MS: number;
export declare const MAX_JOURNAL_COMPLETED_MAX_ENTRIES = 5000;
export declare const MAX_JOURNAL_PENDING_MAX_ENTRIES = 2000;
export declare function resolveMaxJournalDir(accountId: string): string;
/** Stable dedupe key for an update; null when it cannot be derived. */
export declare function maxUpdateKey(update: any): string;
/** Chat lane key for ordered processing within one conversation. */
export declare function maxUpdateChatKey(update: any): string;
export type MaxPendingEntry = {
    file: string;
    key: string;
    update: any;
    receivedAt: number;
};
export declare class MaxUpdateJournal {
    readonly dir: string;
    private readonly opts;
    private completed;
    private pendingByKey;
    private seqCounter;
    constructor(dir: string, opts?: {
        now?: () => number;
        warn?: (msg: string) => void;
    });
    private now;
    init(): Promise<void>;
    private loadCompleted;
    private pruneCompleted;
    private saveCompleted;
    private readEntry;
    private indexPending;
    private prune;
    isCompleted(key: string): boolean;
    /** Persist an update before the webhook ACK. Returns the assigned key. */
    append(update: any, key?: string, fileOverride?: string): Promise<{
        key: string;
        file: string;
    }>;
    listPending(): Promise<MaxPendingEntry[]>;
    /** Mark an update handled: tombstone + delete the pending file. */
    complete(key: string, file?: string): Promise<void>;
    /** Drop a pending file without a tombstone (permanent failure, no retry). */
    discard(key: string, file?: string): Promise<void>;
}
export declare function openMaxUpdateJournal(params: {
    accountId: string;
    dir?: string;
    now?: () => number;
    warn?: (msg: string) => void;
}): Promise<MaxUpdateJournal>;
export declare function resetMaxUpdateJournalForTests(): void;
//# sourceMappingURL=update-journal.d.ts.map