/**
 * Ordered per-chat inbound queue for webhook updates, backed by the durable
 * update journal: updates of one chat are processed strictly in arrival order,
 * up to MAX_WEBHOOK_LANES chats in parallel. A gateway-draining refusal keeps
 * the entry pending and retries after the gateway returns; other processing
 * errors are logged and the entry is completed (no infinite retry loop).
 */
import type { MaxUpdateJournal } from "./update-journal.js";
export declare const MAX_WEBHOOK_LANES = 4;
export type WebhookQueueEntry = {
    key: string;
    file?: string;
    update: any;
};
export type WebhookHandler = (update: any) => Promise<void>;
export declare class MaxWebhookQueue {
    private readonly params;
    private lanes;
    private active;
    private retryTimers;
    private stopped;
    constructor(params: {
        journal: MaxUpdateJournal;
        handler: WebhookHandler;
        log?: {
            info?: (m: string) => void;
            warn?: (m: string) => void;
            error?: (m: string) => void;
        };
        maxLanes?: number;
        drainSignal?: AbortSignal;
    });
    /** Add one entry (already persisted in the journal) to its chat lane. */
    enqueue(entry: WebhookQueueEntry): void;
    private pump;
    private run;
    private retryLater;
    /** Stop timers; pending entries stay in the journal for the next start. */
    stop(): void;
}
//# sourceMappingURL=consumers.d.ts.map