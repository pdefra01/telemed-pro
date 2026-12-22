# Propuesta de uso de la plataforma Medinex
## Modelo "guardia médica virtual por suscripción"

*Documento de trabajo · Octubre 2026 · Borrador para discusión*

---

## 1. Resumen

Proponemos usar la plataforma Medinex para lanzar un servicio de **guardia médica virtual 24/7 por suscripción mensual**, inspirado en el modelo de [MediLine](https://mediline.com.ar/).

La propuesta se apoya en tres ideas:

1. **Planes escalonados y simples**, con un cupo de consultas por mes que crece con el precio, hasta llegar a consultas ilimitadas.
2. **Dos canales de venta**: venta directa a personas y familias (B2C) y convenios con empresas, aseguradoras y servicios de asistencia (B2B).
3. **Sin afectar la operación actual**: el nuevo servicio se monta como **una marca y una instancia separadas**, aprovechando que la plataforma ya funciona en modo marca blanca. La operación vigente de Medinex no se modifica.

La mayor parte del modelo ya está resuelta por la plataforma. Los desarrollos necesarios son acotados y se detallan en la sección 5.

---

## 2. El modelo de referencia: MediLine

*Información pública relevada de mediline.com.ar en octubre de 2026.*

### Qué ofrece

- Videoconsulta inmediata, 24 horas, los 365 días.
- Médicos clínicos y pediatras en todo el país.
- Recetas y certificados enviados al celular.
- Historia clínica accesible desde la app.
- Promesa de contacto con un médico "en 30 segundos".
- Disponible "con o sin obra social".

### Planes (ARS por mes)

| Plan | Precio | Incluye |
|---|---|---|
| Classic | $8.800 | Clínicos 24/7 · 2 consultas por mes |
| Plus | $13.500 | Todo lo anterior + pediatras · 4 consultas por mes · 2 personas |
| Premium | $19.500 | Todo lo anterior + consultas ilimitadas · 4 personas · integrante adicional $2.200/mes |

### Promoción de entrada: Plan Rosa (campaña "Octubre Rosa")

| Concepto | Valor |
|---|---|
| Precio promocional | $4.900 por mes, hasta el 31/10/2026 |
| Precio posterior | $7.300 por mes |
| Incluye | Videollamadas 24/7 · médicos clínicos · 2 consultas por mes · constancia de atención y certificados · prescripción de estudios complementarios · derivación a especialistas · historia clínica |
| Condiciones | Sin permanencia mínima |

Es un plan de entrada más barato que el Classic, atado a una campaña con fecha de fin: precio bajo durante la campaña y valor regular después.

### Cómo vende

- **B2C**: contratación online, sin permanencia ("activá hoy, cancelá cuando quieras"), app en Google Play y App Store y versión web.
- **B2B (inferido)**: muestra como clientes a empresas y aseguradoras (por ejemplo, una aseguradora y un servicio de asistencia). No publica cómo son esos acuerdos.

### Mensajes clave

- Rapidez: "Menos espera. Más comodidad. Más salud."
- Resolución: afirma que el 80% de las consultas se resuelven de forma virtual.
- Prueba social: "Más de 60.000 personas" usaron el servicio.

---

## 3. Modelo propuesto

### 3.1 Propuesta de valor

> Un médico por videollamada en minutos, a cualquier hora, con la receta firmada en tu WhatsApp y **tus medicamentos con 40% de descuento sobre el precio de farmacia**. Para vos y tu familia, con o sin obra social.

### 3.2 Estructura de planes (precios a definir)

Mantenemos la lógica escalonada del modelo de referencia, que es fácil de entender y empuja a pasar a un plan superior.

| Plan | Personas | Consultas por mes | Especialidades | Medicamentos | Precio sugerido |
|---|---|---|---|---|---|
| Entrada | 1 | 2 | Clínica médica | **40% de descuento** | Promocional en campaña, luego regular (ver 3.3) |
| Pareja | 2 | 4 | Clínica + pediatría | **40% de descuento** | A definir |
| Familia | Hasta 4 | Ilimitadas | Clínica + pediatría | **40% de descuento** | A definir |
| Integrante adicional | +1 | — | — | **40% de descuento** | A definir |

> **Beneficio incluido en todos los planes: medicamentos con 40% de descuento sobre el precio de farmacia.**
> Aplica a todos los integrantes del plan, en cada compra de medicamentos a través de la farmacia de la plataforma.

El plan de Entrada es el plan inicial: no hay un plan Básico aparte. Durante una campaña se vende a precio promocional; fuera de campaña, a su valor regular.

**Opcional, para diferenciarnos:** ofrecer prepago semestral o anual con meses bonificados. La plataforma ya lo soporta (por ejemplo, 12 + 2 meses).

### 3.3 Plan de entrada: precio promocional y luego valor regular

Siguiendo el Plan Rosa del modelo de referencia, proponemos un **plan de entrada** con un precio promocional durante una campaña y un valor regular después.

**Cómo funciona**

1. **Durante la campaña:** la persona se adhiere al plan de entrada a un precio promocional, con débito automático desde el primer mes.
2. **Al terminar la campaña:** la cuota pasa sola al valor regular. La persona no tiene que hacer nada.
3. **Sin permanencia:** puede darse de baja cuando quiera.

| Etapa | Qué paga | Valor sugerido |
|---|---|---|
| Durante la campaña | Cuota promocional | A definir (referencia: $4.900) |
| Después de la campaña | Cuota regular | A definir (referencia: $7.300) |

**Qué incluye (propuesta):** videoconsulta 24/7 con clínicos, 2 consultas por mes, **medicamentos con 40% de descuento sobre el precio de farmacia**, receta firmada por WhatsApp, constancia de atención y certificados, órdenes de estudios, derivación a especialistas e historia clínica.

**Campañas posibles:** fechas de concientización (Octubre Rosa, Noviembre Azul), vuelta a clases, invierno. Cada campaña puede tener su nombre, color y fecha de fin.

**Cuándo termina la promoción (a definir)**

| Opción | Cómo funciona | Ventaja | Riesgo |
|---|---|---|---|
| Por fecha de campaña | Todos pasan al valor regular el mismo día (ej. 31/10) | Simple de comunicar | Quien se adhiere el último día casi no aprovecha la promoción |
| Por meses desde el alta | Cada afiliado tiene N meses promocionales desde que se adhiere | Justo para todos | Más complejo de administrar |

**Alternativa: pago por uso el primer mes.** El primer mes la persona paga solo las consultas que hace y desde el segundo mes pasa a la cuota. Tiene cero compromiso inicial, pero no garantiza ingreso el primer mes y requiere cobrar por consulta, algo que hoy la plataforma no hace.

**Reglas sugeridas para que el modelo cierre**

- La promoción se comunica siempre junto con el valor posterior ("$X hasta el 31/10, luego $Y por mes").
- Avisar antes del primer débito con el valor regular (correo y WhatsApp), con el monto exacto.
- El plan de entrada no incluye grupo familiar: es la puerta para luego pasar a un plan superior.

### 3.4 Canales de venta

| Canal | Cómo funciona | Qué aporta la plataforma |
|---|---|---|
| Venta directa (B2C) | Formulario web, pago con Mercado Pago, activación automática | Alta 100% online, débito automático, verificación de correo y DNI |
| Asesores comerciales | Cada asesor tiene su QR o código | Atribución de cada venta y comisión fija por plan |
| Empresas (B2B) | La empresa paga el servicio para sus empleados | Convenios, carga masiva del padrón (CSV/Excel), facturación por convenio |
| Aseguradoras y asistencias | El servicio se suma como beneficio a una póliza existente | Convenios + marca blanca si el socio quiere su propia marca |

### 3.5 Ingresos

- **Cuota mensual** por suscripción, con débito automático.
- **Plan de entrada** con precio promocional por campaña y valor regular después.
- **Cuota por empleado o por póliza** en los convenios B2B.
- **Integrantes adicionales.**
- **Ingreso complementario:** venta de medicamentos a través del módulo de farmacia, que el modelo de referencia no ofrece. El precio al afiliado ya incluye el 40% de descuento, así que el margen depende del costo de compra a droguerías.

---

## 4. Cómo nos diferenciamos del modelo de referencia

| Aspecto | Modelo de referencia | Propuesta con Medinex |
|---|---|---|
| Recetas | Enviadas al celular | Firmadas digitalmente (ECDSA) y enviadas por WhatsApp desde el número de la empresa |
| Medicamentos | No ofrece | **40% de descuento sobre el precio de farmacia en todos los planes**, con catálogo, pedido y seguimiento integrados a la consulta |
| Prepago | No publica | Semestral y anual con meses bonificados |
| Fuerza de venta | No publica | Red de asesores con QR y comisiones |
| Marca para socios | No publica | Marca blanca para aseguradoras o empresas |
| Prevención | No publica | Censos de salud con recomendaciones automáticas |
| Asistencia al médico | No publica | IA que redacta la evolución clínica |

---

## 5. Qué ya resuelve la plataforma y qué falta

Relevado sobre el código actual. **Ninguno de estos cambios se hace sobre la instancia en producción**: se desarrollan y prueban para la nueva marca.

| Necesidad del modelo | Estado | Detalle |
|---|---|---|
| Suscripción mensual con débito automático | ✅ Listo | Mercado Pago integrado al alta |
| Cupo de consultas por plan (2, 4, ilimitadas) | ✅ Configuración | Los planes ya admiten cupo finito o ilimitado |
| 40% de descuento en medicamentos | ✅ Listo | La farmacia de la plataforma ya aplica el 40% sobre el precio de catálogo, calculado en el servidor para que no se pueda manipular. Hoy es igual para todos los planes, que es lo que se propone. Requiere que el precio de catálogo sea el precio de farmacia de referencia |
| Cantidad de personas por plan | ✅ Configuración | Cada plan define su máximo de integrantes. A validar el caso de 2 personas |
| Historia clínica y videoconsulta | ✅ Listo | — |
| Recetas al celular | ✅ Listo | PDF firmado + envío por WhatsApp |
| Convenios con empresas y carga masiva | ✅ Listo | — |
| Asesores y comisiones | ✅ Listo | — |
| Marca propia | ✅ Configuración | Nueva marca (nombre, logo, colores) sobre la misma plataforma |
| Atención inmediata | ⚠️ A validar | Hoy existe sala de espera y turno "para hoy". Falta confirmar si alcanza para una guardia a demanda con asignación automática al primer médico libre |
| Constancia de atención y certificados emitidos por el médico | 🔧 Desarrollo | Hoy el paciente puede subir un certificado, pero el médico no lo emite. Se puede reutilizar la firma digital de las recetas |
| Certificado laboral válido según la Ley 27.802 | 🔧 Desarrollo + trámite | El nuevo art. 210 de la LCT exige firma digital a través de una plataforma autorizada por la Ley 27.553, inscripta en ReNaPDiS, y médicos inscriptos en REFEPS. Debe incluir diagnóstico, tratamiento y días de reposo. La firma actual de recetas (ECDSA con PIN) es propia de la plataforma: hay que validar si alcanza o si se necesita firma digital con certificador licenciado |
| Órdenes de estudios complementarios | 🔧 Desarrollo | Hoy el médico emite recetas de medicamentos, no órdenes de estudios |
| Derivación a especialistas | 🔧 Desarrollo | No existe un circuito de derivación |
| Baja autogestionada por el afiliado | ⚠️ A validar | Hoy la baja la gestiona la administración |
| Precio promocional que pasa solo al valor regular | 🔧 Desarrollo | Hoy cada afiliado conserva para siempre el precio con el que se adhirió, y la base de datos impide cambiar el precio de un plan en uso. Hay que agregar un "escalón" de precio programado por afiliado y validar con Mercado Pago cómo cambiar el monto del débito |
| Planes de campaña con fecha de fin | ✅ Configuración | Se puede crear y retirar un plan de la oferta. Falta que se retire solo en la fecha de fin |
| Aviso previo al débito con el valor regular | 🔧 Desarrollo | Hay envío de correos y WhatsApp; falta este aviso |
| Cobro por consulta (solo si se elige la alternativa de pago por uso) | 🔧 Desarrollo | Hoy no se cobra por consulta. Se puede reutilizar el pago único de Mercado Pago que ya usa el alta |
| Integrante adicional con precio propio | 🔧 Desarrollo | El plan tiene precio fijo; falta un cargo extra por integrante |
| Especialidad habilitada según el plan (pediatría) | 🔧 Desarrollo | Hoy el plan no restringe especialidades |
| App en las tiendas | 🔧 Desarrollo | Hoy es web adaptable a celular. Opción intermedia: app instalable desde el navegador (PWA) |

---

## 6. Decisiones pendientes

Estas definiciones son de negocio y condicionan el resto:

1. **Precios** de cada plan y del integrante adicional.
2. **Cupos** de consultas por plan.
3. **Plan de entrada**: precio promocional, valor regular y si la promoción termina por fecha de campaña o por meses desde el alta (sección 3.3).
4. **Especialidades** incluidas en cada plan.
5. **Cobertura horaria real**: una guardia 24/7 exige guardias médicas cubiertas en todos los turnos. Definir el plantel y el costo por consulta.
6. **Nombre y marca** del nuevo servicio.
7. **Primer canal**: arrancar por B2C, por B2B o por los dos.
8. **App nativa o web instalable** para el lanzamiento.
9. **Alcance del 40% en medicamentos**: solo en la farmacia de la plataforma o también en una red de farmacias adheridas (esto último requiere convenios y desarrollo). Definir también si aplica a todo el catálogo o con exclusiones.
10. **Habilitación regulatoria**: inscribir la plataforma en ReNaPDiS y definir el esquema de firma digital de los médicos, condición para emitir certificados laborales y recetas válidas (Leyes 27.553 y 27.802). Consultar con un asesor legal antes del lanzamiento.

---

## 7. Hoja de ruta sugerida

| Fase | Objetivo | Contenido |
|---|---|---|
| 0 · Definición | Cerrar el modelo | Decisiones de la sección 6 |
| 1 · Lanzamiento mínimo | Vender con lo que ya existe | Nueva marca, planes configurados, venta B2C y asesores |
| 2 · Guardia a demanda | Cumplir la promesa de inmediatez | Asignación automática al primer médico libre, plan de entrada con precio promocional, constancias, certificados, órdenes de estudios y derivaciones |
| 3 · Planes completos | Igualar y superar la oferta de referencia | Integrante adicional, especialidades por plan, baja autogestionada |
| 4 · Escala | Crecer por canales | App instalable o nativa y convenios con aseguradoras en marca blanca |

---

*Las cifras del modelo de referencia corresponden a información pública y pueden cambiar. Los precios propuestos quedan a definir por la dirección.*
