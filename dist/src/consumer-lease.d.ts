/** Acquire one or more exclusive local consumer leases; release them all. */
export declare function acquireMaxConsumerLeases(leases: Array<{
    key: string;
    label: string;
}>): Promise<() => Promise<void>>;
//# sourceMappingURL=consumer-lease.d.ts.map