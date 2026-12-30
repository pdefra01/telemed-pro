# Manual del Usuario — Plataforma MEDINEX v2.0

Bienvenido al manual oficial de la plataforma **MEDINEX**. Este documento guía a los usuarios (Pacientes, Médicos y Administradores) en el uso de las herramientas del sistema, incluyendo los módulos de **Receta Electrónica Criptográfica**, **Control de Jornada Laboral y Geofencing por IP**, **Indicadores y Analítica Evolutiva**, **Ficha Médica Integral**, **Vademécum & Stock de Medicamentos** y el **Módulo de Encuestas y Campañas de Censado Epidemiológico**.

---

## 🚀 Guía Rápida por Rol

| Rol | Flujo Principal | Acceso por Defecto |
|-----|-----------------|--------------------|
| **Paciente** | Responder censos, ver recetas verificadas y gestionar grupo familiar | DNI o Email / `password123` |
| **Médico** | Fichar jornada por IP, atender consultas, consultar vademécum y emitir recetas firmadas con PIN | `medico@medinex.com.ar` / `medico123` |
| **Administrador** | Administrar usuarios y sucursales, auditar tendencias evolutivas y lanzar campañas epidemiológicas | `admin@medinex.com` / `password123` |

---

## 👤 1. Módulo para Pacientes y Afiliados

### 1.1. Gestión del Perfil y Grupo Familiar (`/profile`)
Desde la sección **Mi Perfil**, el afiliado titular puede mantener actualizada su información médica y familiar:
- **Datos del Titular**: Actualización de nombre, teléfono, dirección, **Grupo Sanguíneo** (A+, O+, etc.) y **Fecha de Nacimiento**.
- **Grupo Familiar**: Alta y baja de dependientes cubiertos por el plan de salud (cónyuge, hijos, padres). Los familiares quedan vinculados automáticamente al grupo familiar del titular.
  - El plan **Individual** cubre solo al titular (sin familiares). El plan **Familiar** cubre al titular y hasta 4 familiares.
  - Un DNI/CUIL solo puede pertenecer a un grupo o plan; el teléfono del titular también es único.

#### Planes y precios vigentes
| Plan / opción de pago | Precio |
|---|---|
| Individual | $14.999 por mes |
| Familiar (débito, débito QR, efectivo, transferencia, Rapipago, link) | $49.999 por mes |
| Familiar con débito automático en tarjeta de crédito | $39.999 por mes |
| Familiar prepago semestral (6 + 1 meses) | $239.994 |
| Familiar prepago anual (12 + 2 meses) | $479.988 |

**Fotos del DNI del titular (obligatorio)**: en el paso 1 hay que subir una foto del **frente** y otra del **dorso** del DNI (JPG, PNG o WEBP; desde el celular se puede sacar la foto en el momento). Sin las dos no se puede avanzar. Las fotos se guardan en un espacio privado: solo los administradores las ven, al abrir **Revisar** en **Afiliados > Solicitudes de Adhesión (QR)**, con un link que vence a los 10 minutos. Si una carga de fotos no termina en una solicitud, el sistema borra esas fotos automáticamente pasadas 24 horas.

**Alta con Mercado Pago (obligatorio)**: toda adhesión termina en un paso de Mercado Pago, sea cual sea el plan o la opción de pago. La afiliación no se completa si no se puede crear el link de pago: el formulario muestra un error y un botón **Reintentar**, que repite solo la llamada a Mercado Pago para la misma solicitud (nunca genera una solicitud nueva). Al finalizar, el paso de éxito muestra **Ir a pagar con Mercado Pago**.

| Opción de pago | Qué se crea en Mercado Pago |
|---|---|
| Individual, Familiar con débito automático en tarjeta de crédito, débito y débito QR | Suscripción mensual (débito automático) |
| Prepago semestral / anual | Suscripción con cobro recurrente cada 6 / 12 meses |
| Familiar con efectivo, transferencia o link | Pago único del primer período con Checkout Pro; los períodos siguientes se cobran por factura |
| Familiar con Rapipago | Ticket de pago en efectivo para el primer período (ver más abajo); los períodos siguientes se cobran por factura |

**Verificación de correo (obligatoria)**: en el primer paso el titular recibe un código de 6 dígitos en su correo y debe ingresarlo para continuar. Se puede desactivar solo de forma explícita con `EMAIL_VERIFICATION_REQUIRED=false` (servidor) y `VITE_EMAIL_VERIFICATION_REQUIRED=false` (formulario), siempre las dos juntas.

