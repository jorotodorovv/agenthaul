# Changelog

## [0.4.7](https://github.com/jorotodorovv/agenthaul/compare/v0.4.6...v0.4.7) (2026-12-28)


### Features

* **cli:** add guided project setup with agenthaul init ([a5d3379](https://github.com/jorotodorovv/agenthaul/commit/a5d3379115e8aa1fc98c7a81285359fd9cde1605))


### Bug Fixes

* **init:** address PR [#79](https://github.com/jorotodorovv/agenthaul/issues/79) review feedback and Bun 1.4.5 fresh config reloads ([1d095f7](https://github.com/jorotodorovv/agenthaul/commit/1d095f7d28f23902ad68bdc521a1d9e8faca1341))

## [0.4.6](https://github.com/jorotodorovv/agenthaul/compare/v0.4.5...v0.4.6) (2026-12-27)


### Features

* **phone:** adapt Android Quick Boot to snapshot read speed ([612b7c3](https://github.com/jorotodorovv/agenthaul/commit/612b7c3297c28dc3a42f70f3c9b0fecbe6ce1b8b))
* **phone:** adapt Android Quick Boot to snapshot read speed ([e116c51](https://github.com/jorotodorovv/agenthaul/commit/e116c51157ac53850fbc1d0ca619fb53b7996f75))
* **workspace:** add persistent workspace lifecycle and T3-on-Instabox guide ([41e26a7](https://github.com/jorotodorovv/agenthaul/commit/41e26a715cfc3dc7f8a2666c5949bcfb0f0b151c))


### Bug Fixes

* **dashboard:** remove legacy ledger entries from run history ([e1f4666](https://github.com/jorotodorovv/agenthaul/commit/e1f46669e51d6820b87270f8dbf95e9d23f7a6cf))
* **dashboard:** remove legacy ledger entries from run history ([409f1f2](https://github.com/jorotodorovv/agenthaul/commit/409f1f2c92b61ba83e18c05306f9473d58399ead))

## [0.4.5](https://github.com/jorotodorovv/agenthaul/compare/v0.4.4...v0.4.5) (2026-12-27)


### Features

* **workspace:** support explicit and idle-based suspension on Instabox ([#72](https://github.com/jorotodorovv/agenthaul/issues/72)) ([9a82cb7](https://github.com/jorotodorovv/agenthaul/commit/9a82cb709e38013544d500648e8c328cad3eef9b))

## [0.4.4](https://github.com/jorotodorovv/agenthaul/compare/v0.4.3...v0.4.4) (2026-12-25)


### Features

* **phone:** add named, versioned emulator snapshot library ([#63](https://github.com/jorotodorovv/agenthaul/issues/63)) ([a486fcb](https://github.com/jorotodorovv/agenthaul/commit/a486fcbca07aadb02811963cbf131e07b8e45ead))
* **phone:** add parallel flow sharding across cloud phones ([8af359b](https://github.com/jorotodorovv/agenthaul/commit/8af359bba58d0e3a7037acc395a0e277b6669445))
* **phone:** named, versioned emulator snapshot library ([944e499](https://github.com/jorotodorovv/agenthaul/commit/944e4992016ebb76f0fef1ad123e9e77cf84d35a))
* **phone:** parallel flow sharding across cloud phones ([025fe31](https://github.com/jorotodorovv/agenthaul/commit/025fe31aa30f4b8b2f8455e96930ddb99b449e44))


### Bug Fixes

* **phone:** address CodeRabbit review findings on flow sharding ([70586da](https://github.com/jorotodorovv/agenthaul/commit/70586da41f8380dc06af2a4c6575c5b5d95681ef))
* **phone:** address CodeRabbit review findings on snapshot library ([5e332b9](https://github.com/jorotodorovv/agenthaul/commit/5e332b9603a0ba2c9af58cac6005495671812f5b))
* **phone:** make MobileDevice.restoreQuickBootSnapshot optional ([936da7e](https://github.com/jorotodorovv/agenthaul/commit/936da7ec3e6cbfd3faf43f79f0234ee2f1312f2f))

## [0.4.3](https://github.com/jorotodorovv/agenthaul/compare/v0.4.2...v0.4.3) (2026-12-24)


### Features

* **phone:** harden Quick Boot, validated snapshots, offline Expo Go cache, and opt-in phone reuse ([d0f9af9](https://github.com/jorotodorovv/agenthaul/commit/d0f9af9893b9b649af85fcd20efe1dd9d09fa5b7))


### Bug Fixes

* **lease:** heartbeat machine leases, abort queued waiters cleanly, and surface queue progress ([c4faf90](https://github.com/jorotodorovv/agenthaul/commit/c4faf908c591b031e2e7d4c206a1057fe47e420f))
* **lease:** run lease commands within provider exec cap and deflake queue tests ([07b8906](https://github.com/jorotodorovv/agenthaul/commit/07b89063559e7f8dc828fd715c6a5a0d583b977e))
* **phone,lease:** address second CodeRabbit review findings ([cc6f175](https://github.com/jorotodorovv/agenthaul/commit/cc6f175f442a388974f9506bec2ddf04032adf74))
* **phone,lease:** retain fencing for background children, persist tombstones, check expo cache steps ([18cc4c3](https://github.com/jorotodorovv/agenthaul/commit/18cc4c31d5f4de02ca0cc539c6f91192caf11850))
* **phone:** address PR [#55](https://github.com/jorotodorovv/agenthaul/issues/55) review findings across boot, snapshots, pool, and MCP ([2e11e91](https://github.com/jorotodorovv/agenthaul/commit/2e11e91e4f0b183a5db4501bdd0351e55b3e593c))


### Performance Improvements

* **phone:** refresh images incrementally and trim bandwidth transfer ([a9e2ab1](https://github.com/jorotodorovv/agenthaul/commit/a9e2ab1c7fb87f8548326e8071725a08151dbab1))

## [0.4.2](https://github.com/jorotodorovv/agenthaul/compare/v0.4.1...v0.4.2) (2026-12-21)


### Features

* **dashboard,mcp:** extract optional @agenthaul/dashboard package ([a60a12f](https://github.com/jorotodorovv/agenthaul/commit/a60a12f6175234f17c3ae51a8dace562a81caa4e))
* **mcp:** add local dashboard, SQLite store, and global service ([a6ca9cc](https://github.com/jorotodorovv/agenthaul/commit/a6ca9cc18e340b5608bbd78e86f1f4fef0af908f))
* **mcp:** add local dashboard, SQLite store, and global service ([c72368b](https://github.com/jorotodorovv/agenthaul/commit/c72368bfc2bf380035970a45e45dcd9698aa2fdc))
* **publish:** add GitHub PR Artifacts sink ([eff47c0](https://github.com/jorotodorovv/agenthaul/commit/eff47c0bf2228d1bb762740f6955d9eeff4a7eac))
* **publish:** add GitHub PR Artifacts sink ([060eb11](https://github.com/jorotodorovv/agenthaul/commit/060eb111010621ba6e30b638f4c6e1e57f16f338))


### Bug Fixes

* **dashboard,mcp,core:** harden store validation, redaction, leases, and usage tracking ([5743c03](https://github.com/jorotodorovv/agenthaul/commit/5743c035830a574df9cb1588a5bbd0e9e12d59ca))
* **dashboard,mcp:** harden store, redaction, leases, and usage tracking ([ad6d0c5](https://github.com/jorotodorovv/agenthaul/commit/ad6d0c567d4d61572ed8b560985ba95ab484be71))
* **mcp,usage:** confirm iOS cancellations and scope ledger sessions ([9193249](https://github.com/jorotodorovv/agenthaul/commit/919324929dacfee9208a01cd7090ada925a04c9e))

## [0.4.1](https://github.com/jorotodorovv/agenthaul/compare/v0.4.0...v0.4.1) (2026-12-18)


### Bug Fixes

* **mcp:** share trust across registered linked git worktrees ([adb6e36](https://github.com/jorotodorovv/agenthaul/commit/adb6e36be471d1c64f7eaafe48ba8c6c0d4862a0))
* **mcp:** share trust across registered linked git worktrees ([77a1cb1](https://github.com/jorotodorovv/agenthaul/commit/77a1cb1869e92ee2dac40efe4f15c2e5852d7809))

## [0.4.0](https://github.com/jorotodorovv/agenthaul/compare/v0.3.4...v0.4.0) (2026-12-18)


### ⚠ BREAKING CHANGES

* **mcp:** use an SDK client for listTools and callTool instead of server.listTools and server.handleLine. Stdio EOF now cancels pending requests.

### Features

* **mcp:** discover trusted projects and switch tools on workspace changes ([2c1d475](https://github.com/jorotodorovv/agenthaul/commit/2c1d475a4282cf23ff14357a341289616d6ea8e7))
* **mcp:** share trusted project workers over HTTP using the official SDK ([e27170b](https://github.com/jorotodorovv/agenthaul/commit/e27170bdbfc5ab0a216a38230b55ec449d4c39a2))
* **sdk:** separate typed project configs from the CLI and MCP runtime ([eb4c6c1](https://github.com/jorotodorovv/agenthaul/commit/eb4c6c1ebf2e10a955f61c0f61a67e3ee58d1c12))
* share one Agenthaul runtime across projects with a typed config SDK ([c42501d](https://github.com/jorotodorovv/agenthaul/commit/c42501d24fa48752d3107b1bbc0a05c55003420a))


### Bug Fixes

* **mcp:** validate custom tools once and simplify phone and job handling ([455e191](https://github.com/jorotodorovv/agenthaul/commit/455e1915cebff4a845cbad4bfb42b0bc9e9b9eb9))
* **mcp:** validate custom tools once and simplify phone and job handling ([c99b1f5](https://github.com/jorotodorovv/agenthaul/commit/c99b1f5c970cd472ad075352aa30a67f87d6d354))
* **release:** publish the configuration SDK independently ([37c92da](https://github.com/jorotodorovv/agenthaul/commit/37c92daa6dcc8667c442379ea2a46153c49326b4))
* **release:** publish the configuration SDK independently ([b696b2d](https://github.com/jorotodorovv/agenthaul/commit/b696b2d02f104eeb76da58d52ade9b8149b5e6bc))


### Code Refactoring

* **mcp:** replace handwritten protocol handling with the official SDK ([dcdbe3f](https://github.com/jorotodorovv/agenthaul/commit/dcdbe3f801e73dc36dac1a7a0b7ab7bf7b864285))

## [0.3.4](https://github.com/jorotodorovv/agenthaul/compare/v0.3.3...v0.3.4) (2026-12-18)


### Features

* **publish:** customize PR Markdown and group screenshots in galleries ([3c92dbb](https://github.com/jorotodorovv/agenthaul/commit/3c92dbbeb176225ba23ec043dc63c7f4bc37fdd6))
* **publish:** post agent-written Markdown with uploaded screenshots ([4e949b8](https://github.com/jorotodorovv/agenthaul/commit/4e949b868baf980972a2f0cf03e28875d1cc0498))

## [0.3.3](https://github.com/jorotodorovv/agenthaul/compare/v0.3.2...v0.3.3) (2026-12-18)


### Bug Fixes

* **mcp:** cap waitSeconds at 120s and auto-detach long tool calls ([063a215](https://github.com/jorotodorovv/agenthaul/commit/063a215eb83fc803822570cea4d7e873d350d773))
* **mcp:** cap waitSeconds at 120s and auto-detach long tool calls ([4cf1ff5](https://github.com/jorotodorovv/agenthaul/commit/4cf1ff5927f3053bd8c2294ba191bd55362c4286))
* **phone,mcp:** extend Quick Boot deadline and add async MCP jobs ([83c1ff2](https://github.com/jorotodorovv/agenthaul/commit/83c1ff2b47ea2e3ba063dc915f849ad01956ca40))
* **phone,mcp:** extend Quick Boot deadline and add async MCP jobs ([1cdc830](https://github.com/jorotodorovv/agenthaul/commit/1cdc83033cc6be0da9c35e83c0a0500f16a27425))

## [0.3.2](https://github.com/jorotodorovv/agenthaul/compare/v0.3.1...v0.3.2) (2026-12-17)


### Features

* **phone:** add per-stage verification timing and raise default Quick Boot timeout ([f3407c9](https://github.com/jorotodorovv/agenthaul/commit/f3407c98322da33cd43236b82c5eedea28b85762))
* **phone:** add per-stage verification timing and raise default Quick Boot timeout ([42c0a57](https://github.com/jorotodorovv/agenthaul/commit/42c0a5720574d1eaacb12d9e2512657c2f2d25c1))

## [0.3.1](https://github.com/jorotodorovv/agenthaul/compare/v0.3.0...v0.3.1) (2026-12-16)


### Features

* **cache:** add cache deploy command for Cloudflare Workers and R2 ([d2c8b5b](https://github.com/jorotodorovv/agenthaul/commit/d2c8b5b3f25cb3b48feea5515958610f8f39f1f5))
* **mcp:** add concurrent RPC dispatch, progress notifications, and publish/maestro/usage/cache tools ([c3b5055](https://github.com/jorotodorovv/agenthaul/commit/c3b50553a047762bfb3acdf4396f8180fb76c2bf))
* **mcp:** concurrent RPC dispatch, progress streaming, and publish/maestro/usage/cache tools ([2541f81](https://github.com/jorotodorovv/agenthaul/commit/2541f8109049315245f8c9977b1c5c0faf7e3991))


### Bug Fixes

* **phone:** harden cloud Android boot, Freestyle retries, and session tracking ([239664d](https://github.com/jorotodorovv/agenthaul/commit/239664dacf4c8224aa61d1581b0bd333f19e60a7))
* **phone:** harden cloud Android boot, Freestyle retries, and session tracking ([4acc410](https://github.com/jorotodorovv/agenthaul/commit/4acc4109d9d74f5805d078589e0c8f9412376335))

## [0.3.0](https://github.com/jorotodorovv/agenthaul/compare/v0.2.6...v0.3.0) (2026-12-15)


### ⚠ BREAKING CHANGES

* import providers from agenthaul/freestyle, agenthaul/instabox and agenthaul/ssh; persistent specs take id or name (no key).

### Features

* add Zod boundary validation, strict quality gates, incremental sync, and parallel checks ([6231b51](https://github.com/jorotodorovv/agenthaul/commit/6231b51a6dc1a2289ebf693c16cfa446c7672a79))
* add Zod validation, strict lint/knip/TS guardrails, incremental sync, and parallel checks ([aa6357b](https://github.com/jorotodorovv/agenthaul/commit/aa6357b88b333ca7119f3d3e952cb552a899ce81))
* agenthaul v0.1 - remote checks, cloud phone and artifact publishing ([7557212](https://github.com/jorotodorovv/agenthaul/commit/75572122550b0e310e4438eb0da2aa3d1be3fa5f))
* **cache:** add Turborepo remote cache and Cloudflare R2 template ([#12](https://github.com/jorotodorovv/agenthaul/issues/12)) ([03b625e](https://github.com/jorotodorovv/agenthaul/commit/03b625e19d72282c32bf32b54590f7a1e8651c37))
* **codespaces:** add GitHub Codespaces provider ([dfae291](https://github.com/jorotodorovv/agenthaul/commit/dfae291c04ae3f4d2e0fb6f4bd088131f5a88a5d))
* **codespaces:** add GitHub Codespaces provider ([31526d1](https://github.com/jorotodorovv/agenthaul/commit/31526d1e54510940063f5fda53b60c6f0240ae2a))
* **ios:** add batch CI runner contract and iOS simulator preset ([#8](https://github.com/jorotodorovv/agenthaul/issues/8)) ([39d98ec](https://github.com/jorotodorovv/agenthaul/commit/39d98ec0d492d71366f6c2b169d4997ba1803da1))
* **mcp:** add MCP stdio server, phone.prepare, phone verify, and custom tools ([#13](https://github.com/jorotodorovv/agenthaul/issues/13)) ([9b9aee3](https://github.com/jorotodorovv/agenthaul/commit/9b9aee37e7f0d88e78c74566520f79e2117507d8))
* **modal:** add Modal sandbox provider ([b7a40e1](https://github.com/jorotodorovv/agenthaul/commit/b7a40e1b1fcc934171a242349a799e1815028bc9))
* **modal:** add Modal sandbox provider ([3904e5d](https://github.com/jorotodorovv/agenthaul/commit/3904e5db2ce09cc1b444e1586e7feef3d3798d52))
* **reaper:** list and delete expired agenthaul-labelled machines ([6a7d661](https://github.com/jorotodorovv/agenthaul/commit/6a7d661d68d74350324b90544b03539efe70bc8e))
* **reaper:** list and delete expired agenthaul-labelled machines ([e9af095](https://github.com/jorotodorovv/agenthaul/commit/e9af095f29d7d85fa42577d3ad5a852c061640d4))
* **release:** mirror releases to GitHub Packages ([de73eb7](https://github.com/jorotodorovv/agenthaul/commit/de73eb7f52e25e882b9e05d4d3a92e0dfd447a99))
* **release:** mirror releases to GitHub Packages ([e7ddc33](https://github.com/jorotodorovv/agenthaul/commit/e7ddc3356e51ae8050a99e7278333b1ebccb6732))
* **sync:** add pre-upload secret scan before syncing working trees ([#25](https://github.com/jorotodorovv/agenthaul/issues/25)) ([a24aa91](https://github.com/jorotodorovv/agenthaul/commit/a24aa91d5fc5c6bf556eef15f5790386454816cc))
* **usage:** add local usage ledger and free-tier budget summary ([#19](https://github.com/jorotodorovv/agenthaul/issues/19)) ([050240e](https://github.com/jorotodorovv/agenthaul/commit/050240ee9df5cc7b077afeb659986d02156f3af0))


### Bug Fixes

* build dist on prepublish, bump 0.2.6 ([#9](https://github.com/jorotodorovv/agenthaul/issues/9)) ([0d6fd64](https://github.com/jorotodorovv/agenthaul/commit/0d6fd6479f49ce3ac2362489dcc601f04823c704))
* **instabox:** accept null operation error in API responses ([dc143e7](https://github.com/jorotodorovv/agenthaul/commit/dc143e785b531cea5cb2a0a65caede1357bc5dfb))
* **phone:** pass adb and type arguments through untouched; detect flows Maestro runs ([14f3598](https://github.com/jorotodorovv/agenthaul/commit/14f3598a098deec58dbe3021ddc8d4e2bac1db82))


### Code Refactoring

* own direct provider layer ([73752d6](https://github.com/jorotodorovv/agenthaul/commit/73752d6bd0248c0e3a41fd1b98fcfd564d45afbd))

## [0.2.5](https://github.com/jorotodorovv/agenthaul/compare/v0.2.4...v0.2.5) (2026-12-13)


### Features

* **sync:** add pre-upload secret scan before syncing working trees ([#25](https://github.com/jorotodorovv/agenthaul/pull/25)) ([a24aa91](https://github.com/jorotodorovv/agenthaul/commit/a24aa91d5fc5c6bf556eef15f5790386454816cc))
* **usage:** add local usage ledger and free-tier budget summary ([#19](https://github.com/jorotodorovv/agenthaul/issues/19), [#24](https://github.com/jorotodorovv/agenthaul/pull/24)) ([050240e](https://github.com/jorotodorovv/agenthaul/commit/050240ee9df5cc7b077afeb659986d02156f3af0))


### Bug Fixes

* **instabox:** accept null operation error in API responses ([#14](https://github.com/jorotodorovv/agenthaul/pull/14)) ([dc143e7](https://github.com/jorotodorovv/agenthaul/commit/dc143e785b531cea5cb2a0a65caede1357bc5dfb))

## [0.2.4](https://github.com/jorotodorovv/agenthaul/compare/v0.2.3...v0.2.4) (2026-12-13)


### Features

* **cache:** add Turborepo remote cache and Cloudflare R2 template ([#12](https://github.com/jorotodorovv/agenthaul/issues/12)) ([03b625e](https://github.com/jorotodorovv/agenthaul/commit/03b625e19d72282c32bf32b54590f7a1e8651c37))
* **ios:** add batch CI runner contract and iOS simulator preset ([#8](https://github.com/jorotodorovv/agenthaul/issues/8)) ([39d98ec](https://github.com/jorotodorovv/agenthaul/commit/39d98ec0d492d71366f6c2b169d4997ba1803da1))
* **mcp:** add MCP stdio server, phone.prepare, phone verify, and custom tools ([#13](https://github.com/jorotodorovv/agenthaul/issues/13)) ([9b9aee3](https://github.com/jorotodorovv/agenthaul/commit/9b9aee37e7f0d88e78c74566520f79e2117507d8))

## [0.2.3](https://github.com/jorotodorovv/agenthaul/compare/v0.2.2...v0.2.3) (2026-12-07)


### Features

* add Zod boundary validation, strict quality gates, incremental sync, and parallel checks ([6231b51](https://github.com/jorotodorovv/agenthaul/commit/6231b51a6dc1a2289ebf693c16cfa446c7672a79))
* add Zod validation, strict lint/knip/TS guardrails, incremental sync, and parallel checks ([aa6357b](https://github.com/jorotodorovv/agenthaul/commit/aa6357b88b333ca7119f3d3e952cb552a899ce81))
* **codespaces:** add GitHub Codespaces provider ([dfae291](https://github.com/jorotodorovv/agenthaul/commit/dfae291c04ae3f4d2e0fb6f4bd088131f5a88a5d))
* **codespaces:** add GitHub Codespaces provider ([31526d1](https://github.com/jorotodorovv/agenthaul/commit/31526d1e54510940063f5fda53b60c6f0240ae2a))
* **modal:** add Modal sandbox provider ([b7a40e1](https://github.com/jorotodorovv/agenthaul/commit/b7a40e1b1fcc934171a242349a799e1815028bc9))
* **modal:** add Modal sandbox provider ([3904e5d](https://github.com/jorotodorovv/agenthaul/commit/3904e5db2ce09cc1b444e1586e7feef3d3798d52))
* **reaper:** list and delete expired agenthaul-labelled machines ([6a7d661](https://github.com/jorotodorovv/agenthaul/commit/6a7d661d68d74350324b90544b03539efe70bc8e))
* **reaper:** list and delete expired agenthaul-labelled machines ([e9af095](https://github.com/jorotodorovv/agenthaul/commit/e9af095f29d7d85fa42577d3ad5a852c061640d4))
