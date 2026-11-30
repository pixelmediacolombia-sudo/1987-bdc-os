# Criterios obligatorios para cerrar cambios de automatizaciones

Actualizado: 2026-11-30

## Orden de validación

Para cada cambio de automatizaciones CRM, ejecutar primero las pruebas automatizadas y E2E contra el entorno local. Cuando los E2E pasen, continuar siempre con una prueba del proceso real en Chrome contra BDC OS local; el E2E no sustituye esta prueba. Si se modificó el backend, reconstruir y recrear el servicio backend; si se modificó el frontend, reconstruir y recrear frontend; si cambiaron ambos, recrear ambos. Comprobar salud del contenedor y la vista servida antes de probar.

## Criterio de cierre: 100%

No cerrar una tarea hasta que todos sus criterios de aceptación tengan evidencia aprobada (100%), sin fallas, skips ni pendientes:

1. Compilación y suites unitarias/integración relevantes pasan sobre el código actual.
2. Todos los E2E del alcance pasan contra servicios y base local; incluir regresiones, límites de dealer, persistencia, auditoría e idempotencia donde corresponda.
3. Después del E2E, Chrome reproduce el flujo con datos sintéticos identificables: configuración, guardado/publicación, disparador y ramas/nodos pertinentes.
4. Verificar el resultado persistido y el historial visible de ejecución; confirmar estado final, pasos completados, esperas/reanudaciones, errores/reintentos y auditoría según aceptación. Toasts, HTTP 2xx o un run queued no son evidencia suficiente por sí solos.
5. Verificar que los servicios recreados estén healthy y que la versión servida sea la que se probó.
6. Registrar fecha, casos ejecutados, resultado y evidencia en el inventario/bitácora del frontend. Todo criterio que no tenga una prueba identificada sigue pendiente y bloquea el cierre.

En automatizaciones visuales, cubrir conectividad de nodos, ramas verdaderas/falsas/default, fin, esperas durables y cada acción CRM implementada. Ejecutar las pruebas de persistencia/aislamiento en backend y el recorrido visible en Chrome; ambas capas son necesarias.
