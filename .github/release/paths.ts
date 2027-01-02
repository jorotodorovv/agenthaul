/** Release Please matches package directories. Keep the real path for the CLI
 * and associate each shared file with the packages that consume it. */
export function releasePaths(files: readonly string[]): string[] {
  const paths = new Set(files);
  for (const file of files) {
    if (!file.startsWith("src/shared/")) continue;
    const relative = file.slice("src/shared/".length);
    if (relative.startsWith("sdk/") || relative.startsWith("dashboard/")) {
      paths.add(relative);
    } else {
      paths.add(`sdk/${relative}`);
      paths.add(`dashboard/${relative}`);
    }
  }
  return [...paths];
}