**Activación automática**: cuando el paso de Mercado Pago se completa, la cuenta del afiliado se activa sola, sin aprobación del administrador y sin esperar la confirmación del pago. El afiliado recibe un correo para crear su contraseña. Antes de activar, el sistema confirma que el correo fue verificado con el código y que el DNI/CUIL del titular y de los familiares no pertenece a otra cuenta. Si la activación automática no puede completarse (correo sin verificar, DNI/CUIL ya registrado o un error), la solicitud queda **pendiente** y el administrador la aprueba o rechaza manualmente desde **Afiliados** como hasta ahora.

**Activaciones trabadas**: mientras una activación está en curso, la solicitud aparece en **Afiliados > Solicitudes de Adhesión (QR)** con la marca **Activando…** y el botón **Aprobar y Registrar** queda deshabilitado. Si pasan más de **10 minutos** y la solicitud sigue pendiente (por ejemplo, el servidor se reinició en medio de la activación), se considera trabada: la lista la marca como **Activación trabada** y, al abrir **Revisar**, aparece el botón **Liberar**.

- **Liberar** pide confirmación, borra la cuenta de acceso incompleta que se había creado para el titular (y lo que la activación alcanzó a crear para ella, como el grupo familiar) y deja la solicitud pendiente, lista para **Aprobar y Registrar**.
- Se rechaza (con un mensaje que lo explica) si la activación todavía está en curso (menos de 10 minutos), si la solicitud ya no está pendiente o no tiene una activación trabada, o si la cuenta encontrada no es segura de borrar: está vinculada a otra afiliación aprobada, no es una cuenta de paciente, es anterior a la activación o ya tiene turnos o historia clínica. En ese caso, revisar la cuenta antes de volver a intentar.
- Mientras la solicitud está trabada, el formulario público informa al afiliado que su solicitud quedó pendiente de revisión.

**Límite de intentos**: la activación desde el formulario público admite hasta 10 intentos cada 15 minutos por dirección IP. Al superarlo, el formulario sigue al paso de pago y la solicitud queda pendiente de revisión; el administrador puede aprobarla manualmente.

**Primer pago con Checkout Pro:** una vez acreditado y aprobada la solicitud (automáticamente o por el administrador), el pago queda asentado en la cuenta del afiliado (factura del mes pagada, movimiento de cargo y de pago con recibo, plan activo y cobertura abierta si no la tenía). Da igual si el pago llega antes o después de la aprobación. Si se abona más que el importe de la factura, la diferencia queda como saldo a favor. Si el asiento no puede completarse por un motivo de negocio (por ejemplo, el afiliado no tiene plan), la solicitud queda en revisión del administrador; los errores técnicos se reintentan solos.

**Pago en efectivo con Rapipago / Pago Fácil**: el formulario de adhesión ofrece **Rapipago / Pago Fácil** como opción de pago del plan Familiar; Pago Fácil, junto con Rapipago, también se puede elegir después desde la pantalla **Pagos** del afiliado, **sin necesidad de que exista una factura emitida** (ver más abajo). En ambos casos el sistema genera un **ticket con un código de pago** válido por **3 días**:
- El ticket se muestra en la app (monto, código con botón **Copiar código**, fecha de vencimiento y **Abrir comprobante**) y además se envía por **correo** y por **WhatsApp** al afiliado (según tenga correo o teléfono cargado; si el envío falla, el ticket igual queda en la app).
- El afiliado muestra el código en la ventanilla de Rapipago o Pago Fácil y paga.
- La acreditación **no es instantánea**: el pago se registra cuando Rapipago / Pago Fácil lo informan a Mercado Pago, después de pagar en ventanilla. Una vez acreditado se asienta como cualquier otro pago: factura marcada como pagada y recibo o, en el alta, primer pago de la solicitud. Un ticket pendiente no registra nada en la cuenta corriente.
- Por cada factura, cuota o solicitud de adhesión existe **un solo ticket abierto**: si el afiliado vuelve a apretar la opción de efectivo (o recarga la pantalla), se le muestra el mismo ticket, sin generar otro ni reenviarlo. Pasados los 3 días el ticket vence y se puede generar uno nuevo.
- No se genera un ticket para una factura que ya no está pendiente de pago ni para un primer pago ya acreditado.

