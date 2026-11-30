# Changelog

## [Unreleased]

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
