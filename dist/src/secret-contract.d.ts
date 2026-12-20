/**
 * Adapted from aspalagin/openclaw-max src/secret-contract.ts (MIT).
 *
 * SecretRef contract of the MAX channel. `secretTargetRegistryEntries` tells
 * `openclaw secrets configure/apply/audit` which options may hold a SecretRef;
 * `collectRuntimeConfigAssignments` tells the gateway which of them each
 * account uses, so it resolves them into the runtime snapshot before the
 * account starts and isolates an account whose ref does not resolve (owner
 * `max:<accountId>`). Loaded from `secret-contract-api.js` before the plugin
 * runtime: keep this module free of runtime imports.
 */
import { type ResolverContext, type SecretDefaults } from 'openclaw/plugin-sdk/channel-secret-basic-runtime';
/** Options accepting a SecretRef, at the channel level and under accounts.<id>. */
export declare const MAX_SECRET_FIELDS: readonly ["token", "botToken", "webhookSecret", "httpProxy"];
export type MaxSecretField = (typeof MAX_SECRET_FIELDS)[number];
export declare const secretTargetRegistryEntries: import("openclaw/plugin-sdk/channel-secret-basic-runtime").SecretTargetRegistryEntry[];
/**
 * Register every SecretRef the enabled MAX accounts read. A channel-level
 * value belongs to the default account and, for httpProxy only, to each named
 * account that does not set its own; the other options are per-bot.
 */
export declare function collectRuntimeConfigAssignments(params: {
    config: {
        channels?: Record<string, unknown>;
    };
    defaults?: SecretDefaults;
    context: ResolverContext;
}): void;
/** Channel secrets adapter (ChannelPlugin.secrets) and secret-contract-api.js export. */
export declare const maxChannelSecrets: {
    secretTargetRegistryEntries: import("openclaw/plugin-sdk/channel-secret-basic-runtime").SecretTargetRegistryEntry[];
    collectRuntimeConfigAssignments: typeof collectRuntimeConfigAssignments;
};
//# sourceMappingURL=secret-contract.d.ts.map