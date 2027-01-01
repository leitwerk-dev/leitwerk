# Changelog

## 0.10.40 (2027-01-01)

ci(deps): update actions/upload-pages-artifact action to v5.0.1 (#345)

chore(deps): update dependency zensical to v0.1.7 (#346)

Source: 12de0a31a745cd10c71236eac98b5a87d29e25ce
Previous release: v0.10.38

## 0.10.38 (2026-12-31)

fix(deps): update runtime npm dependencies (#344)

Source: c882d1587ea12935c5fe8e8e2b290fe30fa8de71
Previous release: v0.10.37

## 0.10.37 (2026-12-29)

fix(deps): update runtime npm dependencies (#343)

Source: 2f7c393c1eac3ee9d24d5743ed583a2d0e14fdab
Previous release: v0.10.36

## 0.10.36 (2026-12-29)

fix(deps): update caddy:2 docker digest to ba5419d (#341)

Source: 2bdf45d260cc6fe267231de0f160cb426ed9e010
Previous release: v0.10.35

## 0.10.35 (2026-12-28)

fix(deps): update pi packages to ^1.12.0 (#339)

Source: 201dd90adf4b4aa2a7ddfe9f8a10f82166a83175
Previous release: v0.10.34

## 0.10.34 (2026-12-27)

fix(deps): update runtime npm dependencies (#338)

Source: 44b44c9604777b62d1197080f32d7b0caeb1f713
Previous release: v0.10.33

## 0.10.33 (2026-12-26)

fix(deps): update pi packages to ^1.8.0 (#266)

Source: 28c426ce366b10fcadafea6a8219ad886f8a76e8
Previous release: v0.10.32

## 0.10.32 (2026-12-26)

fix(processes): harden outcome schemas and recover parked MR repairs (#336)

Source: 24429fb7d2540230374e27f3b3f7ebc36faa7fb1
Previous release: v0.10.31

## 0.10.31 (2026-12-26)

refactor(ui): refine chronicle hierarchy, forms, and visual calm (#334)

Source: 8aa5c2bd311ff53bf4e3eb91fba3e1ee926661bd
Previous release: v0.10.30

## 0.10.30 (2026-12-25)

fix(coding): scope simplification turns to implementation changes (#337)

Source: f75d9cc899cefb9836820971c83b15e0212af8d5
Previous release: v0.10.29

## 0.10.29 (2026-12-23)

chore(deps): update dependency zensical to v0.1.6 (#335)

Source: 2a6f4265e511430025dbcc5c7979660cfb796143
Previous release: v0.10.28

## 0.10.28 (2026-12-18)

fix(deps): update runtime npm dependencies (#333)

Source: b337a4708d0fd99195cf9ddf082f44009df81037
Previous release: v0.10.27

## 0.10.27 (2026-12-17)

chore(deps): update dependency zensical to v0.1.5 (#332)

Source: eb3251cd5854ae7cfabdaf1ea8dd67f3caf899bf
Previous release: v0.10.26

## 0.10.26 (2026-12-16)

fix(deps): update runtime npm dependencies (#331)

Source: 975d0b8c255ca29b5dd9371ca593a294bf6ffb3e
Previous release: v0.10.25

## 0.10.25 (2026-12-16)

fix(github): recover pull request repairs after worker startup failures (#330)

Source: e6db2569f633f6400442036cbf3ec428159c2a17
Previous release: v0.10.24

## 0.10.24 (2026-12-16)

fix(ui): clarify supporting pages and mobile settings

Source: f8684928055853f4923476586576891ef5b403be
Previous release: v0.10.23

## 0.10.23 (2026-12-16)

fix(ui): keep Chronicle decisions and delivery evidence in view

feat(ui): preserve launcher drafts and simplify configuration

feat(processes): distinguish open decisions from external waits

Source: 1252049c97b721472f443dd9be13c49dd6e54bfa
Previous release: v0.10.20

## 0.10.20 (2026-12-16)

feat(dev-tools): run local extension builds in a private test session

fix(ui): refresh process results and keep row actions accessible

Source: dec0fd28e33147016335f841d63f79c550709b5f
Previous release: v0.10.18

## 0.10.18 (2026-12-16)

ci(release): verify npm publisher access before merging new packages

Source: 1f534f44592e844aa82f12752b50632fd31722d0
Previous release: v0.10.17

## 0.10.17 (2026-12-16)

ci(deps): update actions/setup-node action to v7.2.0 (#329)

Source: 16f3851502435c214024096d9eaa7db372b6a6b4
Previous release: v0.10.16

## 0.10.16 (2026-12-16)

refactor(dev-tools): replace custom api checker with API Extractor and remove export shims (#274)

refactor(test-support): relocate worker runtime harness and consolidate test helpers (#275)

refactor(server): merge worker-runners into server and move session-transfer helper (#276)

refactor(process-sdk)!: dissolve external-writes and watcher-utils packages (#277)

refactor(wiki): dissolve packages/wiki into domain, process-sdk, server, and ui (#278)

refactor(process-sdk)!: re-scope worker-protocol and evict extension helpers (#279)

refactor(core)!: clean dead code and single-caller shims (#280)

refactor(server): consolidate config validation into Valibot and infer server config types (#281)

refactor(server): simplify db repos with Drizzle JSON columns, returning updates, and db/migrations.ts (#282)

refactor(server): replace process_title_jobs SQLite poller with bounded in-memory queue (#283)

refactor(server): unify model-config parsers and eliminate Projected* mirrors (#284)

refactor(process-sdk): narrow CoreServerSetupDeps and prune dead mirror interfaces (#285)

refactor(protocol): split http-contracts DTOs from runtime parsers and consolidate domain contracts (#286)

refactor(server): decouple immediate launches from future-execution lifecycle (#289)

refactor(server): collapse Kubernetes API client layers and unify resource types (#290)

refactor(worker): unify tree-start planning and consolidate turn execution helpers (#292)

refactor(server): break supervisor ipc callback ring and consolidate supervisor micro-modules (#294)

refactor(server): eliminate ParsedInstanceTree duplication and PrimaryPathSnapshot build-and-strip (#295)

refactor(ui): simplify chronicle projection and consolidate ui micro-modules (#296)

refactor(ui): consolidate api client, focus trap, latest-request helper, and sidebar shell (#297)

refactor(server): collapse process-engine writes plumbing and micro-modules (#300)

refactor(process-sdk)!: compile declarative processes once at catalog load (#301)

refactor(process-sdk)!: replace fluent flows with typed turn definitions (#302)

refactor(server): replace process write and effect interpreters (#303)

refactor(ui): remove unused Chronicle components and client helpers (#305)

refactor(server): guard scheduled occurrences in SQLite writes (#306)

refactor(worker): use the reserved record through turn completion (#307)

refactor(ui): share schedule editing across launches and actions (#308)

refactor(ui): share Chronicle navigation and action state (#309)

refactor(server): share external subscription and queue handling (#310)

refactor(server): share launcher input handling and process route errors (#311)

refactor(server): resolve worker inputs from one process snapshot (#312)

refactor(api): inherit member classifications from their declarations (#313)

fix(server): resolve the model once per turn preparation (#315)

refactor(server): register host capabilities through typed SDK contracts (#318)

feat(dev-tools): simplify local core selection for extension authors (#317)

feat(auth): allow GitHub repository collaborators to sign in (#316)

fix(sandbox): align local scenarios with production workflows (#319)

fix(release): publish the latest validated main tip (#327)

Source: dc43730af5464640f42801c999164a89fec4edb6
Previous release: v0.5.34

## 0.5.34 (2026-12-14)

refactor: remove dead title runtime, unexported test helpers, and prod-tree fakes (#273)

Source: ac7ecc48832bbaebd5550011cc1f600a6670ec9a
Previous release: v0.5.33

## 0.5.33 (2026-12-13)

feat(github): add opt-in pull request reviewer (#256)

Source: 22d531a7a74a5475f8fb4809dd9e8c19027a32cf
Previous release: v0.5.32

## 0.5.32 (2026-12-13)

feat(sidebar): Group processes by type with scalable instance popovers (#261)

Source: ce3c72522352087760ce6fa1e10db8b69cf694ce
Previous release: v0.5.31

## 0.5.31 (2026-12-13)

fix(gitlab): automatically recover superseded CI repairs (#258)

Source: 6032ed92a0e333ca02ca3a10774557f1d2d2bc33
Previous release: v0.5.30

## 0.5.30 (2026-12-12)

feat(gitlab): support comment-driven and CI publication repairs (#257)

Source: db324b9932176d648802b4885e385b9f5b1a14fb
Previous release: v0.5.29

## 0.5.29 (2026-12-12)

feat(watchers): show health and recent discovery checks (#255)

Source: 6268fb05945ce75fba9e60ea30f2371bb49c400c
Previous release: v0.5.28

## 0.5.28 (2026-12-12)

feat(ui): show operator action labels and remove turn transition lines (#259)

Source: ec0d8acab4051651d0107147ba406132d75b3e49
Previous release: v0.5.27

## 0.5.27 (2026-12-11)

chore(deps): update dependency zensical to v0.1.4 (#272)

Source: e52f42126a7df0595f9d21fdd77d6a01b310e68c
Previous release: v0.5.26

## 0.5.26 (2026-12-12)

ci: allow more time for Playwright dependency downloads (#269)

Source: bfea5966332e00fa8aa8b18fcd4d9ef70975ec97
Previous release: v0.5.25

## 0.5.25 (2026-12-09)

fix(deps): update runtime npm dependencies (#270)

Source: 50c990b2e7406d7dd72935307a57dd36f384bed4
Previous release: v0.5.24

## 0.5.24 (2026-12-08)

fix(ui): keep process list actions visible (#268)

Source: 812f594d6b9106fb8d2421928b3d092a4a022698
Previous release: v0.5.23

## 0.5.23 (2026-12-06)

fix(deps): update docker/dockerfile:1 docker digest to 572cebb (#267)

Source: 441b03cbd14999a944951cfd8bbf562e8769cbbb
Previous release: v0.5.22

## 0.5.22 (2026-12-05)

fix(deps): update runtime npm dependencies (#265)

Source: b613a303bcfb34108ba1119fe6b2fcc99c8beae2
Previous release: v0.5.21

## 0.5.21 (2026-12-04)

fix(deps): update caddy:2 docker digest to 4851e54 (#264)

Source: 9e8e0ec192051aba612e4ecf0fe0ddf9424c7ab5
Previous release: v0.5.20

## 0.5.20 (2026-12-03)

fix(deps): update runtime npm dependencies (#263)

Source: 0ab362d8e72607aa76469011bba9b60b80213fcc
Previous release: v0.5.19

## 0.5.19 (2026-12-02)

chore(deps): update npm to v10.9.11 (#262)

Source: be2cb879e657286240060e47d44ab5fdb6d78519
Previous release: v0.5.18

## 0.5.18 (2026-11-29)

feat(coding): generate PR titles and descriptions during finalization (#254)

Generate reviewer-facing pull and merge request copy during finalization. Retain issue links, process footers, and legacy commit-message compatibility.

Source: 909a26bcc3b1915f396ac5670909a6250d844c49
Previous release: v0.5.17

## 0.5.17 (2026-11-29)

feat(ui): add one-click plan approval and optional settings (#248)

Source: 28622efd1bca9fd43515b961face4a358ee56e1d
Previous release: v0.5.16

## 0.5.16 (2026-11-29)

fix(gateway): prevent stale SPA cache and missing-asset fallback after deploys (#252)

Revalidate the SPA and font stylesheet, and gate automatic chunk-error recovery on a persisted cooldown. Preserve the publication, inspection, and workspace refactors.

Source: f72c5b77a413d664fb123de3c83995d770597bb2
Previous release: v0.5.15

## 0.5.15 (2026-11-29)

feat(coding): allow CI repair to update PR metadata and rewrite branch history (#253)

Source: 4207921699574985946732919d20ae3146313594
Previous release: v0.5.14

## 0.5.14 (2026-11-28)

perf: speed up execution reasoning trace loading and rendering (#247)

Source: b70aa1754a92a1e5f4cf2f688cbaa7094b628903
Previous release: v0.5.13

## 0.5.13 (2026-11-28)

feat(coding): support per-repository DCO signoff in commit_messages (#249)

Source: 34ed2acbf5885fd3dc80c4306b7323ce40ff6ec3
Previous release: v0.5.12

## 0.5.12 (2026-11-28)

feat(gitlab): prepare submodules and honor merge request templates (#242)

Source: 25f640f94eb5aec5c9545b0db94eceb3c57c58b6
Previous release: v0.5.11

## 0.5.11 (2026-11-28)

fix(helm): pin the gateway to Caddy 2.11.9 (#250)

Source: e2579c2a87b8a83e62592cfd0fbc993d240790e9
Previous release: v0.5.10

## 0.5.10 (2026-11-28)

chore(config): update Renovate rules for Pi packages and migrate config (#245)

Source: 67163e0548d1434be7d7f4d8de03cfdf4c74845b
Previous release: v0.5.9

## 0.5.9 (2026-11-27)

fix(deps): update runtime npm dependencies (#193)

Source: b69ad18c51698359cd8372df7f140d1ac0a4d56b
Previous release: v0.5.8

## 0.5.8 (2026-11-27)

fix(deps): update Pi dependencies to 1.7.0 (#244)

Source: d5aa32afaf0ff59c637f5442f410a851f82ffe15
Previous release: v0.5.7

## 0.5.7 (2026-11-27)

fix(coding): refresh the target before implementation and first publication (#241)

Source: 78d96a533f555f41ecbcc26e87ba75413bc5bcf9
Previous release: v0.5.6

## 0.5.6 (2026-11-27)

fix(deps): update caddy docker tag to v2.11.9 (#240)

Source: 840ca5354023cd007d3f4ff1b032857ae1e1fc98
Previous release: v0.5.5

## 0.5.5 (2026-11-25)

feat(dev-tools): improve the extension development loop (#236)

Source: 2249aa658cf5ec649d635ab6f7ee94541355d35c
Previous release: v0.5.4

## 0.5.4 (2026-11-25)

feat(models): classify profiles and select eligible models deterministically (#231)

Source: 3d23ee52a97f4814ad6d30ae7c0ab3b8372fa336
Previous release: v0.5.3

## 0.5.3 (2026-11-21)

chore(deps): update dependency mkdocs-material to v9.8.1 (#237)

Source: e9c4862ed637b0865396128fd4981fd9e6d61204
Previous release: v0.5.2

## 0.5.2 (2026-11-20)

chore(deps): update npm to v10.9.10 (#234)

Source: 798dc03cc6525dbeb9991cc68b606e94fa62a240
Previous release: v0.5.1

## 0.5.1 (2026-11-20)

fix(deps): update caddy docker tag to v2.11.8 (#235)

Source: 8fd28d594f9b463a33e9523ef86d92dbe1fa9d73
Previous release: v0.5.0

## 0.5.0 (2026-11-11)

chore(deps)!: update Pi and release non-doc changes (#232)

Source: ff06d7fa54f52a6e7324901e4b1bb2c275f1230d
Previous release: v0.4.4

## 0.4.4 (2026-11-10)

feat(launchers): expose configuration readiness before launch (#229)

Source: 0b162a3acf667dbbcbe5311e504256897f581f67
Previous release: v0.4.3

## 0.4.3 (2026-11-06)

feat(auth): add OIDC admission policies and user information (#224)

Source: a17461738062f486a020daadd68676a881ef8e36
Previous release: v0.4.2

## 0.4.2 (2026-11-03)

fix(gitlab): support globally labeled merge request discovery (#222)

Source: 6720e88b8d8ebcd79d2caca0b679744c95b0938d
Previous release: v0.4.1

## 0.4.1 (2026-11-02)

fix(kubernetes): reclaim terminal process storage safely (#217)

Source: c8ed293c3df904b554d9304959c5cc8fae9c80c8
Previous release: v0.4.0

## [0.4.0](https://github.com/leitwerk-dev/leitwerk/compare/v0.3.1...v0.4.0) (2026-10-13)


### ⚠ BREAKING CHANGES

* **runtime:** add isolated workers and configurable process launches ([#198](https://github.com/leitwerk-dev/leitwerk/issues/198))
* **jira:** coordinate issue splits and resilient GitLab delivery ([#189](https://github.com/leitwerk-dev/leitwerk/issues/189))
* **process-sdk:** External transitions to worker turns must target a turn declaring .waitFor(predicate). Move read-only readiness checks into that callback; keep external writes in executing turns or durable server delivery. See docs/process-sdk.md for migration guidance.
* **process-sdk:** Replace flow.llm(...).forEach(...) with flow.mappedLlm<Params, State, Item, Result>(turnId, items).
* **process-sdk:** Invalid process declarations now fail during defineProcess or fluent definition instead of catalog loading or server setup.
* **extensions:** Load @leitwerk-dev/example-processes for the single-prompt and Kubernetes smoke processes. Move file_triggers.complete_prompt_path from extensions.showcase-processes to extensions.example-processes. Existing process, launcher, renderer, and external-source IDs remain unchanged.

### Features

* **gitlab:** MR comment tools and discussion resolve ([#120](https://github.com/leitwerk-dev/leitwerk/issues/120)) ([902ca63](https://github.com/leitwerk-dev/leitwerk/commit/902ca6300b3c704c9f54d011a63a39b6ec133233))
* **inspector:** retain execution evidence and expose inspection APIs ([#116](https://github.com/leitwerk-dev/leitwerk/issues/116)) ([9f41a49](https://github.com/leitwerk-dev/leitwerk/commit/9f41a49ac409d1ea9abc90da067814826b997c45))
* **inspector:** unify process inspection and edit model defaults ([#117](https://github.com/leitwerk-dev/leitwerk/issues/117)) ([e19aff9](https://github.com/leitwerk-dev/leitwerk/commit/e19aff94880acdc85f673e152d30814a8bdb7452))
* **jira:** coordinate GitLab changes with workflow bypasses ([#129](https://github.com/leitwerk-dev/leitwerk/issues/129)) ([08ad702](https://github.com/leitwerk-dev/leitwerk/commit/08ad702c355774baae5cf0e42314ed56dc450b25))
* **jira:** coordinate issue splits and resilient GitLab delivery ([#189](https://github.com/leitwerk-dev/leitwerk/issues/189)) ([506b48b](https://github.com/leitwerk-dev/leitwerk/commit/506b48bb7b6e832f96b6d51c3b47c0e147dd5ff2))
* **jira:** split epics with a shared solution wiki ([#134](https://github.com/leitwerk-dev/leitwerk/issues/134)) ([2a35f67](https://github.com/leitwerk-dev/leitwerk/commit/2a35f672085a95f1ad38de806e16d3a5abe4db2b))
* **models:** support request-wide token pricing tiers ([#187](https://github.com/leitwerk-dev/leitwerk/issues/187)) ([0dcbe3e](https://github.com/leitwerk-dev/leitwerk/commit/0dcbe3e8f7a5f17c7114c12598fb6223c4e436b9))
* **process-sdk:** gate worker turns on server readiness ([c50bd5d](https://github.com/leitwerk-dev/leitwerk/commit/c50bd5d098d43255da0e7e118a041d0c966578ae))
* **runtime:** add isolated workers and configurable process launches ([#198](https://github.com/leitwerk-dev/leitwerk/issues/198)) ([383af59](https://github.com/leitwerk-dev/leitwerk/commit/383af59f5fc23e9e660215876dd69ce2eb3e2cad))
* **settings:** persist scoped defaults and capture turn settings ([#118](https://github.com/leitwerk-dev/leitwerk/issues/118)) ([ae26b51](https://github.com/leitwerk-dev/leitwerk/commit/ae26b51c7685c904e657aa15ea5024c471630736))
* **skills:** package adapted skill repositories as extensions ([#155](https://github.com/leitwerk-dev/leitwerk/issues/155)) ([050a860](https://github.com/leitwerk-dev/leitwerk/commit/050a860b016a00db2eab6ceec31bf21885a6165f))
* **ticket-creation:** add GitHub, GitLab and Jira adapters ([#136](https://github.com/leitwerk-dev/leitwerk/issues/136)) ([f94fc0f](https://github.com/leitwerk-dev/leitwerk/commit/f94fc0f7a0263136b00a618fa83fc85440e99095))
* **ui:** clarify workflow graphs and repeated turns ([#201](https://github.com/leitwerk-dev/leitwerk/issues/201)) ([7ba650b](https://github.com/leitwerk-dev/leitwerk/commit/7ba650b5920fdda16ad596bfd0bbbc68e95f759a))
* **worker:** let models abort turns with an error ([#197](https://github.com/leitwerk-dev/leitwerk/issues/197)) ([d6cbef0](https://github.com/leitwerk-dev/leitwerk/commit/d6cbef03af4704712f14d7149d001d353b0f24d6))


### Bug Fixes

* **deps:** replace dependency read-pkg-up with read-package-up ^11.0.0 ([#124](https://github.com/leitwerk-dev/leitwerk/issues/124)) ([98078ae](https://github.com/leitwerk-dev/leitwerk/commit/98078aec02ee5bb0068a8413981dc81e2ab96318))
* **deps:** update caddy docker tag to v2.11.3 ([#137](https://github.com/leitwerk-dev/leitwerk/issues/137)) ([b9ee359](https://github.com/leitwerk-dev/leitwerk/commit/b9ee3596b0bfed865691809ea78c5639026f04ec))
* **deps:** update caddy docker tag to v2.11.4 ([#191](https://github.com/leitwerk-dev/leitwerk/issues/191)) ([6586573](https://github.com/leitwerk-dev/leitwerk/commit/6586573d34ca3a3df4844f2f99c1570b8637559a))
* **deps:** update dependency esbuild to v0.28.2 ([#135](https://github.com/leitwerk-dev/leitwerk/issues/135)) ([6536a17](https://github.com/leitwerk-dev/leitwerk/commit/6536a1764fb1bf73cae6a0010b1f6fee34be9e83))
* **deps:** update dependency esbuild to v0.28.2 ([#140](https://github.com/leitwerk-dev/leitwerk/issues/140)) ([26f24d1](https://github.com/leitwerk-dev/leitwerk/commit/26f24d18844390f7ff6e82b9d4ef1429c3c65d3b))
* **deps:** update runtime npm dependencies ([#133](https://github.com/leitwerk-dev/leitwerk/issues/133)) ([cb62b11](https://github.com/leitwerk-dev/leitwerk/commit/cb62b111102cbd13e90d482faa5509e6afc69629))
* **deps:** update runtime npm dependencies ([#138](https://github.com/leitwerk-dev/leitwerk/issues/138)) ([20e090a](https://github.com/leitwerk-dev/leitwerk/commit/20e090af0c80770b714be34dbb76bd415880acaa))
* **deps:** update runtime npm dependencies ([#139](https://github.com/leitwerk-dev/leitwerk/issues/139)) ([e6cb2e1](https://github.com/leitwerk-dev/leitwerk/commit/e6cb2e1e67fdd90c77d4cbca419c8474a90f3455))
* **deps:** update runtime npm dependencies ([#192](https://github.com/leitwerk-dev/leitwerk/issues/192)) ([6e29c90](https://github.com/leitwerk-dev/leitwerk/commit/6e29c90c1678e37e1190a1d03111cd8961159ff9))
* **process-sdk:** restart waiting processes atomically ([2e6ec82](https://github.com/leitwerk-dev/leitwerk/commit/2e6ec82136d508356e2de506780a77b444cac9d6))
* **process-sdk:** unify process definition validity ([#142](https://github.com/leitwerk-dev/leitwerk/issues/142)) ([f34487d](https://github.com/leitwerk-dev/leitwerk/commit/f34487dc4c96a27c4ad610782c411fcd79ebb33e))
* **worker:** share registry credentials with Helm ([#196](https://github.com/leitwerk-dev/leitwerk/issues/196)) ([99a9a94](https://github.com/leitwerk-dev/leitwerk/commit/99a9a9473bb0c0d6b72192a2084a72705f9980f8))


### Refactoring

* **extensions:** separate poem creator from example processes ([#141](https://github.com/leitwerk-dev/leitwerk/issues/141)) ([4504270](https://github.com/leitwerk-dev/leitwerk/commit/45042700483f5136c154cccda1a704a670a059ef))
* **process-sdk:** separate mapped LLM authoring ([#144](https://github.com/leitwerk-dev/leitwerk/issues/144)) ([be2399a](https://github.com/leitwerk-dev/leitwerk/commit/be2399a3fd10499538cc0357f3d2c753dc5552cd))

## 0.4.0 (unreleased)

### Breaking changes

* **process-sdk:** External transitions to LLM or automatic turns now require
  `.waitFor(predicate)` on the target turn. Move read-only readiness assessment into
  that callback; keep external writes in an executing turn or server delivery service.
  Readiness checks create no worker starts, leases, or turn attempts. Literal LLM
  prompts are supported. Existing process history remains intact. See the process SDK
  readiness contract for polling, errors, retries and migration guidance.

* **process-sdk:** Replace `flow.llm(...).forEach(...)` with
  `flow.mappedLlm<Params, State, Item, Result>(turnId, items)`. Move shared LLM
  configuration after the factory. Mapped turns now support the same configuration
  methods as ordinary LLM turns, including questions, execution purpose, optional
  products, and dynamic integration tools. Item outcomes yield typed results;
  collection owns state and routing. Compiled definitions and persisted mapped runs
  keep their existing representation. This change requires a minor release while
  the package is in `0.x`.

* **process-sdk:** `defineProcess(...)` and `flow.process(...).define()` now reject
  invalid declared metadata before returning, including errors previously deferred
  to catalog loading or server setup. Independent errors are reported together.
  Move error handling to definition construction. This change requires a minor
  release while the package is in `0.x`.


## [0.3.1](https://github.com/leitwerk-dev/leitwerk/compare/v0.3.0...v0.3.1) (2026-09-24)


### Features

* **process-sdk:** support structured outcome parameters and prepared data ([#106](https://github.com/leitwerk-dev/leitwerk/issues/106)) ([c44a4b7](https://github.com/leitwerk-dev/leitwerk/commit/c44a4b72918b728328e5fce86dac514218b68866))


### Bug Fixes

* **server:** capture consistent process diagnostics and simplify presentation ([#110](https://github.com/leitwerk-dev/leitwerk/issues/110)) ([f64c034](https://github.com/leitwerk-dev/leitwerk/commit/f64c0343991ab475b446f3a40c128b1204af9ada))
* **server:** preserve worker correlation and durable start acknowledgements ([#111](https://github.com/leitwerk-dev/leitwerk/issues/111)) ([a2fb5a7](https://github.com/leitwerk-dev/leitwerk/commit/a2fb5a737cc4ed0660d5eb478aa45494633a8249))
* **worker:** accept Git HTTPS capability advertisements ([#108](https://github.com/leitwerk-dev/leitwerk/issues/108)) ([515774b](https://github.com/leitwerk-dev/leitwerk/commit/515774b9729c80ec8853b9ac0fd1878f3ad2ed3e))

## [0.3.0](https://github.com/leitwerk-dev/leitwerk/compare/v0.2.1...v0.3.0) (2026-09-22)


### ⚠ BREAKING CHANGES

* **coding:** add GitHub and GitLab repository change flows ([#97](https://github.com/leitwerk-dev/leitwerk/issues/97))

### Features

* **coding:** add GitHub and GitLab repository change flows ([#97](https://github.com/leitwerk-dev/leitwerk/issues/97)) ([7b8efa7](https://github.com/leitwerk-dev/leitwerk/commit/7b8efa7d7bd0d2cbddf6427b2f4d365934b23858))
* support gVisor Docker and GitLab repair workflows ([#103](https://github.com/leitwerk-dev/leitwerk/issues/103)) ([fd799eb](https://github.com/leitwerk-dev/leitwerk/commit/fd799eb65527564efc1a5cb3bdffe409354a5e7b))


### Bug Fixes

* **ci:** make npm bootstrap trust checks idempotent ([8b395c8](https://github.com/leitwerk-dev/leitwerk/commit/8b395c84368230173a6497652a5d1f80bc7ab1c2))

## [0.2.1](https://github.com/leitwerk-dev/leitwerk/compare/v0.2.0...v0.2.1) (2026-09-21)


### Features

* **api:** classify supported APIs and enforce checks in CI ([#90](https://github.com/leitwerk-dev/leitwerk/issues/90)) ([95c8c9e](https://github.com/leitwerk-dev/leitwerk/commit/95c8c9eb8fb749f7e3634a53d80c874ebe261c2d))
* **runtime:** support gVisor Docker and GitLab merge repair ([#93](https://github.com/leitwerk-dev/leitwerk/issues/93)) ([4281f93](https://github.com/leitwerk-dev/leitwerk/commit/4281f93bca0f57384b8f6658494f0a37455348de))


### Bug Fixes

* **release:** make npm and immutable release publication resumable ([#92](https://github.com/leitwerk-dev/leitwerk/issues/92)) ([25cd628](https://github.com/leitwerk-dev/leitwerk/commit/25cd62870d03353e6c83da60e178f43bc2264817))

## [0.2.0](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.9...v0.2.0) (2026-09-17)


### ⚠ BREAKING CHANGES

* **ui:** load reasoning history on demand ([#51](https://github.com/leitwerk-dev/leitwerk/issues/51))
* **runtime:** migrate process execution and harden worker launch ([#34](https://github.com/leitwerk-dev/leitwerk/issues/34))

### Features

* **auth:** add personal and shared anonymous API tokens ([#47](https://github.com/leitwerk-dev/leitwerk/issues/47)) ([1b2d7ea](https://github.com/leitwerk-dev/leitwerk/commit/1b2d7ea154b9f50ae736bbf33f23e49d410ee8a8))
* **chronicle:** preserve process history and optional reporting ([#64](https://github.com/leitwerk-dev/leitwerk/issues/64)) ([62cbf6c](https://github.com/leitwerk-dev/leitwerk/commit/62cbf6ca7127d9fcb691efc0ed250d298c1ab92a))
* **dev-tools:** share development and worker diagnostics ([#81](https://github.com/leitwerk-dev/leitwerk/issues/81)) ([aa95eef](https://github.com/leitwerk-dev/leitwerk/commit/aa95eef17407479d726a85bd864a0006e4ea381a))
* **dev:** support installed extensions in development compositions ([#39](https://github.com/leitwerk-dev/leitwerk/issues/39)) ([c3d6a79](https://github.com/leitwerk-dev/leitwerk/commit/c3d6a795f5a416a91284667e8da8e3c34b4b8c6d))
* **dev:** support local sandboxes and recorded scripted sessions ([#56](https://github.com/leitwerk-dev/leitwerk/issues/56)) ([6632468](https://github.com/leitwerk-dev/leitwerk/commit/6632468b7ed9f064a9edf32709bb930da6a5a2f9))
* **forgejo-repo-change:** add PR delivery and provider sandbox ([#78](https://github.com/leitwerk-dev/leitwerk/issues/78)) ([f3558a0](https://github.com/leitwerk-dev/leitwerk/commit/f3558a01b5500a2545f88931f4d9300ba64e1252))
* **github:** consolidate organization issue workflows and durable delivery ([#83](https://github.com/leitwerk-dev/leitwerk/issues/83)) ([0df0e45](https://github.com/leitwerk-dev/leitwerk/commit/0df0e456fff7e397cb56ed6005cfda1d274ea0ec))
* **gitlab:** add API integration and scoped HTTPS Git credentials ([#79](https://github.com/leitwerk-dev/leitwerk/issues/79)) ([03c0e47](https://github.com/leitwerk-dev/leitwerk/commit/03c0e47b02ece1c0126ca652ac5dbb2cc60cbc96))
* **integrations:** add Forgejo, GitHub and Woodpecker with local adapters ([#77](https://github.com/leitwerk-dev/leitwerk/issues/77)) ([5dc4834](https://github.com/leitwerk-dev/leitwerk/commit/5dc4834d16d6269f294482da672659593a10a5c1))
* Introduce a shared helper for consistent external links ([#53](https://github.com/leitwerk-dev/leitwerk/issues/53)) ([1e07fdb](https://github.com/leitwerk-dev/leitwerk/commit/1e07fdb68b1e938e580454d3b183c5cb3824bcc4))
* **kubernetes:** optionally pre-provision process volumes ([#62](https://github.com/leitwerk-dev/leitwerk/issues/62)) ([fb8fd77](https://github.com/leitwerk-dev/leitwerk/commit/fb8fd774881d8acd096238ce545f4964634e5000))
* **release:** guard stable publication and add opt-in npm release candidates ([#41](https://github.com/leitwerk-dev/leitwerk/issues/41)) ([214e792](https://github.com/leitwerk-dev/leitwerk/commit/214e792343158ddf7c911f8d98bd2cd46290006f))
* **runtime:** harden worker capacity and Docker infrastructure ([#88](https://github.com/leitwerk-dev/leitwerk/issues/88)) ([0bb6ca1](https://github.com/leitwerk-dev/leitwerk/commit/0bb6ca1a2a65ab6623bc959a3e18ac81e269e0a8))
* **sandbox:** add shared harness, ticket creation and rebase support ([#76](https://github.com/leitwerk-dev/leitwerk/issues/76)) ([698547c](https://github.com/leitwerk-dev/leitwerk/commit/698547c8d84433e0675eae67a4f39e4f906f1c78))
* **session-transfer:** transfer retained sessions to local Pi ([#35](https://github.com/leitwerk-dev/leitwerk/issues/35)) ([cea4811](https://github.com/leitwerk-dev/leitwerk/commit/cea481104785a58d2703fb1b11f6a3fbea5be295))
* **startup:** preserve startup transparency alongside Chronicle navigation ([#63](https://github.com/leitwerk-dev/leitwerk/issues/63)) ([32f463b](https://github.com/leitwerk-dev/leitwerk/commit/32f463bca15079c4afcddc1cfd411db075d1a4b3))
* **storage:** support process-specific volume sizes ([0b95a41](https://github.com/leitwerk-dev/leitwerk/commit/0b95a41cc65feba9b688773b105c564351ea4b07))
* support resilient GitLab repair workflows ([#85](https://github.com/leitwerk-dev/leitwerk/issues/85)) ([b0e0f7f](https://github.com/leitwerk-dev/leitwerk/commit/b0e0f7fc5eed54564fcac2cf05a02695c7243901))
* **ui:** add Chronicle turn navigation and compact process views ([#57](https://github.com/leitwerk-dev/leitwerk/issues/57)) ([d725c4f](https://github.com/leitwerk-dev/leitwerk/commit/d725c4f4f8f885d66da62014da7b865d83f17ef0))
* **ui:** clarify history results and process summaries ([#73](https://github.com/leitwerk-dev/leitwerk/issues/73)) ([6668842](https://github.com/leitwerk-dev/leitwerk/commit/66688422160fbcdb9b7f765e9c989eb6a99fa6f7))
* **ui:** load reasoning history on demand ([#51](https://github.com/leitwerk-dev/leitwerk/issues/51)) ([eab497c](https://github.com/leitwerk-dev/leitwerk/commit/eab497c8a4ccb36bdaf254eedc7dc8cc03f58828))
* **workers:** support private Docker runtimes ([#36](https://github.com/leitwerk-dev/leitwerk/issues/36)) ([55fb9e2](https://github.com/leitwerk-dev/leitwerk/commit/55fb9e2749b4a64fa877c9c34fae21becd0ec9f5))


### Bug Fixes

* **ci:** restore browser installation and package validation ([#42](https://github.com/leitwerk-dev/leitwerk/issues/42)) ([b35dba4](https://github.com/leitwerk-dev/leitwerk/commit/b35dba4d5be5f91600f23a48cf2cad7d834ab55d))
* **session-transfer:** admit and execute retained-session exporters ([#72](https://github.com/leitwerk-dev/leitwerk/issues/72)) ([c5aa578](https://github.com/leitwerk-dev/leitwerk/commit/c5aa578db81f86584ae98d6d5b7884077460e1d0))
* **ticket:** retain destination history across upgrades ([#49](https://github.com/leitwerk-dev/leitwerk/issues/49)) ([b6dc378](https://github.com/leitwerk-dev/leitwerk/commit/b6dc378d4b18365422a2a41520520b70a9a1f5b7))
* **ui:** align layouts across browser engines ([#84](https://github.com/leitwerk-dev/leitwerk/issues/84)) ([8ed8f96](https://github.com/leitwerk-dev/leitwerk/commit/8ed8f964a011714a557c56144ef556e8a67446c4))
* **ui:** keep repeated external waits after the latest turn ([#86](https://github.com/leitwerk-dev/leitwerk/issues/86)) ([01952f1](https://github.com/leitwerk-dev/leitwerk/commit/01952f15fea489aca72d1eddc561c777f1c1fc95))
* **ui:** keep ticket questions in reasoning flow ([#37](https://github.com/leitwerk-dev/leitwerk/issues/37)) ([ce9d9fc](https://github.com/leitwerk-dev/leitwerk/commit/ce9d9fca7cc585cbe7eeaca7dea6408876e189e6))
* **ui:** unify process controls and dialog presentation ([#55](https://github.com/leitwerk-dev/leitwerk/issues/55)) ([3d0dd9e](https://github.com/leitwerk-dev/leitwerk/commit/3d0dd9e0bccd15eb1e0e28e358016d89fbac4c1c))
* **worker:** isolate repository commands and enforce Docker runtime contracts ([#52](https://github.com/leitwerk-dev/leitwerk/issues/52)) ([97f0a87](https://github.com/leitwerk-dev/leitwerk/commit/97f0a87b33a8e7317e88ee43d514f2d5395edff7))
* **worker:** keep startup reconnects alive and retain diagnostics ([#66](https://github.com/leitwerk-dev/leitwerk/issues/66)) ([84cfa5a](https://github.com/leitwerk-dev/leitwerk/commit/84cfa5ae8dc36d1c45e0fc3479fa5426c5f091be))


### Refactoring

* **runtime:** migrate process execution and harden worker launch ([#34](https://github.com/leitwerk-dev/leitwerk/issues/34)) ([fd3337e](https://github.com/leitwerk-dev/leitwerk/commit/fd3337ea7ffa67f592cb219942ddea7a47362ebb))

## [0.1.9](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.8...v0.1.9) (2026-08-20)


### Features

* **process-sdk:** expand automatic process runtime ([#27](https://github.com/leitwerk-dev/leitwerk/issues/27)) ([c8cfc32](https://github.com/leitwerk-dev/leitwerk/commit/c8cfc3260bf4b3f31eb133ca54cb8a3525fdd899))
* show a user icon in the bottom of the sidebar ([#25](https://github.com/leitwerk-dev/leitwerk/issues/25)) ([5d6683d](https://github.com/leitwerk-dev/leitwerk/commit/5d6683ddc7042509808ed2540facf5e9a3d931db))
* **skills:** clarify imports and model availability ([#31](https://github.com/leitwerk-dev/leitwerk/issues/31)) ([58f8181](https://github.com/leitwerk-dev/leitwerk/commit/58f818125d3037fac5ed7d6425d3d75ccbc2bfa7))
* **ui:** improve mobile navigation and route scrolling ([#29](https://github.com/leitwerk-dev/leitwerk/issues/29)) ([6d3208c](https://github.com/leitwerk-dev/leitwerk/commit/6d3208cdd33029eed9961e1f05953824dfe94a9e))


### Bug Fixes

* **runtime:** harden worker lifecycle recovery ([#28](https://github.com/leitwerk-dev/leitwerk/issues/28)) ([0b06cc4](https://github.com/leitwerk-dev/leitwerk/commit/0b06cc4f131f6369ea5c764389b2be52d689f7b3))

## [0.1.8](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.7...v0.1.8) (2026-08-12)


### Features

* **deployment:** support portable private-runtime configuration ([#22](https://github.com/leitwerk-dev/leitwerk/issues/22)) ([8742b14](https://github.com/leitwerk-dev/leitwerk/commit/8742b148f92659ba0ac427c7568c4038602c1a9b))

## [0.1.7](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.6...v0.1.7) (2026-08-11)


### Features

* **auth:** add GitHub OAuth and gateway scheduling ([#21](https://github.com/leitwerk-dev/leitwerk/issues/21)) ([3f7df7d](https://github.com/leitwerk-dev/leitwerk/commit/3f7df7d6796fcfdb8dc381286a798a0678e1a65b))
* make process watchers extension owned ([#19](https://github.com/leitwerk-dev/leitwerk/issues/19)) ([92a7352](https://github.com/leitwerk-dev/leitwerk/commit/92a7352eb1b847475b9d385542051265188c717b))
* **process-sdk:** add remote integration tools ([#18](https://github.com/leitwerk-dev/leitwerk/issues/18)) ([ea6fbaa](https://github.com/leitwerk-dev/leitwerk/commit/ea6fbaa54d1e9cc25976dde4ff71fdb244dd4492))

## [0.1.6](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.5...v0.1.6) (2026-08-10)


### Bug Fixes

* **release:** add manual recovery trigger ([a1c1747](https://github.com/leitwerk-dev/leitwerk/commit/a1c1747a8cfff6aabb812f4c95c509a9a458719a))
* **release:** preserve release metadata in PR notes ([bc2c4c3](https://github.com/leitwerk-dev/leitwerk/commit/bc2c4c3bf6755cabe20ba37e6b9ae3ab3f2967e2))
* **ui:** avoid duplicate detail load on websocket connect ([#16](https://github.com/leitwerk-dev/leitwerk/issues/16)) ([075ed0b](https://github.com/leitwerk-dev/leitwerk/commit/075ed0b80136e9dbf096f5659196cd94a9283d2b))

## [0.1.5](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.4...v0.1.5) (2026-08-10)


### Features

* add safe singleton deployment preflight ([#14](https://github.com/leitwerk-dev/leitwerk/issues/14)) ([7adf287](https://github.com/leitwerk-dev/leitwerk/commit/7adf2877abc182a780b23de6df3ad5df83268ed1))


### Bug Fixes

* send runtime settings to automatic workers ([#12](https://github.com/leitwerk-dev/leitwerk/issues/12)) ([c88d883](https://github.com/leitwerk-dev/leitwerk/commit/c88d8832aceaa0091a5563c8c848eddc2df7c20a))

## [0.1.4](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.3...v0.1.4) (2026-08-10)


### Bug Fixes

* **release:** shorten publication critical path ([#10](https://github.com/leitwerk-dev/leitwerk/issues/10)) ([4d60fef](https://github.com/leitwerk-dev/leitwerk/commit/4d60fef3cfeb9fc199281f70d6eaca6a4db06b87))

## [0.1.3](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.2...v0.1.3) (2026-08-09)


### Bug Fixes

* **ci:** accept release commit sign-off ([f182b2b](https://github.com/leitwerk-dev/leitwerk/commit/f182b2b5274560012260fcbb25fd571714cfc3fd))
* **release:** recover tag preflight and disable telemetry ([3f33e63](https://github.com/leitwerk-dev/leitwerk/commit/3f33e6362b9f3a6ae22e583a86e86d9d81c4806e))
* **release:** speed up multi-architecture publication ([866e056](https://github.com/leitwerk-dev/leitwerk/commit/866e056e0558fadca61c4987c03a2d98a713ba0e))

## [0.1.2](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.1...v0.1.2) (2026-08-09)


### Bug Fixes

* **release:** derive Helm image version in test ([c0c9d07](https://github.com/leitwerk-dev/leitwerk/commit/c0c9d07ccb8d466656ee4e2358342036ffe87499))
* **release:** enforce lockstep release candidates ([6681a4a](https://github.com/leitwerk-dev/leitwerk/commit/6681a4aa6ee0dc8ebc105f4a0a72d15000255c50))

## [0.1.1](https://github.com/leitwerk-dev/leitwerk/compare/v0.1.0...v0.1.1) (2026-08-09)


### Features

* add production Kubernetes and release automation ([ab3ac45](https://github.com/leitwerk-dev/leitwerk/commit/ab3ac45e80082f61fa9bb39968c91c845459b5f2))

## Changelog

Release Please maintains this file from Conventional Commits merged to `main`.
