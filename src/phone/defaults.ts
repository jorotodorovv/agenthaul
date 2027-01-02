import { quote } from "./host.js";

export { phoneDefaults } from "../shared/sdk/defaults.js";

/**
 * Run a script as the phone's Linux user (the AVD, Maestro and Expo Go cache live in its home),
 * starting in that user's home, since the caller's directory may be unreadable to it.
 */
export function asUser(user: string, script: string): string {
  const inHome = `cd "$HOME" 2>/dev/null || cd /; ${script}`;
  return `if [ "$(id -un)" = ${quote(user)} ]; then bash -c ${quote(inHome)}; else sudo -n -u ${quote(user)} -H bash -c ${quote(inHome)}; fi`;
}