**Pagar la cuota en efectivo sin factura emitida**: el afiliado no necesita tener una factura emitida para pagar en efectivo.
- En **Mis Pagos** aparece **Pagar en efectivo** con el **período** y el **monto** que se van a cobrar (por ejemplo, "Cuota 2026-12"). Se ofrece siempre la **cuota impaga más antigua**; cuando se paga, se ofrece la siguiente. Si ya hay una factura emitida, se cobra esa factura por su importe.
- Sin factura, el monto es el **costo mensual de la ventana de cobertura** del afiliado, es decir, lo mismo que asienta el ciclo mensual. Un **mes de bonificación** no tiene nada para pagar.
- Cuando el pago se acredita, el sistema **emite la factura de ese período y asienta el pago**. Si después se corre el ciclo mensual, **reutiliza esa factura y no cobra dos veces**.
- **No se ofrece** (y el botón de asesores y administradores lo rechaza con un mensaje) cuando el afiliado tiene el **débito automático activo**, está **cancelado o suspendido**, **no tiene plan o no tiene ventana de cobertura**, está en un plan **prepago o de varios meses**, es un afiliado de **convenio** o de un **grupo familiar de asesor**, o **no tiene nada impago**.
- Si el pago se acredita pero no puede asentarse (afiliado cancelado o suspendido, o sin ventana de cobertura), queda **diferido** y aparece para que un administrador lo resuelva; no se asienta nada hasta entonces.

**Link de efectivo (envío al afiliado)**: asesores, supervisores y administradores pueden enviarle al afiliado un **link de efectivo** por **WhatsApp** o **correo**, para que pague su cuota en Rapipago o Pago Fácil.
- *Asesores y supervisores*: en **Cobranzas**, el bloque **Enviar link de efectivo (Rapipago / Pago Fácil)** tiene los botones **WhatsApp**, **Email** y **Copiar link**. *Administradores*: en **Afiliados**, el modal **Reenviar link de pago** tiene el mismo bloque con **WhatsApp** y **Email**.
- Pueden usarlo el asesor dueño del afiliado, el supervisor de ese asesor y el administrador (para cualquier afiliado).
- El mensaje **no trae un ticket ni un código**: solo incluye un link a la pantalla **Pagos** de la app (`/#/payments`), donde el afiliado (que debe iniciar sesión) elige **Rapipago** o **Pago Fácil** y se genera el ticket como se explicó arriba.
- **No requiere una factura emitida**: alcanza con que el afiliado deba una cuota (la impaga más antigua). Se rechaza con un mensaje cuando no corresponde: "El afiliado tiene el débito automático activo.", "El afiliado no permite pagos en este momento." (cancelado o suspendido), "No hay una cuota para pagar." (sin plan, sin ventana de cobertura o sin nada impago), "Este mes no tiene cuota para pagar." (mes de bonificación) o "No se puede pagar esta cuota en efectivo." (plan prepago o de varios meses, convenio, grupo familiar de asesor). Si falta un correo o teléfono válido, se avisa y no se envía.

**Envío automático con el ciclo mensual (administradores)**: en **OCC Billing Center** (`/billing`), junto a **Procesar Ciclo Mensual**, hay una casilla **Enviar link de pago en efectivo (Rapipago / Pago Fácil) a los afiliados sin débito automático**, **tildada por defecto**.
- El envío ya **no depende de que exista una factura emitida**: alcanza a **todo afiliado con plan que debe el período**.
- Con la casilla tildada, al terminar el ciclo se envía el link a todos los afiliados con plan que deben el período y **no** tienen débito automático activo (quedan afuera cancelados, suspendidos, sin ventana de cobertura, planes prepagos o de varios meses, convenios, grupos familiares de asesor y meses de bonificación). Se intenta por **WhatsApp y por correo**. Cada corrida alcanza hasta **500** afiliados, y el endpoint admite una simulación (`dryRun`) que no envía nada.
- Nunca se envía dos veces al mismo afiliado por el mismo período: si se vuelve a correr el ciclo, esos afiliados figuran como ya notificados.
- Al final, el mensaje del ciclo agrega la línea **Links de efectivo: X enviados, Y sin contacto, Z con error, W ya notificados**.
- Si el envío falla, el resultado del ciclo no cambia (se avisa aparte). Un afiliado cuyo envío falló se puede reintentar volviendo a correr el ciclo; los ya enviados no se repiten.

