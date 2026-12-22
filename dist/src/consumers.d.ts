/**
 * Ordered per-chat inbound queue for webhook updates, backed by the durable
 * update journal: updates of one chat are processed strictly in arrival order,
 * up to MAX_WEBHOOK_LANES chats in parallel.
 *
 * IMPORTANT: the gateway runs plugin HTTP handlers inside a request-scoped
 * root-work admission context. Work that starts from that context later fails
 * with GatewayDrainingError once the HTTP response is finished. Therefore the
 * route handler only persists + enqueues (push); the actual dispatch runs in a
 * consumer started by the account lifecycle (start()), outside any request.
 */
import type { MaxUpdateJournal } from "./update-journal.js";
export declare const MAX_WEBHOOK_LANES = 4;
export type WebhookQueueEntry = {
    key: string;
    file?: string;
    update: any;
};
export type WebhookHandler = (update: any) => Promise<void>;
/** True when err or one of its causes (up to 5 deep) is the gateway drain refusal. */
export declare function isMaxGatewayDrainingError(err: unknown): boolean;
export declare class MaxWebhookQueue {
    private readonly params;
    private lanes;
    private active;
    private retryTimers;
    private stopped;
    private started;
    private wake;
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
    /** Route handler side: persist already done; only buffer + wake the consumer. */
    enqueue(entry: WebhookQueueEntry): void;
    /** Start the consumer. MUST be called from the account task (gateway.startAccount), not from an HTTP handler. */
    start(): void;
    private notify;
    private waitForWork;
    private hasRunnableLane;
    private consumeLoop;
    private run;
    private retryLater;
    /** Stop timers; pending entries stay in the journal for the next start. */
    stop(): void;
}
//# sourceMappingURL=consumers.d.ts.map