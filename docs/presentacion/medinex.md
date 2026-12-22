# Medinex

**Plataforma integral de salud digital**

## Telemedicina, afiliados, cobranza y farmacia. En un solo sistema.

Medinex es una plataforma para operar un servicio de telemedicina por suscripción de punta a punta: desde que una persona se adhiere desde su celular hasta que recibe su receta firmada por WhatsApp y el medicamento se descuenta del stock. Sin integrar cinco sistemas distintos.

`Videoconsulta en vivo` · `Receta con firma criptográfica` · `Débito automático con Mercado Pago` · `Padrón y grupo familiar` · `Farmacia con Pareto ABC` · `Asistente clínico con IA`

| | |
|---|---|
| **5** | perfiles: paciente, médico, administrador, asesor y farmacia |
| **1** | única base de datos para clínica, finanzas y stock |
| **100+** | migraciones de base de datos versionadas |
| **90+** | suites de pruebas automatizadas (app, servidor y base de datos) |

---

## El problema

### Una prestadora de telemedicina hoy opera con parches

El mercado ofrece buenas piezas sueltas, pero nadie las une. El resultado: datos duplicados, conciliaciones manuales y pacientes que se pierden entre sistemas.

| Lo habitual | Con Medinex |
|---|---|
| Una app de videollamadas que no sabe si el paciente pagó. | La cobertura del afiliado habilita (o no) la consulta en el momento. |
| Un sistema de historia clínica separado de la facturación. | La consulta, la receta y la factura comparten el mismo registro. |
| Planillas para el padrón de afiliados y los convenios. | Padrón con grupo familiar, convenios corporativos e importación masiva. |
| Cobranza conciliada a mano contra el extracto bancario. | Pagos de Mercado Pago que se asientan solos en la cuenta corriente. |
| Recetas en PDF sin forma de comprobar que no fueron alteradas. | Cada receta lleva firma digital ECDSA verificable por el paciente. |
| El stock de farmacia en otro software, sin vínculo con lo recetado. | Recetar descuenta stock por lote y vencimiento (FIFO). |

---

## Recorrido completo

### De la adhesión a la receta, sin intervención manual

1. **Adhesión** — Formulario público con QR del asesor, verificación de correo por código y fotos del DNI.
2. **Pago** — Suscripción o primer pago en Mercado Pago, obligatorio para completar el alta.
3. **Activación** — La cuenta se activa sola y el afiliado recibe el correo para crear su contraseña.
4. **Consulta** — Turno o sala de espera virtual y videoconsulta con el médico.
5. **Receta** — Firmada con PIN, enviada por WhatsApp desde el número de la empresa.

---

## Módulos

### Una experiencia pensada para cada rol

#### Paciente / afiliado — Su salud y su plan, en el bolsillo

- Panel con turnos, pagos, credencial digital e historia clínica.
- Videoconsulta optimizada para celular, con sala de espera.
- Recetas descargables con sello de verificación criptográfica.
- Gestión del grupo familiar cubierto por el plan.
- Catálogo de farmacia y seguimiento del pedido.
- Censos de salud con recomendaciones automáticas.

#### Médico — Un centro de comando clínico

- Cola de pacientes en tiempo real y métricas de su jornada.
- Fichado de entrada y salida validado por IP o geolocalización de la sucursal.
- Asistente con IA que convierte notas rápidas en una evolución formal (SOAP).
- Vademécum con stock en vivo al momento de recetar.
- Firma de recetas con PIN de 6 dígitos y claves ECDSA P-256.
- Búsqueda de pacientes por DNI en toda la red.

#### Administración — El negocio completo en una pantalla

- Padrón de afiliados, convenios corporativos e importación CSV/Excel.
- Catálogo de planes versionado: un cambio de precio nunca afecta a quien ya está adherido.
- Cuenta corriente por afiliado: facturas, pagos, recibos correlativos y ajustes.
- Ventanas de cobertura con estado explícito: activa, vencida o sin abrir.
- Estado de resultados (ingresos, egresos y margen) y exportación contable.
- Analítica por médico y período, horas de guardia y campañas epidemiológicas.

#### Asesores comerciales — Venta trazable de punta a punta

- Código o QR propio: cada adhesión queda atribuida a su asesor.
- Panel de ventas y comisiones fijas por plan vendido.
- Cartelera de anuncios de la gerencia.
- Autogestión de datos personales y contraseña.

#### Farmacia — Un ERP de farmacia integrado a la consulta

