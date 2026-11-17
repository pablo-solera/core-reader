# Guía para los servicios (readers y transformers)

Seis fabricantes (BMW, Mercedes, Renault, Ford, PSA, VAG), cada uno con un **reader** y un **transformer**. Esta guía fija el reparto de responsabilidades y cómo crear un servicio nuevo.

## Reparto

| | Reader | Transformer |
|---|---|---|
| Hace | Extrae del fabricante y guarda **en crudo** en S3, con un manifiesto | Lee de S3 y genera el modelo de datos (`loads`) o el entregable (`reports`) |
| No hace | Transformar, calcular, escribir en SQL o generar Excel | Llamar al fabricante |
| Contrato HTTP | [contract-v1.md](contract-v1.md): `/v1/labours`, `/v1/parts`, `/v1/models/options` | [contract-transformer.md](contract-transformer.md): `/v1/loads`, `/v1/reports` |
| Referencia | `mercedes-reader` | `mercedes-transformer` |
| Une a ambos | El manifiesto `{unidad}_completed.json` v2 (`contract/manifest`) | |

## Qué va a core-reader y qué no

Se sube a core cuando **dos servicios lo repiten de forma idéntica** y no depende del fabricante: infraestructura (Redis, S3, BullMQ, SQL, worker, arranque de la API), contratos, errores, estado, reintentos y conformance.

Se queda en cada servicio lo que es del fabricante: el cliente de su API y su autenticación, el esquema `selection`, la lógica del legacy (Access, VBA, colaciones, hashes), el modelo de datos de destino y el entregable. Los helpers de un legacy no se comparten con otro aunque se parezcan: cada Access hacía cosas distintas.

Si algo de core no encaja, **se arregla en core** y se publica una versión; no se copia al servicio.

## Crear un servicio nuevo

1. Repo propio con GitFlow, Bun, TypeScript estricto, ESM NodeNext (`.js` en los imports relativos) y la estructura `domain/`, `application/` (ports, use-cases), `infrastructure/`, `interfaces/http/`, `composition/`.
2. Partir de `templates/reader.package.json` o `templates/transformer.package.json` y de `templates/tests.yml` (CI). Versiones **exactas**, también la de core.
3. Copiar la estructura de `mercedes-reader` o de `mercedes-transformer`; no las piezas genéricas, que vienen de core.
4. Un namespace propio (`ford-reader`) para las claves de Redis, la cola y el lock del worker.
5. Test de conformance (`checkV1HttpConformance` o `checkTransformerHttpConformance`) y tests de integración con Redis y S3 reales en puertos propios.
6. `AGENTS.md` con lo propio del fabricante y qué viene de core.

## Dependencias

Las librerías que usa core (`express`, `zod`, `ioredis`, `bullmq`, `mssql`, el SDK de AWS, `archiver`) son **peers**: las instala el servicio, con una sola copia compartida. `express` y `zod` son obligatorias siempre; el resto, según lo que importe el servicio.

`bun run check:peers` (`core-reader-check-peers`) lee los imports de `@pablosla/core-reader/...` y avisa de las que faltan o de una versión de core sin fijar. Está en la CI de la plantilla.

## Versiones de core

- Parche: arreglos sin cambios de API. Menor: añadidos compatibles. Mayor: cambios incompatibles, con nota de migración en el CHANGELOG.
- Los servicios fijan la versión exacta; actualizar es un commit `chore(deps)` que pasa typecheck, tests e integración.
- Publicar: `bun run typecheck`, `bun test`, merge `--no-ff` en `main`, tag `vX.Y.Z`, `npm publish` (`prepublishOnly` repite los tests).
