import { expect, test } from "bun:test";
import { releasePaths } from "../.github/release/paths.js";

test("shared contracts participate in releases for their consumers", () => {
  const paths = releasePaths(["src/shared/sdk/phone.ts", "src/shared/dashboard/views.ts", "src/shared/usage.ts"]);
  expect(paths.filter(path => path.startsWith("sdk/"))).toEqual(["sdk/phone.ts", "sdk/usage.ts"]);
  expect(paths.filter(path => path.startsWith("dashboard/"))).toEqual(["dashboard/views.ts", "dashboard/usage.ts"]);
  expect(paths.filter(path => path.startsWith("src/"))).toHaveLength(3);
});

test("ordinary paths, overlapping names and empty commits keep their original scope", () => {
  const files = ["src/core/usage.ts", "src/shared-extra/file.ts", "sdk/package.json", "dashboard/src/index.ts"];
  expect(releasePaths(files)).toEqual(files);
  expect(releasePaths([])).toEqual([]);
});