**Probar el aviso de cobros (administradores)**: en **OCC Billing Center** (`/billing`), el botón **Probar aviso de cobros** (junto a **Conciliar Pagos**) envía un WhatsApp de prueba, marcado como "No es un cobro real", a los teléfonos configurados para los avisos de débito automático, para verificar que lleguen; hay que esperar unos 30 segundos entre pruebas.

**Recordatorio del ciclo mensual (administradores)**: en **OCC Billing Center** (`/billing`), arriba de todo, aparece el aviso **Todavía no corriste el ciclo de facturación de AAAA-MM.** con el botón **Ir a Procesar Ciclo Mensual**, que lleva al botón **Procesar Ciclo Mensual** (no corre el ciclo solo).
- Se muestra desde el **primer día hábil del mes** (lunes a viernes, calendario de Argentina; por ahora no se tienen en cuenta los feriados) y mientras el período actual no tenga una corrida registrada. No aparece sábados ni domingos.
- El período es el mismo que usa el ciclo: el **mes en UTC**. A la noche del último día del mes (hora de Argentina) el aviso espera al mes siguiente.
- Cada vez que el ciclo termina bien, incluso si no facturó nada porque todo ya existía, se **registra la corrida** y el aviso desaparece. Si el ciclo falla, no se registra.
- Si no se pueden leer las corridas, el aviso simplemente no se muestra. No hay envío automático, ni correo ni notificaciones.

**Alta, antigüedad y primer cobro (administradores)**: en **Afiliados > Afiliados Activos**, bajo el nombre de cada afiliado directo (no aparece para asesores) se ve **Alta** (fecha de alta de la cuenta), **Antigüedad** (tiempo desde el alta: días si es menos de un mes, luego meses y años) y **Primer cobro** (fecha del primer pago registrado, o **Sin cobros registrados** si todavía no hay). Las fechas son d/m/aaaa en hora de Argentina. El primer cobro se registra desde la incorporación de esta función: los afiliados con pagos anteriores sin fecha verificada muestran **Sin cobros registrados**.

**Registrar una transferencia (administradores)**: en **Afiliados**, el botón **Registrar transferencia** (ícono de banco, en la fila de un afiliado directo; no aparece para asesores ni afiliados de convenio) asienta el pago de un afiliado por transferencia bancaria sin correr el ciclo mensual. Deja la factura del período, el cargo y el pago en la **cuenta corriente** del afiliado.
- Campos: **Monto** (mayor a cero), **Fecha de la transferencia**, **Referencia bancaria** (opcional) y **Período** (por defecto el mes actual, hora de Argentina). Se guarda como método "transferencia".
- **Extender cobertura** viene **apagado**. Un pago del primer mes con la ventana de cobertura ya abierta **no** debe extenderla; activalo sólo en una renovación. Si se activa y no corresponde, el pago igual se asienta y se avisa por qué no se extendió: "el afiliado no tiene ventana de cobertura", "la ventana de cobertura se reinició" o "ese período ya la había extendido".
- Resultados: **Transferencia registrada: la factura quedó paga.** (con "y la cobertura se extendió un mes" si se extendió); **Pago parcial registrado: la factura sigue pendiente por la diferencia y la cobertura no se extendió.**; **Ya estaba registrado: no se modificó nada** (repetir el mismo período no duplica el pago).
- Se rechaza, con un mensaje, si el afiliado tiene una **baja pendiente** o si la factura del período ya está **paga** o **cancelada**.
- Si el afiliado tiene un **débito automático de Mercado Pago pendiente de autorización**, el formulario lo advierte: conviene avisarle que no lo autorice para no pagar dos veces.

Ambos planes incluyen consultas ilimitadas. Un cambio de precio rige solo para nuevas adhesiones: cada afiliado conserva el plan y el precio con los que se adhirió.

**Administradores (`Planes`)**: la lista muestra tipo, opción de pago, si está ofrecido, precio, meses, tamaño y comisión del asesor. Un plan en uso es de solo lectura; para cambiar precio o condiciones use **Crear nueva version** (al ofrecer la nueva, la anterior se retira sola).

**Asesores**: la comisión es un monto fijo por plan (Individual $7.500, Familiar $25.000, semestral $30.000, anual $35.000). Se computa recién cuando el afiliado tiene un primer pago acreditado en su cuenta corriente; la activación del afiliado no depende del pago, pero la comisión sí. En su panel, las altas aprobadas sin pago figuran como "Aprobada · pago pendiente".

