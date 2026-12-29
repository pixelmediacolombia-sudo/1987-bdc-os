# Reglas de trabajo del backend

## Código legible y estilo original

- Respeta el estilo original del proyecto y del archivo que estés editando. No inventes una
  convención distinta para cada entrega.
- No escribas código fuente minificado, comprimido ni con funciones, métodos o varias instrucciones
  acumuladas en una sola línea. Esto aplica a componentes, repositorios, tipos, pruebas, scripts y
  CSS.
- Usa dos espacios de indentación, espacios normales en imports, objetos, tipos y operadores, y
  saltos de línea para los bloques y las propiedades que lo necesiten.
- Conserva las comillas dobles y los puntos y coma del backend original. Separa los imports del
  resto del archivo y los métodos o funciones extensos entre sí con una línea en blanco.
- Mantén rutas, controladores, servicios, repositorios y contratos legibles: propiedades,
  validaciones, condiciones e instrucciones en líneas e indentación claras. No compactes el código
  para ahorrar líneas, tiempo o tokens.
- Usa la configuración local de Prettier. Ejecuta `npm run format` y `npm run format:check` antes de
  dar por terminados cambios de código.
- El formato no debe cambiar reglas de negocio, mensajes, valores de cadenas, datos QA ni
  comportamiento visual. Los archivos generados de `dist`, dependencias y evidencia temporal quedan
  fuera del formato del código fuente.

## Responsabilidad de las capas

- Las rutas declaran URLs, middleware y enlace al controlador. No concentres la lógica de negocio en
  archivos de rutas.
- Los controladores gestionan la petición y delegan en servicios, dominio y persistencia según las
  capas existentes.
- Mantén legibles las consultas y scripts embebidos que edites; conserva literalmente los valores y
  parámetros y verifica cualquier cambio en una cadena ejecutable.

## Continuidad del proyecto

- Conserva las cuentas QA existentes, sus credenciales, sesiones anteriores, pertenencia al dealer y
  casos permanentes. Limpia únicamente datos temporales propios de las pruebas.
- Mantén el estilo Raster/HGS de la aplicación. Una corrección de formato del código no autoriza un
  rediseño de la interfaz.
- Reconstruye y recrea los contenedores locales afectados antes de la validación final de los
  cambios de aplicación. Ejecuta las comprobaciones pertinentes y revisa la app en Chrome.
- Entrega links a los archivos modificados. No hagas staging, commit ni push salvo que el usuario lo
  solicite expresamente.
