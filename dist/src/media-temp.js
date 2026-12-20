/** Safe attachment names bound for the media store (no path traversal). */
import path from "node:path";
export function safeMaxMediaFilename(raw, fallback = "file") {
    const base = typeof raw === "string" ? path.basename(raw.replace(/\\/g, "/")) : "";
    const cleaned = base
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/[<>:"|?*]/g, "_")
        .trim()
        .slice(0, 120);
    return cleaned && cleaned !== "." && cleaned !== ".." ? cleaned : fallback;
}
//# sourceMappingURL=media-temp.js.map