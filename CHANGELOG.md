# Changelog

## [Unreleased]

## [0.7.3] - 2026-12-04

### Changed
- **folder locks**: a conflict names the folder (`details.path`), and a plain request id written by an earlier lock implementation counts as the request's own lock, so a service can switch to `createFolderLocks` without blocking its in-flight requests.

## [0.7.2] - 2026-12-04

### Fixed
- **s3**: the stalled-body guard of `getObjectStream` started the stream flowing, so a consumer that attached later (the ZIP archive) lost data. It now reads only when the consumer asks and times out only while the consumer is waiting.

## [0.7.1] - 2026-12-04

### Fixed
- **packaging**: `testing/integration-guard` is exported (it was missing from the 0.7.0 exports map).

## [0.7.0] - 2026-12-04

### Fixed
- **rate limiter**: admission uses a sliding window, so no 1000 ms span ever holds more than `perSecond` grants (the fixed window allowed `2·n−1` across a window edge). Repeated 429 without `Retry-After` back off exponentially up to the maximum. `perSecond` must be a positive integer. Verified against a real Redis.
- **state store**: `patch` is a compare-and-set on the stored text instead of WATCH/MULTI, which broke when several updates shared one connection. Conflicts are retried up to 20 times and then fail as `UNAVAILABLE`. `StateRedis` now needs `eval` instead of `watch`/`unwatch`/`multi`.
- **worker runtime**: the lock is released when startup fails; listeners are attached before `recover()`; a new `start(worker)` hook lets the worker be created with `autorun: false` and run only after recovery; `onShuttingDown(signal)` receives the signal and a `LOCK_LOST` closes the worker forcefully so a second worker never overlaps.
- **retry policy**: a cancellation (`RequestAbortedError`) is never retried; `UNAVAILABLE` and `UPSTREAM_ERROR` follow the policy; an error with `transient: true` (such as `TokenError`) counts as a network failure.
- **error middleware**: an application error always uses the status of its code; only `expose`d errors may choose a status; other 4xx from body-parser answer 400; a response already started is left to Express; `createReaderErrorMiddleware(logger)` logs structured output. A schema mismatch in something the service built (`checkServerOutput`) is a 500, not a 400.
- **token pool**: a late `renew` with an already replaced token reuses the new one; token requests time out after 15 s by default.
- **S3**: more objects than `maxListedObjects` fail as `PAYLOAD_TOO_LARGE`; `listPrefixes("")` lists the bucket root; a body that stops sending data fails instead of hanging; the operation timeout covers the SDK retries; `getJsonIfExists` also maps a missing object.
- **archive**: `abort()` closes every open S3 stream and stops the ZIP; `pipeArchive(res, archive)` aborts it when the client disconnects.
- **request index**: `requestIds()` returns only requests that still have a state; the initialization wait covers the lock lifetime; `listRequestsPage` never returns more than `count` items.
- **run heartbeat**: `beat` returns false when another run owns it.
- **API**: `startApi` closes connections that are still open after `shutdownTimeoutMs` (25 s); the Swagger UI is pinned with integrity hashes; the JSON logger never throws.
- **packaging**: `dist` is cleaned before building; `@smithy/core` is declared as a peer; `./package.json` is exported.

### Added
- **redis**: `createFolderLocks` (atomic, all-or-none locks of S3 folders keyed by bucket and full object key), `superviseRun` (heartbeat plus cancellation while a job runs), `createRedisCommandClient` (finite retries and a command timeout for API processes).
- **s3**: `putStream` uploads in parts (optional peer `@aws-sdk/lib-storage`).
- **shared**: `errorCodeOf`, `extractionDate(now, timeZone)`, `emptyToUndefined`, `withoutEmptyValues`, `readPackageVersion`.
- **testing**: `assertDisposableRedis` and `deleteNamespace` for integration tests; real-Redis tests run with `CORE_REDIS_TEST_URL`.

## [0.6.2] - 2026-11-30

### Added
- **s3**: `listPrefixes` lists the immediate sub-folders of a prefix without listing their objects.

## [0.6.1] - 2026-11-17

### Added
- **tooling**: `core-reader-check-peers` reports the peer dependencies a service uses through core but has not declared, and an unpinned core version.
- **docs**: service guide (`docs/guia-servicios.md`) and `templates/` (package.json for readers and transformers, CI workflow).

## [0.6.0] - 2026-11-17

### Added
- **contract**: extraction manifest v2 (`contract/manifest`), folder layout helpers and a reader for v1 and v2 manifests.
- **contract**: transformer contract (`loads` and `reports`), `createTransformerRouter`, OpenAPI generator, state mapper and `checkTransformerHttpConformance`.
- **application**: failure and retry policy (`decideFailure`, `isTransientNetworkError`) and `enqueueWithRollback`.
- **redis**: generic job repository, shared cancellation flags and run heartbeat.
- **s3**: `signGet`/`signedDownload` accept a download file name.
- **http**: optional reader capabilities `archive` and `models.availability`; the `/ready` checks time out (2 s by default).

### Changed
- **archive**: archiver 8 (peer `^8.0.0`); the ZIP is built with `ZipArchive`.
- Development dependencies updated (zod 4.6.7, bullmq 6.7.7, express 5.3.0, mssql 12.7.14, AWS SDK 3.1170.0).

## [0.5.0] - 2026-11-17

### Added
- **s3**: `putObject` stores binary objects (for example a generated workbook) with a content type.
- **redis**: `createRedisClient` and a generic `createWorkerRuntime` (singleton lock, heartbeat, recovery hook, graceful shutdown).
- **http**: `startApi` listens and shuts down gracefully.
- **sql**: `createSqlPool`, a lazy shared SQL Server pool (`mssql` as an optional peer).

## [0.4.0] - 2026-11-10

### Added
- **redis**: reusable worker singleton lock and healthcheck.
- **redis**: paginated request index, cursor and list use case.
- **redis**: shared rate limiter with cooldown (`reportCooldown`).
- **s3**: AWS object storage adapter and ZIP archive stream (AWS SDK and archiver as optional peers).
- **auth**: OAuth client-credentials token pool (body or Basic auth).
- **http**: Swagger docs page and JSON logger helpers.
- **http**: `manufacturers` in the v1 router may be an async source.

### Fixed
- **openapi**: emit JSON Schema for zod selection and resume schemas.
