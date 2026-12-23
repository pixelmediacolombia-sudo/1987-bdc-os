# Bitácora de pruebas — inventario y conversación

## Pendiente: recorrido sintético completo (PO-I02 + PO-S01)

**Estado:** programado para la integración de propuestas de vehículos en conversaciones; todavía no ejecutado.

Crear un dealer, fuente, unidades con fotos aprobadas, contacto y conversación sintéticos en la base aislada de QA. Desde la bandeja, analizar la conversación, consultar el inventario de ese dealer, elegir una unidad disponible y generar una propuesta que incluya el VIN, precio y versión confirmados. Revisar el borrador, revalidar la unidad inmediatamente antes del envío y comprobar que la respuesta queda vinculada a la conversación y que el resultado de entrega se registra correctamente. La prueba debe recorrer también el siguiente paso comercial permitido por el flujo, sin dar por realizada una entrega que el proveedor no confirmó.

Repetir el recorrido cambiando el precio, reservando o vendiendo la unidad, retirándola de un lote completo, interrumpiendo la fuente y dejando vencer su confirmación. En cada caso, la propuesta debe quedar bloqueada antes del envío; la conversación y cualquier cita existente deben conservarse. Verificar aislamiento entre dealers, fotos aprobadas y ausencia de imágenes cuando no estén autorizadas.

La ejecución local puede usar un doble de proveedor de mensajería y debe etiquetarse como sintética. La entrega real, frecuencia de fuente y cualquier integración con anuncios o citas se probarán aparte cuando existan contratos y credenciales autorizados.
