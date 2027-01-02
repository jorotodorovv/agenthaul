# Changelog

## [0.1.5](https://github.com/jorotodorovv/agenthaul/compare/dashboard-v0.1.4...dashboard-v0.1.5) (2027-01-02)


### Features

* **control-plane:** add Cloudflare Worker + SQLite DO dashboard and sync service ([6d58165](https://github.com/jorotodorovv/agenthaul/commit/6d581650bf8bc200d1c8c749886478107cd10989))
* **control-plane:** add optional Cloudflare Worker + SQLite DO dashboard and sync service ([29fcf68](https://github.com/jorotodorovv/agenthaul/commit/29fcf6894f521d8584331ad2c31f57e119536b1c))


### Bug Fixes

* **release:** share contracts across the runtime, SDK and dashboard ([c1729a0](https://github.com/jorotodorovv/agenthaul/commit/c1729a037853316ebf09d13610b3a73d25b99f94))
* **release:** share contracts and route changes to dependent packages ([123189b](https://github.com/jorotodorovv/agenthaul/commit/123189b086fd4255283c18454d66d8f8b860cad6))

## [0.1.4](https://github.com/jorotodorovv/agenthaul/compare/dashboard-v0.1.3...dashboard-v0.1.4) (2026-12-29)


### Features

* **dashboard:** add searchable run logs and dedicated views ([4f2365f](https://github.com/jorotodorovv/agenthaul/commit/4f2365f63abdf3c47c12d8b5fa3f5c822e832dc4))
* **dashboard:** add searchable run logs and dedicated views ([fb2d3d8](https://github.com/jorotodorovv/agenthaul/commit/fb2d3d88d0e20a172cdcfcce884c9cbebd669ebd))


### Bug Fixes

* **usage,ios:** meter GitHub Actions with macOS 10x multiplier and include active/thrown sessions ([#109](https://github.com/jorotodorovv/agenthaul/issues/109)) ([fcfe130](https://github.com/jorotodorovv/agenthaul/commit/fcfe130fa51a63886289ac09488833eaadaaa470))

## [0.1.3](https://github.com/jorotodorovv/agenthaul/compare/dashboard-v0.1.2...dashboard-v0.1.3) (2026-12-28)


### Bug Fixes

* **dashboard:** remove legacy ledger entries from run history ([e1f4666](https://github.com/jorotodorovv/agenthaul/commit/e1f46669e51d6820b87270f8dbf95e9d23f7a6cf))
* **dashboard:** remove legacy ledger entries from run history ([409f1f2](https://github.com/jorotodorovv/agenthaul/commit/409f1f2c92b61ba83e18c05306f9473d58399ead))

## [0.1.2](https://github.com/jorotodorovv/agenthaul/compare/dashboard-v0.1.1...dashboard-v0.1.2) (2026-12-25)


### Features

* **phone:** add named, versioned emulator snapshot library ([#63](https://github.com/jorotodorovv/agenthaul/issues/63)) ([a486fcb](https://github.com/jorotodorovv/agenthaul/commit/a486fcbca07aadb02811963cbf131e07b8e45ead))


### Bug Fixes

* **dashboard:** sync ledger runs and skip short secret redactions ([256e3f4](https://github.com/jorotodorovv/agenthaul/commit/256e3f4150b720454b5032584968c363a218a33a))
* **dashboard:** sync ledger runs and skip short secret redactions ([f63681e](https://github.com/jorotodorovv/agenthaul/commit/f63681e467b732c7fb1d57a0d48a46696a16d0cd))
* **phone:** address CodeRabbit review findings on snapshot library ([5e332b9](https://github.com/jorotodorovv/agenthaul/commit/5e332b9603a0ba2c9af58cac6005495671812f5b))

## [0.1.1](https://github.com/jorotodorovv/agenthaul/compare/dashboard-v0.1.0...dashboard-v0.1.1) (2026-12-24)


### Features

* **dashboard,mcp:** extract optional @agenthaul/dashboard package ([a60a12f](https://github.com/jorotodorovv/agenthaul/commit/a60a12f6175234f17c3ae51a8dace562a81caa4e))
* **mcp:** add local dashboard, SQLite store, and global service ([a6ca9cc](https://github.com/jorotodorovv/agenthaul/commit/a6ca9cc18e340b5608bbd78e86f1f4fef0af908f))


### Bug Fixes

* **dashboard,mcp,core:** harden store validation, redaction, leases, and usage tracking ([5743c03](https://github.com/jorotodorovv/agenthaul/commit/5743c035830a574df9cb1588a5bbd0e9e12d59ca))
* **dashboard,mcp:** harden store, redaction, leases, and usage tracking ([ad6d0c5](https://github.com/jorotodorovv/agenthaul/commit/ad6d0c567d4d61572ed8b560985ba95ab484be71))
* **dashboard:** sync ledger runs and skip short secret redactions ([256e3f4](https://github.com/jorotodorovv/agenthaul/commit/256e3f4150b720454b5032584968c363a218a33a))
* **dashboard:** sync ledger runs and skip short secret redactions ([f63681e](https://github.com/jorotodorovv/agenthaul/commit/f63681e467b732c7fb1d57a0d48a46696a16d0cd))
* **mcp,usage:** confirm iOS cancellations and scope ledger sessions ([9193249](https://github.com/jorotodorovv/agenthaul/commit/919324929dacfee9208a01cd7090ada925a04c9e))

## [0.1.1](https://github.com/jorotodorovv/agenthaul/compare/dashboard-v0.1.0...dashboard-v0.1.1) (2026-12-21)


### Features

* **dashboard,mcp:** extract optional @agenthaul/dashboard package ([a60a12f](https://github.com/jorotodorovv/agenthaul/commit/a60a12f6175234f17c3ae51a8dace562a81caa4e))
* **mcp:** add local dashboard, SQLite store, and global service ([a6ca9cc](https://github.com/jorotodorovv/agenthaul/commit/a6ca9cc18e340b5608bbd78e86f1f4fef0af908f))


### Bug Fixes

* **dashboard,mcp,core:** harden store validation, redaction, leases, and usage tracking ([5743c03](https://github.com/jorotodorovv/agenthaul/commit/5743c035830a574df9cb1588a5bbd0e9e12d59ca))
* **dashboard,mcp:** harden store, redaction, leases, and usage tracking ([ad6d0c5](https://github.com/jorotodorovv/agenthaul/commit/ad6d0c567d4d61572ed8b560985ba95ab484be71))
* **mcp,usage:** confirm iOS cancellations and scope ledger sessions ([9193249](https://github.com/jorotodorovv/agenthaul/commit/919324929dacfee9208a01cd7090ada925a04c9e))
