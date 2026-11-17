# Contrato Transformer API v1 y manifiesto de extracción v2

Cada fabricante tiene un **reader** (solo extrae y guarda en S3) y un **transformer** (lee de S3 y genera el modelo de datos o el entregable). Este documento fija lo que comparten todos los transformers y el fichero que une ambos mundos.

## Manifiesto de extracción v2

El reader escribe `{unidad}_completed.json` **al final**: si existe, la unidad (un modelo, un typekey) está completa. Esquema en `src/contract/manifest.ts`.

| Campo | Contenido |
|---|---|
| `schemaVersion` | `2` |
| `manufacturer`, `resource`, `unit` | Qué se extrajo (`labour` o `parts`) |
| `path` | Carpeta de la unidad, relativa al prefijo de S3 |
| `date` | `YYYYMMDD` de la extracción |
| `requestId`, `axCode?`, `edition?`, `language?` | Petición que la originó |
| `dataVersion` | Versión de los datos del fabricante, si la informa |
| `startedAt`, `completedAt`, `durationMs` | Tiempos |
| `files[]` | `{ name, role, unit? }` de **todos** los ficheros guardados |
| `counts` | Números (operaciones, llamadas de pago, ficheros que faltan…) |
| `details` | Lo propio de cada fabricante, que solo entiende su transformer |

Carpeta: `{GRUPO}/{fabricante}/{recurso}/{...segmentos}/{YYYYMMDD}/{unidad}` (`extractionFolder`). Los segmentos son los niveles propios de la marca (serie; serie y familia). Los datos se guardan **sin transformar**.

Los manifiestos **v1** (uno por fabricante, con `schemaVersion: 1`) siguen siendo legibles: `parseExtractionManifest` los devuelve como objeto opaco para el transformer de esa marca. Las extracciones ya guardadas son de pago y no se repiten, así que no se migran.

## API de los transformers

Rutas de sistema iguales a las de los readers (`/health`, `/ready` con timeout por check, `/openapi.json`, `/docs`) y errores `{ "error": { "code", "message", "details" } }`.

| Ruta | Descripción |
|---|---|
| `GET /v1/info` | `service`, `version`, `contractVersion`, `manufacturers` y capacidades de `loads` y `reports` |
| `POST /v1/loads`, `POST /v1/reports` | `{ manufacturer, axCode?, edition?, language?, selection }`. 202 con `{ requestId, resource, status:"queued", links }`, o 200 con `reused: true` si ya había una petición idéntica activa |
| `GET /v1/{recurso}` | Listado con cursor y filtros (`status`, `manufacturer`, `axCode`, `edition`) |
| `GET /v1/{recurso}/{id}` | Estado |
| `GET /v1/{recurso}/{id}/download` | 307 a una URL firmada; `?artifact=nombre`. También sirve el fichero de una petición `failed` si ya estaba subido |
| `POST /v1/{recurso}/{id}/cancel` | 200 o 202 |

- **`loads`**: lleva las extracciones al modelo de datos (pivote o tablas SQL).
- **`reports`**: produce el entregable (Excel). Puede referirse a una carga previa.
- Lo que un servicio no soporta responde **501 `NOT_SUPPORTED`** y se refleja en `/v1/info`.
- Si una extracción necesaria no existe, `POST` responde **422 `NOT_AVAILABLE`** en el momento, sin esperar al worker.
- La subida de ficheros (multipart) se hace con `createMiddleware` y `parseCreate` del router; el resultado sigue siendo la misma forma `{ manufacturer, ..., selection }`.

### Estado

`requestId`, `resource`, `service`, `status` (`queued`, `running`, `rate_limited`, `paused`, `cancelling`, `cancelled`, `completed`, `failed`), `stage` (fase propia de la marca, libre), `progress`, `request`, `artifacts[]`, `error { code, message } | null`, `details` (resumen), `createdAt`, `updatedAt`, `completedAt`.

`toTransformerState` convierte el registro interno del servicio a esta forma: las fases propias (`pivoting`, `reporting`…) pasan a `running` y el código del error se conserva.

## Qué aporta core-reader a un transformer

| Pieza | Módulo |
|---|---|
| Router y OpenAPI | `interfaces/http/express/transformer-router`, `contract/transformer-openapi` |
| Estado en Redis con TTL | `infrastructure/redis/job-repository` |
| Política de fallos y reintentos, encolado con rollback | `application/job-lifecycle` |
| Worker único con heartbeat y parada ordenada | `infrastructure/redis/worker-runtime` |
| Pool de SQL Server | `infrastructure/sql/pool` |
| S3 con nombre de descarga | `infrastructure/s3/aws-storage` (`signedDownload(key, filename)`) |
| Lectura del manifiesto | `contract/manifest` |
| Conformance | `testing/transformer-conformance` |

Lo propio de cada transformer: la lógica del legacy, el esquema `selection`, el modelo de datos y el entregable.
