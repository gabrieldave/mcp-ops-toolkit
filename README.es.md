<div align="center">

[English](./README.md) · **Español**

# @byblackeye/mcp-ops-toolkit

**Conecta agentes de IA a APIs REST/GraphQL, Google Sheets / webhooks y alertas de Slack mediante un servidor MCP endurecido en Node.js + TypeScript.**

Servidor Model Context Protocol de doble transporte (`stdio` y Streamable HTTP/SSE) con validación Zod v4, indirección de credenciales por variables de entorno, protección anti-SSRF con verificación DNS/redirecciones y autenticación HTTP fail-closed.

[![npm version](https://img.shields.io/npm/v/%40byblackeye%2Fmcp-ops-toolkit?style=flat-square&logo=npm&color=CB3837)](https://www.npmjs.com/package/@byblackeye/mcp-ops-toolkit)
[![CI](https://img.shields.io/github/actions/workflow/status/gabrieldave/mcp-ops-toolkit/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI)](https://github.com/gabrieldave/mcp-ops-toolkit/actions/workflows/ci.yml)
[![Licencia: MIT](https://img.shields.io/badge/License-MIT-2563EB?style=flat-square)](./LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-059669?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org/)

<br />

<img src="./docs/assets/portada.png" alt="Vista general de mcp-ops-toolkit mostrando un agente de IA invocando fetch_external_api_metrics por stdio o HTTP a través del servidor MCP endurecido hacia APIs REST/GraphQL, Google Sheets o webhooks y alertas operativas en Slack" width="760" />

</div>

---

## Por qué `mcp-ops-toolkit`

Conectar un agente de IA directamente a APIs productivas, hojas de cálculo y canales de Slack introduce riesgos operativos recurrentes: llaves API expuestas en prompts, llamadas HTTP salientes hacia IPs privadas o metadatos cloud, endpoints HTTP sin autenticación expuestos en `0.0.0.0` y texto no confiable que dispara fórmulas en hojas de cálculo.

`mcp-ops-toolkit` empaqueta tres herramientas MCP orientadas a producción en un solo servidor TypeScript para que los agentes puedan **consultar métricas**, **guardar filas estructuradas** y **enviar alertas operativas** de forma segura desde `stdio` (OpenAI Codex CLI, OpenCode, Claude Desktop, Cursor, Antigravity) o Streamable HTTP/SSE remoto (Docker, VPS).

> **Distribución y estado de ramas:** Publicado en npm como [`@byblackeye/mcp-ops-toolkit`](https://www.npmjs.com/package/@byblackeye/mcp-ops-toolkit), distribuido en [GitHub Releases](https://github.com/gabrieldave/mcp-ops-toolkit/releases) y desplegable con el [`Dockerfile`](./Dockerfile) incluido. Este documento describe la rama `main`. Herramientas experimentales de márgenes semanales viven por separado en la rama `feat/weekly-margin-mcp` y no forman parte de `main`.

---

## Inicio Rápido (`npx` sin clonar y primer resultado verificable)

### Requisitos

- [Node.js](https://nodejs.org/) `>= 20.0.0` y `npm` / `npx`
- Opcional: Docker (para despliegue contenerizado HTTP/SSE)

### 1. Ejecutar directamente con `npx` (sin clonar el repositorio)

```bash
npx -y @byblackeye/mcp-ops-toolkit
```

O conéctalo en 1 paso desde tu cliente MCP:

#### OpenAI Codex CLI (`~/.codex/config.toml`)

```toml
[mcp_servers.mcp_ops_toolkit]
command = "npx"
args = ["-y", "@byblackeye/mcp-ops-toolkit"]
```

Para suministrar credenciales opcionales en Codex CLI, agrega una tabla `[mcp_servers.mcp_ops_toolkit.env]` únicamente con las variables que necesiten tus herramientas (por ejemplo, `METRICS_API_TOKEN`, `OPS_SHEET_WEBHOOK_URL`, `SLACK_WEBHOOK_URL`).

#### OpenCode / Claude Desktop / Cursor / Antigravity (`mcpServers` JSON)

```json
{
  "mcpServers": {
    "mcp-ops-toolkit": {
      "command": "npx",
      "args": ["-y", "@byblackeye/mcp-ops-toolkit"],
      "env": {
        "METRICS_API_TOKEN": "reemplazar-con-token-de-api",
        "OPS_SHEET_WEBHOOK_URL": "https://hooks.example.com/webhook/sheet-sink",
        "SLACK_WEBHOOK_URL": "https://hooks.slack.com/services/T00000000/B00000000/example"
      }
    }
  }
}
```

### 2. Iniciar en modo HTTP y ejecutar tu primera herramienta

En modo HTTP, el servidor aplica política **fail-closed** y rehúsa arrancar salvo que definas `MCP_HTTP_AUTH_TOKEN` (o habilites explícitamente `ALLOW_UNAUTHENTICATED_HTTP=true` para pruebas locales):

```bash
MCP_TRANSPORT=http HOST=127.0.0.1 PORT=3000 MCP_HTTP_AUTH_TOKEN="reemplazar-con-token-local" npx -y @byblackeye/mcp-ops-toolkit
```

Verifica el endpoint de salud en otra terminal:

```bash
curl -sS http://127.0.0.1:3000/api/health
```

Respuesta esperada:

```json
{"status":"ok","service":"mcp-ops-toolkit","version":"1.0.0","transport":"http+sse","uptimeSec":0,"activeSseSessions":0}
```

Invoca `fetch_external_api_metrics` en modo `dryRun` contra `/mcp` (no hace llamadas externas ni requiere credenciales reales):

```bash
curl -sS -X POST http://127.0.0.1:3000/mcp \
  -H "Authorization: Bearer reemplazar-con-token-local" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "fetch_external_api_metrics",
      "arguments": {
        "mode": "rest",
        "url": "https://api.example.com/v1/metrics",
        "authEnvVar": "METRICS_API_TOKEN",
        "extractPath": "data.summary",
        "dryRun": true
      }
    }
  }'
```

Salida esperada (sobre SSE Streamable HTTP con el plan de solicitud sanitizado):

```text
event: message
data: {"result":{"content":[{"type":"text","text":"{\n  \"ok\": true,\n  \"dryRun\": true,\n  \"requestPlan\": {\n    \"mode\": \"rest\",\n    \"method\": \"GET\",\n    \"url\": \"https://api.example.com/v1/metrics\",\n    \"authConfigured\": true,\n    \"authEnvVar\": \"METRICS_API_TOKEN\",\n    \"authHeaderName\": \"Authorization\",\n    \"extractPath\": \"data.summary\",\n    \"timeoutMs\": 10000,\n    \"maxRetries\": 3,\n    \"hasBody\": false\n  }\n}"}],"isError":false},"jsonrpc":"2.0","id":1}
```

### 3. Streamable HTTP remoto, Docker o compilación desde fuente

**Cliente remoto Streamable HTTP (`/mcp`):**

```json
{
  "mcpServers": {
    "mcp-ops-toolkit-remote": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer reemplazar-con-token-http"
      }
    }
  }
}
```

**Docker (imagen multi-etapa):**

```bash
docker build -t mcp-ops-toolkit .
docker run --rm -p 3000:3000 --env-file .env mcp-ops-toolkit
```

**Compilar y ejecutar pruebas sin conexión desde código fuente:**

```bash
git clone https://github.com/gabrieldave/mcp-ops-toolkit.git
cd mcp-ops-toolkit
cp .env.example .env
npm ci
npm run build
npm test
```

Las 28 pruebas unitarias y de regresión de seguridad corren completamente offline, sin credenciales reales ni llamadas a internet.

> Las instrucciones operativas para agentes y patrones de encadenamiento viven en [`SKILL.md`](./SKILL.md).

---

## Herramientas Implementadas

### 1. Consultar métricas externas (`fetch_external_api_metrics`)
- Consulta endpoints HTTPS **REST** (`GET`/`POST`) y **GraphQL** (`POST`).
- Resuelve credenciales de forma indirecta vía `authEnvVar` (`Bearer`, `Basic`, `ApiKey` o `None`), rechazando variables sensibles del entorno y cabeceras `extraHeaders` prohibidas (`Host`, `Authorization`, `Cookie`, CRLF).
- Soporta extracción por ruta de puntos (`extractPath`), timeouts con `AbortController`, reintentos con backoff exponencial + jitter + `Retry-After` en `408`/`425`/`429`/`5xx`, y `dryRun`.

### 2. Guardar filas estructuradas (`append_structured_sheet_row`)
- Valida registros JSON tipados (`call_transcript`, `financial_report`, `ad_metrics`, `ops_log`, `lead_enrichment`, `custom`) hacia un esquema determinista de 7 columnas: `[timestamp, record_type, source, summary, metrics_json, tags, metadata_json]`.
- Escribe directamente en **Google Sheets API v4** (`valueInputOption=RAW` con neutralización de caracteres iniciales de fórmula) mediante firma RS256 JWT nativa sin SDK externo, o reenvía a un **webhook** (n8n, Make, REST propio) con `X-Idempotency-Key` y `X-Webhook-Secret` opcional.

### 3. Enviar alertas operativas (`send_ops_alert`)
- Construye alertas **Slack Block Kit** con severidad (`info`, `success`, `warning`, `critical`), campos KPI estructurados, enlaces a dashboards/runbooks y pie con `dedupeKey`.
- Restringe por defecto los destinos a `hooks.slack.com` / `hooks.slack-gov.com` sobre HTTPS y admite `dryRun` para inspeccionar el JSON antes de enviarlo.

### Anotaciones MCP de las Herramientas

Cada herramienta declara explícitamente las cuatro pistas booleanas MCP en [`src/server.ts`](./src/server.ts):

| Herramienta | `readOnlyHint` | `destructiveHint` | `idempotentHint` | `openWorldHint` |
|---|---|---|---|---|
| `fetch_external_api_metrics` | `true` | `false` | `true` | `true` |
| `append_structured_sheet_row` | `false` | `false` | `false` | `true` |
| `send_ops_alert` | `false` | `false` | `false` | `true` |

---

## Arquitectura y Mantenimiento

<div align="center">
  <img src="./docs/assets/flujo-principal.svg" alt="Diagrama de arquitectura editable que traza una solicitud MCP a través de src/index.ts, src/lib/http-security.ts, src/server.ts, los tres manejadores de herramientas y las guardas de salida en src/lib/http.ts y src/lib/google-auth.ts" width="100%" />
</div>

### Recorrido de una Solicitud en el Código

1. **Transporte y Compuerta HTTP:** [`src/index.ts`](./src/index.ts) elige `startStdio()` o `startHttpServer()` (`GET /api/health`, `/mcp`, `/sse`, `/messages`). Las peticiones HTTP pasan por [`src/lib/http-security.ts`](./src/lib/http-security.ts) (`assertHttpAuthConfigured`, `isAllowedOrigin`, `isAuthorized`, `readJsonBody`).
2. **Registro y Validación:** [`src/server.ts`](./src/server.ts) (`createOpsMcpServer`, `toToolResult`) registra las tres herramientas con esquemas Zod v4 y anotaciones booleanas explícitas, devolviendo JSON estructurado con `isError`.
3. **Manejadores de Herramientas:**
   - [`src/tools/fetch-metrics.ts`](./src/tools/fetch-metrics.ts) — `fetchExternalApiMetricsSchema`, `runFetchExternalApiMetrics`
   - [`src/tools/append-sheet-row.ts`](./src/tools/append-sheet-row.ts) — `appendStructuredSheetRowSchema`, `sanitizeSpreadsheetCell`, `runAppendStructuredSheetRow`
   - [`src/tools/send-ops-alert.ts`](./src/tools/send-ops-alert.ts) — `sendOpsAlertSchema`, `buildSlackPayload`, `assertSlackWebhookUrl`, `runSendOpsAlert`
4. **Guardas de Salida y Autenticación:**
   - [`src/lib/http.ts`](./src/lib/http.ts) — `isPrivateIp`, `assertSafeUrl`, `assertSafeUrlWithDns`, `assertSafeExtraHeaders`, `resolveEnvSecret`, `fetchWithRetry` (bloquea redirecciones 3xx y limita respuestas a 5 MiB), `sanitizePreview`, `extractByDotPath`
   - [`src/lib/google-auth.ts`](./src/lib/google-auth.ts) — `getGoogleSheetsAccessToken`

### Tabla de Mantenimiento

| Quiero cambiar | Empieza en | Cómo comprobarlo |
|---|---|---|
| Registro de herramientas, nombres o pistas MCP | [`src/server.ts`](./src/server.ts) | `npm test` (`MCP Server Registration & Tool Annotations` en [`test/tools.test.ts`](./test/tools.test.ts)) |
| Esquema REST/GraphQL, autenticación o plan `dryRun` | [`src/tools/fetch-metrics.ts`](./src/tools/fetch-metrics.ts) | `npm test` (suite `fetch_external_api_metrics` en [`test/tools.test.ts`](./test/tools.test.ts)) |
| Formato de 7 columnas, sanitización Sheets `RAW` o cabeceras webhook | [`src/tools/append-sheet-row.ts`](./src/tools/append-sheet-row.ts) | `npm test` (`append_structured_sheet_row` en [`test/tools.test.ts`](./test/tools.test.ts) y prueba de fórmulas en [`test/security.test.ts`](./test/security.test.ts)) |
| Estructura Slack Block Kit o hosts permitidos de Slack | [`src/tools/send-ops-alert.ts`](./src/tools/send-ops-alert.ts) | `npm test` (`send_ops_alert` en [`test/tools.test.ts`](./test/tools.test.ts) y validación de host en [`test/security.test.ts`](./test/security.test.ts)) |
| Reglas SSRF IP/DNS, bloqueo de redirecciones, reintentos o redacción | [`src/lib/http.ts`](./src/lib/http.ts) | `npm test` (`Security Hardening Regression Suite` en [`test/security.test.ts`](./test/security.test.ts)) |
| Firma JWT RS256 de Google Service Account o TTL de caché | [`src/lib/google-auth.ts`](./src/lib/google-auth.ts) | `npm run typecheck && npm run build` y prueba con cuenta de servicio en staging |
| Auth Bearer HTTP, reglas `Origin`, límite de cuerpo o sesiones SSE | [`src/lib/http-security.ts`](./src/lib/http-security.ts) y [`src/index.ts`](./src/index.ts) | `npm test` (pruebas HTTP/Origin en [`test/security.test.ts`](./test/security.test.ts)) + `curl http://127.0.0.1:3000/api/health` |

---

## Configuración y Manejo de Datos

Copia [`.env.example`](./.env.example) a `.env` y define solo las variables necesarias para tu flujo (los valores mostrados en ejemplos son ficticios):

| Variable | Valor por defecto | Propósito |
|---|---|---|
| `MCP_TRANSPORT` | `stdio` | Modo de transporte: `stdio` o `http` |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Interfaz y puerto HTTP (`Dockerfile` fija `HOST=0.0.0.0`) |
| `MCP_HTTP_AUTH_TOKEN` | *(requerido en HTTP)* | Token Bearer para proteger `/mcp`, `/sse` y `/messages` |
| `ALLOW_UNAUTHENTICATED_HTTP` | `false` | Usar `true` únicamente para desarrollo local HTTP sin Bearer |
| `ALLOWED_HTTP_ORIGINS` | *(solo localhost)* | Lista separada por comas de cabeceras `Origin` permitidas |
| `MAX_SSE_SESSIONS` | `100` | Máximo de sesiones `/sse` simultáneas |
| `ALLOW_PRIVATE_NETWORKS` | `false` | Usar `true` únicamente con mocks locales/privados en desarrollo |
| `ALLOWED_OUTBOUND_HOSTS` | *(HTTPS abierto)* | Lista opcional de hosts salientes permitidos (p. ej. `api.stripe.com,.googleapis.com`) |
| `ALLOWED_AUTH_ENV_VARS` | *(denylist activa)* | Lista blanca opcional para `fetch_external_api_metrics.authEnvVar` |
| `ALLOWED_WEBHOOK_ENV_VARS` | *(denylist activa)* | Lista blanca opcional para `send_ops_alert.webhookEnvVar` |
| `ALLOW_CUSTOM_SLACK_WEBHOOK_HOSTS` | `false` | Usar `true` para webhooks compatibles fuera de `hooks.slack.com` |
| `METRICS_API_TOKEN` | *(vacío)* | Credencial API de ejemplo referenciada por nombre en `authEnvVar` |
| `OPS_SHEET_WEBHOOK_URL` / `OPS_SHEET_WEBHOOK_SECRET` | *(vacío)* | URL destino webhook y cabecera opcional `X-Webhook-Secret` |
| `GOOGLE_SHEETS_DEFAULT_ID` | *(vacío)* | ID de Google Spreadsheet por defecto cuando se omite `spreadsheetId` |
| `GOOGLE_SHEETS_ACCESS_TOKEN` o `GOOGLE_SERVICE_ACCOUNT_*` | *(vacío)* | Token OAuth2 o credenciales Service Account (JSON / email + llave privada) |
| `SLACK_WEBHOOK_URL` | *(vacío)* | Webhook entrante de Slack por defecto para `send_ops_alert` |

### Privacidad y Límites de Credenciales

- **Almacenamiento local:** No escribe archivos en disco ni usa base de datos. Solo almacena temporalmente en memoria tokens OAuth2 de Google (`src/lib/google-auth.ts`) hasta 60 segundos antes de su vencimiento.
- **Credenciales:** Se leen exclusivamente desde variables de entorno del proceso. Las variables críticas del runtime (`MCP_HTTP_AUTH_TOKEN`, `GOOGLE_SERVICE_ACCOUNT_*`, `OPS_SHEET_WEBHOOK_SECRET`, `AWS_*`, `GH_TOKEN`, etc.) están bloqueadas frente a indirección desde herramientas.
- **Tráfico saliente:** Los datos solo se envían al endpoint HTTPS solicitado en `fetch_external_api_metrics`, a Google Sheets API v4 / webhook configurado en `append_structured_sheet_row`, o al webhook de Slack configurado en `send_ops_alert`.

---

## Preguntas Frecuentes

**¿Por qué el modo HTTP rechaza iniciar sin `MCP_HTTP_AUTH_TOKEN`?**  
Para evitar exponer por accidente un servidor MCP sin autenticación en un VPS o contenedor. Define `MCP_HTTP_AUTH_TOKEN`, o activa explícitamente `ALLOW_UNAUTHENTICATED_HTTP=true` solo en desarrollo local.

**¿Por qué falló una llamada con error SSRF o de redirección?**  
Por defecto se bloquean HTTP plano, IPs privadas/RFC1918/CGNAT/loopback/metadatos cloud (incluyendo IPv6 mapeadas a IPv4 y respuestas DNS privadas) y redirecciones `3xx`. Para servidores mock locales, usa `ALLOW_PRIVATE_NETWORKS=true` únicamente en desarrollo.

**¿Puedo inspeccionar las peticiones antes de tocar APIs productivas o Slack?**  
Sí. Las tres herramientas aceptan `dryRun: true` y devuelven el plan validado, la fila de 7 columnas o el JSON de Slack Block Kit sin ejecutar llamadas de red externas.

---

## Verificación y Cómo Contribuir

Ejecuta la suite completa antes de abrir un PR o reporte:

```bash
npm run typecheck     # Verificación estricta de TypeScript
npm run build         # Compilación a dist/
npm test              # 28 pruebas unitarias, integración offline y regresión de seguridad
npm audit --omit=dev  # Auditoría de dependencias de producción (0 vulnerabilidades)
npm run secret-scan   # Falla si aparecen patrones de credenciales en archivos rastreados
```

Reporta errores o mejoras en [GitHub Issues](https://github.com/gabrieldave/mcp-ops-toolkit/issues). Para vulnerabilidades de seguridad, sigue el proceso de divulgación responsable descrito en [`SECURITY.md`](./SECURITY.md) (`security@byblackeye.com`) en lugar de abrir un issue público.

---

## Créditos y Licencia

- Mantenido por **BLACK EYE Software** / **David Del Rio Colin** ([github.com/gabrieldave](https://github.com/gabrieldave)).
- Publicado bajo [Licencia MIT](./LICENSE). Consulta [`THIRD_PARTY_NOTICES.txt`](./THIRD_PARTY_NOTICES.txt) para las atribuciones de dependencias de runtime.