**Estructura comercial y prospectos (CRM)**: cada asesor tiene como máximo un supervisor (un solo nivel).
- *Administradores*: en **Supervisores** se crea un supervisor (nombre, apellido, email y contraseña) y se elige, asesor por asesor, a qué supervisor pertenece o "Sin supervisor". **Prospectos** muestra los prospectos de todos los asesores y permite lo mismo que a un supervisor, para cualquier asesor.
- *Asesores*: en **Prospectos** cargan sus propios prospectos (nombre, teléfono, email, notas), los pasan por Nuevo → Contactado → Interesado → Afiliado o Perdido, y registran cada contacto. Cada asesor ve solo los suyos. Arriba se ven los totales por estado; cada fila muestra nombre, teléfono, último contacto y estado, y **Detalle** abre el email, las notas y las acciones (**Registrar contacto**, **Editar**, **Eliminar**).
- *Supervisores*: ingresan por la pestaña **Asesor** y en **Mi equipo** ven y gestionan los prospectos de los asesores de su equipo, con totales por estado y filtros por asesor y estado: cambian el estado, registran contactos, editan los datos y las notas (**Detalle** → **Editar**), crean un prospecto eligiendo el asesor del equipo (**Nuevo prospecto**) y lo reasignan a otro asesor del mismo equipo (**Detalle** → **Reasignar a**). No pueden eliminar prospectos.

**Ingreso y avance automático de prospectos**: el sistema también trabaja solo, cada unos 10 minutos.
- Las personas que completan la **encuesta de opinión** con el código de un asesor y aceptan que las contacten aparecen como prospectos nuevos de ese asesor, marcados **Desde encuesta**, con el resumen de sus respuestas en las notas. Si el asesor elimina uno, no vuelve a aparecer.
- La **adhesión es el paso posterior al prospecto**: cuando alguien se adhiere con el código de un asesor y su teléfono o su email coinciden con un prospecto de ese mismo asesor, el prospecto pasa a **Interesado** mientras la solicitud está pendiente y a **Afiliado** cuando se activa. Nunca retrocede de estado, y una solicitud convierte un solo prospecto.

**Seguimiento de cobranzas**: cada asesor sigue las cobranzas de los afiliados que trajo.
- *Asesores*: en **Cobranzas** ven a sus afiliados con el estado de cuenta (**En mora**, **Pendiente** o **Al día**), el saldo, el fin de la cobertura y la última gestión. Por defecto se muestran los que tienen deuda; el filtro permite ver todos. Con **Registrar gestión** anotan una llamada, un WhatsApp, una visita, una nota o una **promesa de pago** (con su fecha), y con **Detalle** ven el plan, la cobertura, la última gestión y el historial completo. Las gestiones no se editan ni se borran.
- *Supervisores*: en **Cobranzas del equipo** ven la situación de los afiliados de todos los asesores de su equipo sea cual sea (en mora, pendiente o al día), con un resumen por asesor y filtro por asesor, y también registran gestiones con **Registrar gestión** (quedan firmadas con su nombre en el historial). *Administradores*: lo mismo para todos los asesores, en **Cobranzas comerciales**.
- El estado y el saldo salen de la cuenta corriente del afiliado. Un afiliado se asigna al asesor que lo trajo por su código de promotor.
- **Débito rechazado**: marca al afiliado cuyo débito automático de Mercado Pago fue rechazado (después de los reintentos de Mercado Pago) y todavía no se volvió a cobrar. Se ve en la fila de **Cobranzas** (asesor, supervisor y administrador; en **Detalle**, la fecha del último rechazo y la cantidad), en el encabezado como "N débitos rechazados" y con el filtro **Débito rechazado**. El administrador lo ve también en **Afiliados** (Padrón de Afiliados), en la columna **Estado de Cuenta** (la fecha al pasar el mouse), con el contador debajo del título y el mismo filtro. La marca se va sola cuando Mercado Pago vuelve a cobrar el débito; si Mercado Pago da de baja la suscripción después de los rechazos, la marca sigue hasta que se registre un pago del afiliado. Llega por el aviso de Mercado Pago y, si ese aviso se pierde, por una consulta automática a Mercado Pago cada 6 horas. Es solo un aviso en pantalla (sin correo ni WhatsApp).

