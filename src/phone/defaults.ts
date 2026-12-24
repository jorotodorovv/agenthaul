import { quote } from "./host.js";
import type { PhoneConfig } from "./config.js";

export function phoneDefaults(config: PhoneConfig) {
  return {
    avd: config.avd ?? "agenthaul_pixel",
    sdk: config.sdkDir ?? "/home/ubuntu/Android/Sdk",
    user: config.user ?? "ubuntu",
    quickBoot: config.quickBoot === false ? (false as const) : (config.quickBoot ?? "ready"),
    quickBootTimeoutSeconds: config.quickBootTimeoutSeconds ?? 20,
    bootTimeoutSeconds: config.bootTimeoutSeconds ?? 300,
  };
}

/**
 * Run a script as the phone's Linux user (the AVD, Maestro and Expo Go cache live in its home),
 * starting in that user's home, since the caller's directory may be unreadable to it.
 */
export function asUser(user: string, script: string): string {
  const inHome = `cd "$HOME" 2>/dev/null || cd /; ${script}`;
  return `if [ "$(id -un)" = ${quote(user)} ]; then bash -c ${quote(inHome)}; else sudo -n -u ${quote(user)} -H bash -c ${quote(inHome)}; fi`;
}
