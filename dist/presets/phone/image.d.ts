import type { Ctx, PhoneConfig } from "../../config.js";
/** The phone image setup script shipped with the package. */
export declare const IMAGE_SCRIPT: import("url").URL;
export interface SnapshotInfo {
    id: string;
    label: string;
}
/** The image behind the configured name, or undefined when there is none. */
export declare function currentSnapshot(config: PhoneConfig): Promise<SnapshotInfo | undefined>;
/**
 * Make sure the phone image exists and matches `image.label`. With onlyIfStale and not auto, a
 * stale image only produces a warning. Builds start from the current image when `reuse` says the
 * Android parts still match (fast), else from plain Ubuntu (about 6 minutes).
 */
export declare function ensureImage(config: PhoneConfig, ctx: Ctx, options?: {
    onlyIfStale?: boolean;
    auto?: boolean;
    full?: boolean;
}): Promise<void>;
