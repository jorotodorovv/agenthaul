import type { PhoneConfig } from "./phone.js";

export const DEFAULT_QUICK_BOOT_TIMEOUT_SECONDS = 60;
export const DEFAULT_QUICK_BOOT_MIN_THROUGHPUT_MBPS = 64;

export function phoneDefaults<P, Device>(config: PhoneConfig<P, Device>) {
  return {
    avd: config.avd ?? "agenthaul_pixel",
    sdk: config.sdkDir ?? "/home/ubuntu/Android/Sdk",
    user: config.user ?? "ubuntu",
    quickBoot: config.quickBoot === false ? (false as const) : (config.quickBoot ?? "ready"),
    quickBootTimeoutSeconds: config.quickBootTimeoutSeconds ?? DEFAULT_QUICK_BOOT_TIMEOUT_SECONDS,
    quickBootMinThroughputMBps:
      config.quickBootMinThroughputMBps === false
        ? (false as const)
        : (config.quickBootMinThroughputMBps ?? DEFAULT_QUICK_BOOT_MIN_THROUGHPUT_MBPS),
    bootTimeoutSeconds: config.bootTimeoutSeconds ?? 300,
  };
}
