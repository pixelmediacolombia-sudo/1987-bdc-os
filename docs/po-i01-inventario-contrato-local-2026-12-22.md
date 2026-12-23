# PO-I01 — contrato e importador local de inventario

La fuente real aún no está definida. Este contrato JSON permite probar una importación local autorizada por dealer y adaptar después un archivo programado, DMS o proveedor. No hay sincronización automática ni API pública de escritura.

## Entrada

El archivo UTF-8 contiene `dealerId` (UUID ya existente), `sourceId` (identificador estable de la fuente) y `units` (hasta 10.000 filas). Cada fila exige VIN de 17 caracteres, sucursal, stock, año, marca, modelo, condición (`new`/`used`), `priceCents`, moneda ISO de tres letras, millas, estado (`available`/`reserved`/`sold`/`unavailable`) y `sourceUpdatedAt` ISO. Puede traer términos promocionales, URL de ficha y fotos HTTPS. La versión de fila la asigna HGS. Sólo se almacenan fotos si `photosApproved: true`.

```json
{
  "dealerId": "11111111-1111-4111-8111-111111111111",
  "sourceId": "qa-file", "snapshotComplete": true,
  "units": [{
    "vin": "1HGCM82633A004352", "branchCode": "QA", "stockNumber": "QA-014",
    "year": 2024, "make": "Mazda", "model": "CX-5", "trim": "Touring",
    "condition": "used", "priceCents": 2090000, "currency": "USD", "mileage": 18000,
    "promotionalTerms": null, "status": "available",
    "sourceUpdatedAt": "2026-12-22T15:00:00Z",
    "listingUrl": "https://example.test/qa-014", "photoUrls": [], "photosApproved": false
  }]
}
```

## Ejecución local

Después de migrar la base y colocar el archivo en el contenedor, ejecutar manualmente:

```sh
INVENTORY_LOCAL_IMPORT=1 PGSSL=false DATABASE_URL='<base local>' \
  node -r module-alias/register dist/features/inventory/infrastructure/import-local-json.js /ruta/feed.json
```

El importador nunca marca vendidas las unidades ausentes en el archivo. El VIN es único dentro del dealer; la misma importación deja la versión intacta, una fila más antigua se rechaza y un fallo parcial conserva las unidades válidas. Devuelve conteos y códigos de filas rechazadas sin registrar datos personales. Una unidad de otra fuente no puede sobrescribirse con el mismo VIN. La tabla y los lotes tienen RLS por dealer. `snapshotComplete: true` declara que la fuente confirmó el lote completo; sólo entonces y sin filas rechazadas se renueva la confirmación de disponibilidad. Sin esa declaración, los datos se importan pero no se ofrecen.

Un corte de fuente se representa con `{"dealerId":"...","sourceId":"qa-file","sourceStatus":"interrupted","units":[]}`. No modifica el estado de las unidades; PO-I02 las retira de la oferta mientras dura el corte.

Para conectar una fuente real faltan su propietario/autorización, contrato de estados y precios, sucursales, zona horaria, frecuencia, confirmación de corte, política de fotos y acceso QA. PO-I02 definirá frescura y bloqueo de recomendaciones; este importador todavía no permite ofrecer unidades a compradores.