- Catálogo con stock mínimo y punto de reposición.
- Stock por lote con trazabilidad de vencimientos.
- Órdenes de compra automáticas ante stock crítico.
- Recepción de mercadería en un clic.
- Proveedores con cuenta corriente.
- Clasificación Pareto ABC y umbrales sugeridos.

---

## Diferenciadores

### Lo que lo distingue de las soluciones del mercado

1. **Todo en una sola base** — Clínica, padrón, cobranza y stock comparten los mismos datos. No hay exportaciones entre sistemas ni números que no cierran.
2. **Cobranza recurrente nativa** — Débito automático y Checkout Pro de Mercado Pago integrados al alta. Los pagos se asientan solos, son idempotentes y los casos dudosos van a revisión del administrador.
3. **Recetas imposibles de adulterar** — Firma digital ECDSA por médico: cualquier modificación del documento se detecta en pantalla. Los PDF se guardan en almacenamiento privado con enlaces temporales.
4. **Identidad sin duplicados** — DNI, CUIL y teléfono únicos en todo el padrón, controlados en la aplicación y garantizados por la base de datos aun ante altas simultáneas.
5. **Reglas de negocio protegidas** — Un plan en uso no puede cambiar de precio: se crea una nueva versión. La cobertura otorgada es una foto inmutable, nunca se recalcula hacia atrás.
6. **WhatsApp sin exponer al médico** — La receta llega al paciente como adjunto desde el número de la empresa. El teléfono personal del profesional nunca aparece.
7. **IA al servicio del médico** — Un asistente redacta la evolución clínica estructurada a partir de notas rápidas. El médico revisa y decide; la IA no reemplaza su criterio.
8. **Marca blanca** — La misma plataforma se presenta con distintas marcas, logos y colores. Lista para operar más de una prestadora.
9. **Pensado para Argentina** — DNI y CUIL, teléfonos normalizados, Rapipago, transferencia, matrículas MN/MP y calendario de facturación local.

---

## Comparativa

### Medinex frente a las alternativas habituales

Comparación por categoría de producto, no contra un proveedor puntual.

| Capacidad | Apps de telemedicina | Historia clínica (HIS / EMR) | ERP o gestión administrativa | **Medinex** |
|---|---|---|---|---|
| Videoconsulta integrada | Sí | A veces | No | **Sí** |
| Historia clínica y recetas | Básica | Sí | No | **Sí, con firma ECDSA** |
| Padrón con grupo familiar y convenios | No | Parcial | Genérico | **Sí** |
| Suscripciones y débito automático | Pago por consulta | No | Requiere integración | **Mercado Pago nativo** |
| Cobertura que habilita la atención | No | No | No | **Sí, en tiempo real** |
| Cuenta corriente y estado de resultados | No | No | Sí | **Sí** |
| Farmacia: stock por lote, compras, Pareto | No | No | Módulo aparte | **Sí, ligado a la receta** |
| Red de asesores y comisiones | No | No | Parcial | **Sí, con QR propio** |
| Asistente clínico con IA | Variable | Variable | No | **Sí** |
| Marca blanca | Variable | No | No | **Sí** |

*Sí: incluido · Parcial / variable: depende del proveedor o requiere desarrollo extra · No: fuera de su alcance habitual.*

---

## Confianza

### Seguridad y robustez desde el diseño

- **Datos sensibles protegidos** — Seguridad a nivel de fila en la base de datos: cada rol ve solo lo que le corresponde. Fotos de DNI y recetas en almacenamiento privado con enlaces que vencen.
- **Operaciones a prueba de fallas** — Pagos idempotentes, reconciliación diferida, activaciones trabadas que se detectan y liberan, y límites de intentos contra abuso.
- **Calidad verificable** — Pruebas automatizadas en la interfaz, el servidor y la base de datos (pgTAP). Cada cambio de esquema es una migración versionada y reproducible.

---

## Tecnología

### Un stack moderno, sin dependencias cautivas

Construido sobre tecnologías abiertas y ampliamente adoptadas, desplegable en infraestructura propia mediante contenedores.

`React 19 + TypeScript` · `Vite` · `Tailwind CSS` · `Supabase (PostgreSQL, Auth, Realtime, Storage)` · `LiveKit (video WebRTC)` · `Node.js + Express` · `Mercado Pago` · `Google Gemini` · `WhatsApp (WAHA)` · `Docker / Coolify` · `Vitest · Playwright · pgTAP`

---

## ¿Querés verlo funcionando?

Medinex ya opera en producción. Coordinemos una demostración guiada por cada perfil: paciente, médico y administración.

---

*Medinex · Plataforma integral de telemedicina · Desarrollado por Pablo De Francesco*