**Comisiones**: cada venta confirmada (primer pago acreditado del afiliado) genera la comisión fija de su plan para el asesor que la hizo; se liquidan por mes y las paga el administrador.
- Los cuatro números: **Generada** (todavía no aprobada), **Retenida** (el afiliado tiene un **Débito rechazado**: la comisión queda fuera de la liquidación y se libera en una liquidación posterior cuando Mercado Pago cobra o el afiliado registra un pago), **A cobrar** (aprobada por el administrador, sin pagar) y **Cobrada** (pagada).
- *Asesores*: en **Comisiones** ven los cuatro números y sus liquidaciones por mes (total, estado y, si está pagada, fecha y medio de pago); **Detalle** muestra cada venta (afiliado, plan, monto, estado y el motivo si quedó retenida o excluida) y **Sin liquidar** las que todavía no entraron en una liquidación. En el panel, **Comisión a cobrar** muestra lo aprobado y debajo lo cobrado.
- *Supervisores*: en **Comisiones del equipo** ven una fila por asesor con los cuatro números y, con **Liquidaciones**, el mismo detalle. Solo consultan: no aprueban ni pagan.
- *Administradores*: en **Comisiones** eligen un mes ya cerrado y tocan **Generar liquidación** (se puede volver a generar mientras esté en borrador). Por cada asesor ven total, retenida y estado. En **Detalle**, mientras está en **Borrador** (incluye las ventas retenidas o excluidas del asesor que no están en ninguna liquidación), pueden **Excluir** una venta (con motivo obligatorio) o volver a **Incluir**la; **Sin liquidar** muestra, de todos los asesores, las comisiones que todavía no están en una liquidación, con las mismas acciones; **Aprobar** la cierra (pide confirmación y ya no se modifica; si un débito se rechazó después de generarla, esa venta queda retenida); **Registrar pago** anota fecha, medio y referencia (pide confirmación). No hay comisión para el supervisor y una comisión pagada no se descuenta si el afiliado se da de baja después.

**Metas mensuales y métricas**: cada asesor puede tener una meta por mes de afiliados, de ingresos o de ambas (se deja vacía la que no aplica).
- *Supervisores*: en **Metas y métricas** eligen el mes, ven la tabla de su equipo y con **Editar meta** cargan, cambian o quitan la meta de cada asesor. *Administradores*: lo mismo para todos los asesores.
- *Asesores*: en **Prospectos**, la tarjeta **Mi mes** muestra el avance contra sus metas y su embudo de prospectos. Cada asesor ve solo lo suyo.
- Qué se mide: **afiliados** son las solicitudes aprobadas con el código del asesor cuyo afiliado ya tiene un **pago acreditado** en su cuenta corriente, ubicadas en el mes de ese primer pago (una venta activada en octubre y pagada en noviembre cuenta en noviembre); **ingresos** es la suma de la cuota mensual del plan de cada una de esas ventas; las ventas aprobadas que todavía no tienen pago aparecen como **pendientes de pago** y no suman a metas ni ingresos hasta que se acredite el primer pago; **prospectos cargados, contactados y afiliados** corresponden a los prospectos creados ese mes, y **conversión** es afiliados sobre cargados; **sin seguimiento** son los prospectos abiertos sin contacto hace 7 días o más (foto de hoy, no del mes); **links compartidos** es el acumulado histórico.

### 1.2. Consulta de Historia Clínica y Recetas (`/history`)
En la pestaña **Historia Clínica**, el paciente dispone de la bóveda médica con:
- **Evoluciones Médicas y Estudios**: Diagnósticos y adjuntos de laboratorio e imágenes.
- **Recetas Digitales**: Acceso a las indicaciones farmacológicas y descarga de PDF oficial.
- **Badge de Verificación Criptográfica**: Cada receta cuenta con un badge dinámico en pantalla:
  - 🟢 **Firma ECDSA Verificada**: Garantiza autenticidad e integridad del documento.
  - 🔴 **Firma Inválida — Documento Alterado**: Alerta sobre modificaciones no autorizadas.
  - 🔘 **Sin Firma Criptográfica**: Recetas emitidas en modo legacy.

