# Changelog

## [0.1.27](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.26...@vanish/worker-v0.1.27) (2026-12-07)


### Bug Fixes

* extend sites by channel and keep keyless sites unframed ([#112](https://github.com/The-Vibe-Company/vanish/issues/112)) ([da72790](https://github.com/The-Vibe-Company/vanish/commit/da7279058c5ae5bae26e0ec495e785f51d0f4588))

## [0.1.26](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.25...@vanish/worker-v0.1.26) (2026-12-07)


### Bug Fixes

* find eligible Stripe webhook endpoints during deploy ([#110](https://github.com/The-Vibe-Company/vanish/issues/110)) ([6da4219](https://github.com/The-Vibe-Company/vanish/commit/6da42197bf1d30960930a9096a9d4c2f1446737b))

## [0.1.25](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.24...@vanish/worker-v0.1.25) (2026-12-07)


### Features

* **worker:** make the device frame opt-in with ?frame links and no toolbar ([#107](https://github.com/The-Vibe-Company/vanish/issues/107)) ([8556b46](https://github.com/The-Vibe-Company/vanish/commit/8556b46d2547ac2fb9aabbe5e186972e75d386d3))


### Bug Fixes

* **domains:** activate wildcard child routes without extra DNS ([#109](https://github.com/The-Vibe-Company/vanish/issues/109)) ([5708108](https://github.com/The-Vibe-Company/vanish/commit/570810886c2c7d62d80645fa7c3ca00a4a8e6786))
* resolve collection channels and expose site retention ([#103](https://github.com/The-Vibe-Company/vanish/issues/103)) ([e05cfee](https://github.com/The-Vibe-Company/vanish/commit/e05cfeecfaccfca9df7539b92eb993f6da572cf7))
* **worker:** harden org billing duplicate refunds, retries, and Stripe guards ([#105](https://github.com/The-Vibe-Company/vanish/issues/105)) ([bdd2231](https://github.com/The-Vibe-Company/vanish/commit/bdd2231c69c85e752f7be1d6c3f0d660bb78c596))

## [0.1.24](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.23...@vanish/worker-v0.1.24) (2026-12-06)


### Features

* add privacy-light site visit reporting ([#90](https://github.com/The-Vibe-Company/vanish/issues/90)) ([b735e0e](https://github.com/The-Vibe-Company/vanish/commit/b735e0e0f5d13c43ca7c478ebe28519822959583))
* **billing:** move Stripe subscriptions and billing to organizations ([#98](https://github.com/The-Vibe-Company/vanish/issues/98)) ([5331808](https://github.com/The-Vibe-Company/vanish/commit/53318087825608e556f73d10fcd467a6e9d0e74c))
* **collections:** add gallery collections API, host page, and CLI ([#96](https://github.com/The-Vibe-Company/vanish/issues/96)) ([5fff14f](https://github.com/The-Vibe-Company/vanish/commit/5fff14ff3bd90de318345531be96bfa121ed9b7d))
* **dashboard:** presentation, versions, visits, collections and org management ([#102](https://github.com/The-Vibe-Company/vanish/issues/102)) ([370ec13](https://github.com/The-Vibe-Company/vanish/commit/370ec135555135b9343d8cfcb7359518195adc13))
* presentation mode with device frames (vanish site --present) ([#92](https://github.com/The-Vibe-Company/vanish/issues/92)) ([e3e737a](https://github.com/The-Vibe-Company/vanish/commit/e3e737aed854d8fde9c3ffc9d9c188637ca310f8))
* **sites:** add deploy history and one-command rollback ([#94](https://github.com/The-Vibe-Company/vanish/issues/94)) ([005efbf](https://github.com/The-Vibe-Company/vanish/commit/005efbfdf1364d46fc507e487a894571c10f7af2))
* support durable demo retention and health ([#93](https://github.com/The-Vibe-Company/vanish/issues/93)) ([cffe8b8](https://github.com/The-Vibe-Company/vanish/commit/cffe8b8f513556e85ffd6f804628020a672eb5b9))
* support static mini-site routing ([#91](https://github.com/The-Vibe-Company/vanish/issues/91)) ([ba65d3e](https://github.com/The-Vibe-Company/vanish/commit/ba65d3ee6240799b73d74cbafc6808e50854f478))
* **worker:** add site platform schema, settings API, and serveSite extraction ([#88](https://github.com/The-Vibe-Company/vanish/issues/88)) ([bc5b436](https://github.com/The-Vibe-Company/vanish/commit/bc5b436de298c9a296c68bee46b4bac816ed61f1))
* **worker:** enforce slug namespace exclusivity in D1 triggers ([#101](https://github.com/The-Vibe-Company/vanish/issues/101)) ([8f3bdef](https://github.com/The-Vibe-Company/vanish/commit/8f3bdefa5e8adff34988651811624821808abfdc))
* **worker:** organizations own sites, files, domains, keys and the plan ([#95](https://github.com/The-Vibe-Company/vanish/issues/95)) ([b5af0b6](https://github.com/The-Vibe-Company/vanish/commit/b5af0b600b96a97616523a7a5b66e67fb7ffdd40))


### Bug Fixes

* **worker:** harden presentation shell and neutralize the access gate ([#100](https://github.com/The-Vibe-Company/vanish/issues/100)) ([4861bcf](https://github.com/The-Vibe-Company/vanish/commit/4861bcf0f4a6ac7484f30eeb93c72f488246dd35))

## [0.1.23](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.22...@vanish/worker-v0.1.23) (2026-11-01)


### Features

* **access:** protect files and restrict sites and files to allowed emails ([#79](https://github.com/The-Vibe-Company/vanish/issues/79)) ([4bd0daa](https://github.com/The-Vibe-Company/vanish/commit/4bd0daa2ae33037dd1c8a6f8ef4b122ad789d7d6))
* **analytics:** add PostHog to vanish.sh landing and dashboard ([#73](https://github.com/The-Vibe-Company/vanish/issues/73)) ([d55fefa](https://github.com/The-Vibe-Company/vanish/commit/d55fefaec1d4e2d851ca9c3508b542315501e6ee))
* **api:** add bearer-protected user stats endpoint ([#74](https://github.com/The-Vibe-Company/vanish/issues/74)) ([aa0c73f](https://github.com/The-Vibe-Company/vanish/commit/aa0c73fad05248e49be115f4c0c2cdd2270b047e))
* **dashboard:** neutral shadcn-style restyle ([#84](https://github.com/The-Vibe-Company/vanish/issues/84)) ([3869382](https://github.com/The-Vibe-Company/vanish/commit/38693827bf2de136ab353266251da5a8d5b374f9))
* **dashboard:** restyle dashboard as the enamel station sign ([#76](https://github.com/The-Vibe-Company/vanish/issues/76)) ([46bb1df](https://github.com/The-Vibe-Company/vanish/commit/46bb1dfe28db815f8d61fb4e2952db5857df9fc6))
* **handoff:** add custom domains and protected previews ([#70](https://github.com/The-Vibe-Company/vanish/issues/70)) ([25f7cb9](https://github.com/The-Vibe-Company/vanish/commit/25f7cb9ace3c9506724aee3a514952f1b596041f))
* **landing:** hero on the board, illustrated steps, simpler ticket ([#83](https://github.com/The-Vibe-Company/vanish/issues/83)) ([8ae0d0e](https://github.com/The-Vibe-Company/vanish/commit/8ae0d0eab6972cbb58fee62a62a77ce83d598fca))
* **landing:** motion and polish on the notice-board landing ([#82](https://github.com/The-Vibe-Company/vanish/issues/82)) ([8f01145](https://github.com/The-Vibe-Company/vanish/commit/8f01145ea5ec8f69919a89d0da9f11a36ba8663c))
* **landing:** notice-board landing told as a before / after ([#81](https://github.com/The-Vibe-Company/vanish/issues/81)) ([7b69a45](https://github.com/The-Vibe-Company/vanish/commit/7b69a45b4fd40753fd0df9972b4465f89eec7c7a))
* **landing:** redesign landing as a pneumatic tube station ([#78](https://github.com/The-Vibe-Company/vanish/issues/78)) ([c354bb0](https://github.com/The-Vibe-Company/vanish/commit/c354bb0e3bc9ead407b8f0280f769f2efcf035e4))
* **landing:** redesign landing as the enamel station sign ([#75](https://github.com/The-Vibe-Company/vanish/issues/75)) ([9176545](https://github.com/The-Vibe-Company/vanish/commit/9176545087121c7b84d0509781ea5bf162edcdb3))
* **landing:** redesign the homepage as "half-life", a paper-and-ink product shot ([#86](https://github.com/The-Vibe-Company/vanish/issues/86)) ([e1a0273](https://github.com/The-Vibe-Company/vanish/commit/e1a02731113b2da1476441ea6baf3dbdcf00354b))
* **landing:** share image for Open Graph and Twitter cards ([#85](https://github.com/The-Vibe-Company/vanish/issues/85)) ([23b00c5](https://github.com/The-Vibe-Company/vanish/commit/23b00c5d17167959bebb0da242a7e650907b192d))
* **limits:** increase anonymous limits to 300 MB ([#72](https://github.com/The-Vibe-Company/vanish/issues/72)) ([5cfe8c5](https://github.com/The-Vibe-Company/vanish/commit/5cfe8c55c073f362ff2866c622c62df36e564cae))
* **pro:** add 10GB plan and responsive dashboard ([#68](https://github.com/The-Vibe-Company/vanish/issues/68)) ([83a85e7](https://github.com/The-Vibe-Company/vanish/commit/83a85e7d50b06fcc7a95d97ad3592fc73124eada))
* **web:** redesign landing page and dashboard ([#65](https://github.com/The-Vibe-Company/vanish/issues/65)) ([5b0515f](https://github.com/The-Vibe-Company/vanish/commit/5b0515f212f608f26e67c60df7c78a0399cea376))


### Bug Fixes

* **dashboard:** cover mobile sticky nav chrome ([#69](https://github.com/The-Vibe-Company/vanish/issues/69)) ([fb88169](https://github.com/The-Vibe-Company/vanish/commit/fb88169472ff750c3da2f0e43dbe3bcbfc2a021e))


### Reverts

* enamel landing and dashboard redesign ([#75](https://github.com/The-Vibe-Company/vanish/issues/75), [#76](https://github.com/The-Vibe-Company/vanish/issues/76)) ([#77](https://github.com/The-Vibe-Company/vanish/issues/77)) ([0f879eb](https://github.com/The-Vibe-Company/vanish/commit/0f879eba37756c1727043c785d22b9ab80f11329))

## [0.1.22](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.21...@vanish/worker-v0.1.22) (2026-06-04)


### Bug Fixes

* **worker:** remove branding overlay ([f9a60d9](https://github.com/The-Vibe-Company/vanish/commit/f9a60d98690ef043f18ad1a632501a3306553c20))

## [0.1.21](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.20...@vanish/worker-v0.1.21) (2026-05-29)


### Features

* **worker:** improve branding overlay readability ([#60](https://github.com/The-Vibe-Company/vanish/issues/60)) ([a28f8bf](https://github.com/The-Vibe-Company/vanish/commit/a28f8bf6d38e57ce8bf69be251c762766c66fb6d))

## [0.1.20](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.19...@vanish/worker-v0.1.20) (2026-05-29)


### Features

* **worker:** allow hiding branding overlay ([#58](https://github.com/The-Vibe-Company/vanish/issues/58)) ([0142997](https://github.com/The-Vibe-Company/vanish/commit/01429976cecdf709366d27b7f3e8488add7f6fb5))

## [0.1.19](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.18...@vanish/worker-v0.1.19) (2026-05-28)


### Features

* **worker:** add branded expiry overlay ([#56](https://github.com/The-Vibe-Company/vanish/issues/56)) ([4638b2a](https://github.com/The-Vibe-Company/vanish/commit/4638b2aa3db458e5673b4ac9bdc482a2d50b3fd2))

## [0.1.18](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.17...@vanish/worker-v0.1.18) (2026-05-11)


### Bug Fixes

* **billing:** reconcile active stripe subscriptions ([#54](https://github.com/The-Vibe-Company/vanish/issues/54)) ([3137fc7](https://github.com/The-Vibe-Company/vanish/commit/3137fc7502d0734346a106ab7b5cbaa1e2b9ea47))

## [0.1.17](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.16...@vanish/worker-v0.1.17) (2026-05-10)


### Bug Fixes

* **worker:** apply D1 migrations in release ([#52](https://github.com/The-Vibe-Company/vanish/issues/52)) ([b1dff64](https://github.com/The-Vibe-Company/vanish/commit/b1dff64955f210106bd6bd3342e663eef02035eb))

## [0.1.16](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.15...@vanish/worker-v0.1.16) (2026-05-10)


### Features

* **agent-ready:** harden handoff flows ([#48](https://github.com/The-Vibe-Company/vanish/issues/48)) ([f7bfe19](https://github.com/The-Vibe-Company/vanish/commit/f7bfe197f93f10eb04d362d452e5bb84505cc85e))
* **auth:** rotate web api keys on login ([#49](https://github.com/The-Vibe-Company/vanish/issues/49)) ([0cdb8ab](https://github.com/The-Vibe-Company/vanish/commit/0cdb8abf3d0ee9d16eb4cd1b843f3baaa36f648f))
* **landing:** improve agent-first landing page ([#51](https://github.com/The-Vibe-Company/vanish/issues/51)) ([17ff2f6](https://github.com/The-Vibe-Company/vanish/commit/17ff2f6e6e615781105443119eeb46426d5f751b))

## [0.1.15](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.14...@vanish/worker-v0.1.15) (2026-05-10)


### Features

* **landing:** redesign / with hero terminal and v1 design system ([#46](https://github.com/The-Vibe-Company/vanish/issues/46)) ([d630c63](https://github.com/The-Vibe-Company/vanish/commit/d630c631b0b45b349a29cce9f48ab0068444efbd))
* **site:** add vanish logo lockup ([#45](https://github.com/The-Vibe-Company/vanish/issues/45)) ([2f12eb6](https://github.com/The-Vibe-Company/vanish/commit/2f12eb6f73b642973b28835f61b5071c156f3d03))

## [0.1.14](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.13...@vanish/worker-v0.1.14) (2026-05-10)


### Bug Fixes

* **auth:** redirect sign-in to dashboard ([#43](https://github.com/The-Vibe-Company/vanish/issues/43)) ([cc11c8d](https://github.com/The-Vibe-Company/vanish/commit/cc11c8ddd0bd4406c85aae0dec9dc309ccde2f7b))
* **dashboard:** stop mini-sites refresh loop ([#42](https://github.com/The-Vibe-Company/vanish/issues/42)) ([5df73e3](https://github.com/The-Vibe-Company/vanish/commit/5df73e3679b10fd50e73d8ab508a25079cdd475f))

## [0.1.13](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.12...@vanish/worker-v0.1.13) (2026-05-10)


### Features

* **dashboard:** redesign /dashboard with sidebar nav and live UI ([#41](https://github.com/The-Vibe-Company/vanish/issues/41)) ([9317e02](https://github.com/The-Vibe-Company/vanish/commit/9317e024492f5312d1257e975ebbd2ddc5dad15e))
* **product:** improve vanish activation loop ([#39](https://github.com/The-Vibe-Company/vanish/issues/39)) ([d2c9b3b](https://github.com/The-Vibe-Company/vanish/commit/d2c9b3bda14020f60997cfa019b8dba77f63bfaa))

## [0.1.12](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.11...@vanish/worker-v0.1.12) (2026-05-10)


### Features

* **landing:** redesign as agent-first mini-site distribution channel ([#37](https://github.com/The-Vibe-Company/vanish/issues/37)) ([f5b74c9](https://github.com/The-Vibe-Company/vanish/commit/f5b74c906ad04dd70091415b2e79befce20748d5))

## [0.1.11](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.10...@vanish/worker-v0.1.11) (2026-05-10)


### Miscellaneous Chores

* **@vanish/worker:** Synchronize vanish versions

## [0.1.10](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.9...@vanish/worker-v0.1.10) (2026-05-10)


### Features

* **sites:** update sites and readable subdomains ([#32](https://github.com/The-Vibe-Company/vanish/issues/32)) ([68040a7](https://github.com/The-Vibe-Company/vanish/commit/68040a75c6bdb277bfd283474154bbd7a40d0067))

## [0.1.9](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.8...@vanish/worker-v0.1.9) (2026-05-10)


### Features

* **sites:** add temporary static mini-sites ([#30](https://github.com/The-Vibe-Company/vanish/issues/30)) ([076c3e4](https://github.com/The-Vibe-Company/vanish/commit/076c3e403bf7a141343ee48fbb503d45b3d928c1))

## [0.1.8](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.7...@vanish/worker-v0.1.8) (2026-02-18)


### Features

* add curl/API docs, API key guide, and web dashboard ([#28](https://github.com/The-Vibe-Company/vanish/issues/28)) ([9cc85c8](https://github.com/The-Vibe-Company/vanish/commit/9cc85c868599b5f3af4ca22708a3aaeb682b5e60))

## [0.1.7](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.6...@vanish/worker-v0.1.7) (2026-02-18)


### Features

* overhaul tier system with image-only anonymous, 48h free, and custom TTL for Pro ([#26](https://github.com/The-Vibe-Company/vanish/issues/26)) ([50a8102](https://github.com/The-Vibe-Company/vanish/commit/50a810276b57a6e64937b21ec5ce9e77bc265ac7))

## [0.1.6](https://github.com/The-Vibe-Company/vanish/compare/@vanish/worker-v0.1.5...@vanish/worker-v0.1.6) (2026-02-18)


### Features

* add interactive terminal animation to landing page ([#23](https://github.com/The-Vibe-Company/vanish/issues/23)) ([fb0a2fc](https://github.com/The-Vibe-Company/vanish/commit/fb0a2fcb05e5255d3271a0fb30798b42b2f78998))
* add landing page at root route ([#15](https://github.com/The-Vibe-Company/vanish/issues/15)) ([d2e2fa4](https://github.com/The-Vibe-Company/vanish/commit/d2e2fa43411f10d6eb08947f06bfcd4f78a1b491))
* anonymous 2MB limit + rate limiting ([#17](https://github.com/The-Vibe-Company/vanish/issues/17)) ([da63b08](https://github.com/The-Vibe-Company/vanish/commit/da63b085a1a962b666e01213f90b1f8eeedd56fc))
* enforce total storage quota per user tier ([#20](https://github.com/The-Vibe-Company/vanish/issues/20)) ([00d73a0](https://github.com/The-Vibe-Company/vanish/commit/00d73a0e2192b2f90c94d888225a7e1e751fcb85))
* include file extension in upload URLs ([#14](https://github.com/The-Vibe-Company/vanish/issues/14)) ([6fe2b5c](https://github.com/The-Vibe-Company/vanish/commit/6fe2b5cb4ba68a18a15eb94f9afc123bb002953c))


### Bug Fixes

* update API key prefix check from tshot_ to vnsh_ ([#13](https://github.com/The-Vibe-Company/vanish/issues/13)) ([1797ab0](https://github.com/The-Vibe-Company/vanish/commit/1797ab0f97a46e62a12db283c2365a2d653d99a4))
