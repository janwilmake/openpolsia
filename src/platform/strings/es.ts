// Spanish (en.ts says what each text is for).
import type { Strings } from "./en";

export const es: Strings = {
  landing: {
    title: "{brand}: IA que lleva tu empresa mientras duermes",
    description: "Web, correo, pagos y clientes, desde la IA que ya usas.",
    h1: "IA que lleva tu empresa *mientras duermes*",
    sub: "Web, correo, pagos y clientes, desde la IA que ya usas.",
    cta: "Empezar",
    story: "Cómo lo construimos",
    signIn: "Iniciar sesión",
    only: "La única herramienta que necesitas.",
    language: "Idioma",
    english: "Estas páginas están en inglés:"
  },
  start: {
    choose: "¿Qué quieres hacer?",
    chooseNew: "Crear una empresa",
    chooseGrow: "Hacer crecer mi empresa",
    idea: "¿Cuál es tu idea?",
    ideaHint: "Con una línea basta",
    build: "Crear mi idea",
    or: "o",
    surprise: "Sorpréndeme",
    grow: "¿Qué empresa?",
    growHint: "Su nombre o su web, y qué hace",
    next: "Continuar",
    empty: "Escribe primero una línea.",
    long: "Como máximo 500 caracteres.",
    many: "Son muchas empresas nuevas en un día. Sigue mañana o desde tu panel.",
    back: "Volver"
  },
  ai: {
    title: "¿Qué IA usas?",
    other: "Otra",
    claude: "Cualquier plan, también Free",
    chatgpt: "Plan Business, Enterprise o Edu",
    claudeCode: "En tu terminal",
    cursor: "La aplicación en tu ordenador",
    computer: "En un ordenador"
  },
  connect: {
    title: "Añade {brand} a {ai}",
    claudeButton: "Añadir a Claude",
    claudeSteps: "Después haz clic en *Continue*, *Add* y *Connect*, y da permiso.",
    claudePhone: "Usa el navegador del móvil, no la aplicación de Claude. Después aparece en la aplicación.",
    claudeNote: "Plan Free: cabe un conector personalizado. Team y Enterprise: lo añade un Owner.",
    chatgptNeeds: "Necesitas ChatGPT Business, Enterprise o Edu, y un administrador que lo permita.",
    chatgptInstead: "¿Otro plan? El plan gratuito de Claude funciona.",
    chatgptButton: "Abrir los plugins de ChatGPT",
    chatgptStep1: "Haz clic en *+* y después en *Add custom MCP server*.",
    chatgptStep2: "Nombre: *{brand}*. Authentication: *OAuth*. Server URL:",
    chatgptStep3: "*I understand and want to continue*, *Create as a plugin*, instálalo e inicia sesión.",
    terminal: "Pega esto en tu terminal. Se abre el navegador: inicia sesión y da permiso.",
    terminalNote: "¿No existe el comando login? Escribe /mcp en Claude Code.",
    cursorButton: "Añadir a Cursor",
    cursorSteps: "Confírmalo en Cursor, después inicia sesión y da permiso.",
    cursorFile: "¿No funciona el botón? Pon esto en ~/.cursor/mcp.json",
    allSteps: "Todos los pasos",
    english: "Estos pasos están en inglés:",
    address: "Dirección",
    computer: "{ai} se conecta en un ordenador. Abre esto allí e inicia sesión:",
    useClaudeNow: "Usar Claude",
    useClaude: "Usar Claude en este móvil",
    copy: "Copiar",
    copied: "Copiado",
    waiting: "Esperando la conexión",
    stopped: "Todavía sin conexión.",
    check: "Comprobar de nuevo",
    connected: "Conectado",
    another: "Usar otra IA"
  },
  done: {
    title: "{ai}: conectado",
    allow: "Primero esto, para que Claude no pregunte en cada paso",
    allowSteps: "Abre {brand} ahí. En *Tool permissions*, pon cada grupo en *Always allow*.",
    allowOpen: "Abrir los conectores de Claude",
    allowSafe: "Los pagos y reembolsos reales siguen esperando tu clic. Los correos salen al momento. Antes de publicar, Claude tiene que preguntarte.",
    paste: "Ahora envía esto a {ai}:",
    firstNew: "Usa {brand} para crear mi empresa.",
    firstGrow: "Usa {brand} para hacer crecer mi empresa.",
    ready: "Tu nueva empresa está lista",
    newIdea: "Usa {brand} para crear mi empresa {company} y publica su web.",
    newSurprise: "Usa {brand} para sorprenderme: elige un negocio que encaje conmigo y créalo en mi empresa {company}.",
    growThis: "Usa {brand} para hacer crecer mi empresa {company}.",
    open: "Abrir {ai}",
    claudeNote: "¿No funciona? En el chat: *+*, *Connectors*, activa {brand}.",
    chatgptNote: "Primero escribe @ en el chat y elige {brand}.",
    joined: "Ya estás en {company}",
    joinUse: "Usa {brand} para la empresa {company}.",
    joinLook: "Enséñame qué es, qué está publicado y por dónde puedo empezar.",
    joinBy: "{by} escribió este mensaje. Léelo antes de enviarlo.",
    dashboard: "Panel"
  },
  signIn: {
    title: "Iniciar sesión",
    google: "Iniciar sesión con Google",
    microsoft: "Iniciar sesión con Microsoft",
    or: "o",
    email: "Iniciar sesión con tu correo",
    emailLabel: "Correo electrónico",
    send: "Enviar enlace",
    trust: "Sin contraseña. Nunca vemos ninguna.",
    terms: "Condiciones",
    privacy: "Privacidad",
    back: "Volver",
    signedInAs: "Has iniciado sesión como {email}.",
    sameBrowser: "Abre el enlace en este navegador para seguir donde estabas.",
    badEmail: "Eso no es una dirección de correo.",
    microsoftFailed: "Microsoft no ha confirmado un correo para esa cuenta. Usa Google o un enlace por correo.",
    cant: "No se puede iniciar sesión",
    cantUse: "El inicio de sesión con {provider} no está disponible ahora.",
    triesTitle: "Demasiados intentos",
    tries: "Espera un minuto e inténtalo de nuevo.",
    emailsTitle: "Demasiados correos",
    emails: "Usa el correo más reciente o inténtalo de nuevo mañana.",
    pausedTitle: "Ahora no podemos enviar correos",
    paused: "Los correos de inicio de sesión están en pausa hasta mañana. Usa Google o Microsoft.",
    sentTitle: "Mira tu correo",
    sent: "Hemos enviado a {email} cómo iniciar sesión. Un enlace sirve {minutes} minutos, una vez.",
    expiredTitle: "Enlace caducado",
    expired: "Este enlace ya se usó o es demasiado antiguo. Un enlace sirve {minutes} minutos, una vez.",
    useTitle: "Usa {provider}",
    use: "{email} inicia sesión aquí con {provider}.",
    confirmTitle: "¿Iniciar sesión?",
    confirm: "Como {email}.",
    signsOut: "Has iniciado sesión como {email}: esa sesión se cerrará."
  },
  routines: {
    one: "Configura mis rutinas de {brand} para hacer crecer mi negocio.",
    many: "Configura mis rutinas de {brand} para hacer crecer mi negocio, para todos mis negocios."
  },
  ideas: {
    active: "Última actividad: {when}",
    visitors: "visitantes {n} (antes {before})",
    signups: "registros {n} (antes {before})",
    revenue: "ingresos {n} (antes {before})",
    week: "7 días: ",
    message: "Hagamos esta idea de {brand}: {title} ({code})",
    remove: "Eliminar {company}",
    ask: "Responde con un enlace sobre ti, o con lo que prefieras hacer.",
    footer: "Escrito por tu propia IA a partir de lo que pasó en tus empresas. Responde con lo que prefieras hacer, o {stop}.",
    stop: "deja de recibir estos correos",
    paste: "Copia esto en {ai}",
    yourAi: "tu IA",
    copy: "Copiar",
    copyOpen: "Copiar y abrir {ai}",
    copied: "Copiado",
    off: "Tus ideas del día están desactivadas",
    backOn: "Vuelve a activarlas: {url}",
    stopAsk: "¿Dejar de recibir tus ideas del día?",
    stopNow: "No recibir más",
    stopped: "Listo",
    stoppedLine: "No recibirás más estos correos. ¿Los quieres de vuelta? Pide a tu IA tus ideas del día."
  },
  mail: {
    subject: "Inicia sesión en {brand}",
    hi: "Hola:",
    as: "Inicia sesión como {email}:",
    use: "{email} inicia sesión aquí con {provider}, no con un enlace por correo. Elige {provider} en la página de inicio de sesión:",
    works: "El enlace sirve {minutes} minutos, una vez.",
    ignore: "¿No lo has pedido tú? Ignora este correo."
  },
  build: {
    yes: "Jan lo crea por mí",
    note: "Listo en un máximo de {days} días laborables. Jan, que hace {brand}, entra en tu empresa como miembro y puede ver y cambiar lo que hay en ella. Puedes quitar a Jan cuando quieras.",
    no: "Lo creo con mi propia IA",
    full: "Las plazas de Jan para hoy están ocupadas.",
    own: "Tu propia IA puede crearlo ahora.",
    agree: "Al continuar aceptas las {terms} y la {privacy}.",
    terms: "Condiciones",
    privacy: "Política de privacidad",
    joined: "*Jan está creando tu primera versión.* Recibirás un correo cuando esté lista, en un máximo de {days} días laborables. Ya puedes conectar tu IA.",
    onlyNew: "Jan solo crea la primera empresa de una cuenta nueva.",
    missed: "Jan no ha entrado y no se ha creado ninguna empresa. Conecta tu IA ahora: crea tu primera versión contigo.",
    first: "Usa {brand} para ver mi empresa. Jan está creando la web, así que no crees otra. Ayúdame a definir para quién es, qué vendo y a qué precio.",
    hi: "Hola:",
    hiName: "Hola, {name}:",
    receivedSubject: "Jan está creando tu primera versión",
    received: `Nos pediste crear la primera versión de "{company}". Qué pasa ahora:

- Jan, que hace {brand}, está en tu empresa como miembro y puede ver y cambiar lo que hay en ella.
- Jan crea tu web con Claude. Recibirás un correo cuando esté lista, en un máximo de {days} días laborables. Solo se publica cuando tú lo digas.
- Ya puedes conectar tu propia IA: {site}/start

¿Hay algo que no puede faltar? Responde a este correo: Jan lo lee.

¿Has cambiado de idea? Haz clic en "Remove Jan": {site}/dashboard`,
    readySubject: "Tu primera versión está lista",
    ready: `La primera versión de "{company}" está lista. Mírala aquí (inicia sesión primero):
{preview}

Para cambiarla o publicarla:
- Conecta tu propia IA y pídeselo: {site}/start
- O responde a este correo con lo que quieres, y Jan lo hace.

Jan sigue siendo miembro de tu empresa, para ayudar. Para terminar con eso, haz clic en "Remove Jan": {site}/dashboard`
  }
};