### 1.3. Respuesta de Censos de Salud (`/patient-surveys`)
Cuando la administración lanza una campaña epidemiológica, el paciente recibe una notificación in-app:
1. Acceder a **Prevención & Salud → Censos Epidemiológicos**.
2. Seleccionar el censo pendiente y responder las preguntas estructuradas (opción múltiple, valores numéricos, Sí/No).
3. Presionar **Enviar Censo**. El sistema evaluará las respuestas e informará si se activó alguna recomendación de salud o alerta médica.

---

## 🩺 2. Módulo para Médicos

### 2.1. Control de Jornada Laboral y Fichado por IP (`DoctorDashboard`)
Para comenzar a atender consultas en la clínica, el profesional médico debe registrar su ingreso:
1. En el encabezado del **Dashboard Médico**, presionar el botón **Fichar Entrada**.
2. **Validación Geográfica por IP**: El sistema verificará de forma automática si la IP pública de la red actual pertenece a una sucursal física autorizada. Si la IP es válida, la jornada comenzará y se activará el temporizador en vivo (`00h 00m 00s`) indicando la sucursal asignada.
3. Al finalizar la guardia o turno, presionar **Fichar Salida**. El sistema registrará los minutos totales trabajados.

### 2.2. Indicadores Clínicos en Tiempo Real (`DoctorDashboard`)
El panel superior HUD muestra los indicadores operativos clave del profesional:
- **Consultas Pendientes**: Total de pacientes aguardando en la sala de espera.
- **Consultas Efectivas**: Total de atenciones completadas en el período.
- **Tiempo Promedio de Sesión**: Duración media en minutos por paciente, con selector interactivo de rango temporal (**Diario**, **Semanal**, **Mensual**).
- **Búsqueda Global por DNI**: Buscador directo para consultar pacientes en toda la red clínica e inspeccionar su bóveda de antecedentes.

### 2.3. Vademécum & Consulta de Inventario de Medicamentos
El médico puede consultar las existencias de la farmacia digital en cualquier momento:
1. Presionar el botón **💊 Vademécum & Stock** en la barra de acciones principal.
2. Ingresar el nombre del medicamento, droga o laboratorio. El modal mostrará el stock exacto disponible en vivo (`ej: Stock: 42 un.`).

### 2.4. Cierre de Consulta, Receta Criptográfica y Descuento de Stock (`PostConsultation`)
Durante la atención de un turno activo:
1. Registrar el diagnóstico y las notas evolutivas.
2. **Autocompletado de Receta**: Al escribir un medicamento, el sistema desplegará las sugerencias del catálogo oficial indicando su stock en vivo. Si el producto se selecciona del catálogo, quedará vinculado automáticamente.
3. **Firma Criptográfica con PIN de 6 dígitos**:
   - *Primera vez*: Definir un PIN de 6 dígitos para generar el par de claves asimétricas **ECDSA (P-256)**.
   - *Médico recurrente*: Ingresar el PIN de 6 dígitos para autorizar y firmar la receta.
4. **Deducción Automática de Inventario**: Al emitirse la receta firmada, la plataforma descontará atómicamente las unidades del stock de los lotes activos de farmacia según su fecha de vencimiento (método FIFO).

### 2.5. Receta sin videoconsulta (`DoctorDashboard` → Historia clínica → **Nueva receta**)
El médico puede emitir una receta a cualquier afiliado sin una consulta previa:
1. Abrir la **Historia clínica** del afiliado (buscando por DNI o desde **Expediente** en la cola).
2. Tocar **Nueva receta** y elegir en **Para** al titular o a un integrante de su grupo familiar.
3. Cargar los medicamentos (con el mismo autocompletado del catálogo) y/o las indicaciones, o elegir **Receta de obra social** y pegar el link `https://`.
4. Tocar **Emitir receta**. La receta queda en el historial del paciente y se envía por WhatsApp desde el número de la empresa. Si el envío falla, se muestra el motivo y el botón **Reenviar por WhatsApp**.

La receta sin consulta no crea una evolución ni modifica ningún turno. No se puede emitir a un afiliado suspendido o dado de baja (una baja programada sigue habilitada hasta el fin del período pago).

---

## 🛠️ 3. Módulo para Administradores (Command Center)

