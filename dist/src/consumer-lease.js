/**
 * Exclusive IPC names, not PID files: no expiry that might evict a live but
 * suspended consumer. Linux abstract sockets and Windows pipes disappear with
 * the process, including after SIGKILL.
 * Adapted from aspalagin/openclaw-max src/consumer-lease.ts (MIT).
 */
import { createHash } from "node:crypto";
import { createServer } from "node:net";
function leaseName(key) {
    const name = "openclaw-max-" + createHash("sha256").update(key).digest("hex");
    if (process.platform === "win32")
        return "\\\\.\\pipe\\" + name;
    if (process.platform === "linux")
        return "\0" + name;
    return "/tmp/" + name + ".sock";
}
async function listenLease(key, label) {
    const server = createServer((socket) => socket.destroy());
    await new Promise((resolve, reject) => {
        const onError = (err) => {
            server.off("listening", onListening);
            reject(new Error(`MAX ${label} consumer lock unavailable; check for another running gateway`, {
                cause: err,
            }));
        };
        const onListening = () => {
            server.off("error", onError);
            server.unref();
            resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        try {
            server.listen({ path: leaseName(key), exclusive: true }, onListening);
        }
        catch (err) {
            onError(err);
        }
    });
    return server;
}
function closeServer(server) {
    return new Promise((resolve) => server.close(() => resolve()));
}
/** Acquire one or more exclusive local consumer leases; release them all. */
export async function acquireMaxConsumerLeases(leases) {
    const held = [];
    try {
        for (const lease of leases) {
            held.push(await listenLease(lease.key, lease.label));
        }
    }
    catch (err) {
        await Promise.all(held.map((s) => closeServer(s)));
        throw err;
    }
    return async () => {
        await Promise.all(held.map((s) => closeServer(s)));
    };
}
//# sourceMappingURL=consumer-lease.js.map