# PO-M01: atribución de origen, cierre local

## Contrato implementado

- Cada mensaje entrante con referencia publicitaria crea un `marketing_touchpoint` por dealer, contacto, conversación y mensaje. Guarda ID de mensaje del proveedor, canal, procedencia, clic, anuncio, campaña si existe, hora del proveedor y hora de registro. La referencia de cada mensaje se analiza por separado en webhooks con varios mensajes.
- El primer clic que ya conserva `contacts` sigue siendo la fuente inicial. Los touchpoints posteriores forman el historial; un reintento del mismo mensaje no agrega una segunda entrada ni cambia su procedencia. La fila de touchpoint solo admite lectura e inserción para el rol de ejecución.
- La señal de calificación se vincula al mensaje entrante que produjo la transición. Solo un clic comprobado en ese mensaje deja el evento `pending` para CAPI. Un mensaje orgánico queda `skipped_no_attribution`. Una fuente ausente, duplicada o heredada queda `needs_attribution_review`.
- Un gestor del dealer o administrador puede resolver la revisión desde Configuración. Debe elegir un mensaje del mismo contacto y dealer y dejar un motivo. La decisión y el actor quedan en el evento y en la auditoría. Confirmar un clic pone el evento en cola; solo podría enviarse si la configuración CAPI del dealer se activa. El asesor no tiene este permiso.
- El `event_id` y la primera asociación del evento no cambian en reintentos. El worker aparta eventos antiguos pendientes sin vínculo de mensaje/touchpoint antes de reclamar envíos. No se deduce un clic desde el campo heredado del contacto.

## Verificación y límites

- QA-018 local cubre entrada A sin calificar, entrada B que motiva la señal, reintento de B, conversación orgánica del mismo contacto, aislamiento de un segundo dealer, revisión y permisos, y RLS. La prueba de worker usa proveedor simulado; no se enviaron señales a Meta.
- La atribución conserva B como fuente del hito aunque posteriormente se elija otro vehículo. El vínculo con venta verificada por DMS y su informe pertenecen a PO-R01; no se afirma una venta en PO-M01.
- No se reconstruyen touchpoints históricos desde `contacts.ctwa_clid`: ese campo carece de vínculo fiable con el mensaje que originó cada hito. Los eventos históricos pendientes sin ese vínculo requieren revisión humana.
- La decisión entre emisor GHL y HGS directo, sus pruebas de conciliación y la aceptación productiva siguen en PO-M03/M04 y APX-G; este cambio no activa CAPI ni cambia el emisor por dealer.

## Despliegue y reversión

La migración es aditiva. Antes de desplegar, respaldar la base y registrar el estado de `meta_capi_enabled` y `qualification_signal_enabled` por dealer. Migrar antes de levantar el código nuevo y validar conteos de eventos por estado y acceso entre dealers. No activar CAPI por esta migración.

Para revertir la aplicación, desactivar primero `meta_capi_enabled` de los dealers afectados y detener el worker; luego regresar al binario anterior. Conservar las columnas y la tabla aditivas hasta conciliar eventos y decidir si se requiere una migración de retiro. No borrar touchpoints ni eventos de revisión durante el rollback. Un binario anterior podría no reconocer el nuevo estado de revisión; comprobar la versión de worker y su consulta de cola antes de reactivarlo.
