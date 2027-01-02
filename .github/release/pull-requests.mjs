import { GitHub, Manifest } from "release-please";
import { releasePaths } from "./paths.ts";

const [owner, repo] = process.env.GITHUB_REPOSITORY.split("/");
const github = await GitHub.create({ owner, repo, token: process.env.GITHUB_TOKEN });

// Expand paths before Release Please splits commits and applies each package's
// last release boundary. Leave tags, versions and changelogs to the manifest.
const commits = github.mergeCommitIterator.bind(github);
github.mergeCommitIterator = async function* (branch, options) {
  for await (const commit of commits(branch, options)) {
    yield commit.files ? { ...commit, files: releasePaths(commit.files) } : commit;
  }
};
const manifest = await Manifest.fromManifest(github, process.env.GITHUB_REF_NAME);
await manifest.createPullRequests();
