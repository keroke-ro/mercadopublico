---
"mercadopublico": minor
---

El cliente comparte consultas idénticas en curso, aprovecha las pausas entre v1 y Compra Ágil, respeta `Retry-After` y mide la espera y los intentos reales. El sync evita detalles repetidos y la conversión reutiliza cada paridad del documento.

MCP permite buscar solo en el store con `soloLocal`, limitar la espera remota con `esperaApiMs` y reutilizar durante un minuto las búsquedas de Compra Ágil. La CLI y MCP aceptan el límite superior de publicación.

En MCP, `search`, `fetch` y `organismos` responden desde la caché sin esperar a que termine la consulta de otra llamada. `storeArchivo` escribe por trozos (menos memoria y más rápido), no reescribe el archivo si nada cambió y acepta `reusoMs` para reabrir sin volver a parsear; `mercadopublico mcp` lo usa con 1 minuto.