### 3.1. Analítica Evolutiva y Filtros por Médico (`AdminDashboard`)
El Command Center cuenta con herramientas de inteligencia operativa avanzada:
- **Barra de Control de Filtros**: Permite alternar la visualización entre la **🌐 Red Clínica Global** o auditar el desempeño de un médico específico.
- **Selector Temporal**: Filtro para evaluar tendencias a nivel **Diario** (bloques horarios), **Semanal** (días) o **Mensual** (semanas).
- **Gráficos Evolutivos (Recharts)**:
  - *Flujo Evolutivo de Consultas*: Volumen de atenciones y porcentaje de variación respecto al período anterior.
  - *Tendencia Promedio de Sesión*: Comparativa en minutos del tiempo dedicado por atención.
  - *Horas de Guardia Fichadas*: Auditoría de horas trabajadas reales en sucursales.

### 3.2. Red de Oficinas Autorizadas y Control de IP (`/settings`)
En la sección **OCC Settings**, los administradores pueden gestionar las sucursales físicas:
1. Acceder a **Red de Oficinas Autorizadas (Control de IP Pública)**.
2. Hacer clic en **Nueva Sucursal**, ingresar el nombre del centro médico e indicar la IP pública autorizada.
3. **🪄 Detectar mi IP actual**: Función automática que obtiene la IP pública de la red administrativa actual para darla de alta con un solo clic.

### 3.3. Legajo y Ficha Médica Integral (`/doctors`)
La gestión del cuerpo médico (`/doctors`) dispone del modal estructurado **Ficha Médica Integral**:
- **Pestaña 1 (Datos Personales)**: Nombre, Email, Teléfono Móvil de Contacto, CUIT/CUIL Fiscal y Especialidad.
- **Pestaña 2 (Licencias & Título)**: Matrícula Nacional (MN), Matrícula Provincial (MP), Universidad de Egreso y Año de Titulación.
- **Pestaña 3 (Vínculo Laboral)**: **Fecha de Inicio de Relación Laboral**, **Fecha de Fin de Relación Laboral (Opcional)**, Honorario por Consulta ($ ARS) y Contraseña Temporal de Acceso.
- La tabla principal destaca de forma inmediata las insignias de licencias y los rangos de fechas contractuales de cada profesional.

### 3.5. Centro de Gestión de Farmacia ERP & Análisis Pareto ABC (`/admin/pharmacy`)
El panel administrativo de farmacia e inventario se estructura en 5 pestañas de control institucional:
1. **Catálogo Comercial**: Alta/edición de medicamentos con precio, laboratorio, droga activa y configuración de **Stock Mínimo** y **Cantidad de Reposición (OC)**.
2. **Stock & Lotes**: Control de remesas y trazabilidad por vencimiento con ajuste manual de unidades en existencias.
3. **Órdenes de Compra (OC)**: Detección automática de insumos con stock crítico y emisión de pedidos a droguerías. Incluye el modal **Confirmar Recepción de Mercadería** que acredita el stock al inventario en un solo clic.
4. **Proveedores & Cuentas Corrientes**: CRUD de droguerías con CUIT, saldo adeudado acumulado en tiempo real y libro de movimientos financieros de cuenta corriente para registrar pagos y transferencias.
5. **Ranking & Pareto ABC**: Dashboard de inteligencia de inventario que clasifica los medicamentos según la regla 80/20 en Clase A (Alta rotación / 80% vol), Clase B (Rotación media / 15% vol) y Clase C (Baja rotación / 5% vol). Cuenta con los botones **🔄 Ejecutar Recálculo Pareto** (para actualizar a demanda) y **⚡ Aplicar Umbrales Sugeridos** (para sincronizar los puntos de reorden).

---

## 📋 Checklist de Verificación de Funcionalidades v2.0

- [x] **Receta Electrónica Criptográfica**: Firma ECDSA con PIN + Verificación Client-Side + Deducción Automática de Stock FIFO.
- [x] **Jornada Laboral & IP Whitelist**: Fichado con temporizador y geofencing por IP pública de sucursal con autodetección administrativa.
- [x] **KPIs & Analítica Evolutiva**: Indicadores dinámicos filtrables por médico y rango temporal (Diario, Semanal, Mensual).
- [x] **Ficha Médica Integral**: Legajo profesional completo con matrículas (MN/MP), CUIT, formación y fechas de relación laboral.
- [x] **Vademécum & Farmacia ERP**: Buscador médico en vivo, control de stock por lote, OC automáticas, cuentas corrientes de proveedores y Matriz Pareto ABC.
- [x] **Perfil & Grupo Familiar**: Registro de datos médicos y gestión de dependientes.
- [x] **Campañas Epidemiológicas**: Censos masivos con evaluación de reglas clínicas automáticas.

