const en = {
  navMods: "Mods",
  navRequests: "Requests",
  source: "Source code on GitHub",
  footer: "Forgeware is an independent project. It is not affiliated with the apps it modifies.",
  switchTo: "Español",
  loading: "Loading…",
  retry: "Try again",

  heroTitle: "Open-source apps, with the feature you were missing",
  heroText: "A mod adds one feature to an app you already use. When the app updates, Forgeware rebuilds the mod on the new version and tests it.",
  heroMods: "See the mods",
  heroAsk: "Ask for a feature",
  pictureLabel: (v) => `The same mod fitted into ${v}`,
  modPiece: "the mod",

  modsTitle: "Ready to download",
  forApp: (repo) => `For ${repo}`,
  details: "What it does and how to install it",
  download: "Download for Windows",
  downloadMeta: (v, mb) => `Version ${v}, ${mb} MB`,
  noBuild: "The first build is still being prepared.",

  requestsTitle: "Requested mods",
  requestsText: "Vote for what you would use. Anyone can build a request with their own AI plan.",
  noRequests: "Nobody has asked for anything yet. Which app is missing something you need?",
  allRequests: "See all requests",
  ask: "Ask for a feature",
  vote: "I want this",
  voted: "You voted",
  votes: (n) => (n === 1 ? "1 vote" : `${n} votes`),

  exampleTitle: "What you get",
  exampleText: "One file per day in your HexLogs folder. This is an example. Times are in UTC.",
  installTitle: "Install it",
  installSteps: [
    "Download the file and open it. There is no installer.",
    "Windows may say “Windows protected your PC”, because the file is not signed with a paid certificate. Choose “More info”, then “Run anyway”.",
    "It does not update itself yet. Come back here for new versions.",
  ],
  trustTitle: "Why you can check it yourself",
  trustChange: (files, added, removed) => `It changes ${files} ${files === 1 ? "file" : "files"} of the original app: ${added} ${added === 1 ? "line" : "lines"} added, ${removed} removed.`,
  trustNet: "The automatic check found no new network connections, programs it starts, or added libraries in the change.",
  trustBuild: "GitHub compiled it in public from the app's own source code.",
  buildLog: "See the build log",
  fingerprint: "File fingerprint (SHA-256)",
  copy: "Copy",
  copied: "Copied",
  historyTitle: "Every version so far",
  historyText: "Each time the app published a new version, the mod was rebuilt on it.",
  codeTitle: "See the exact code change",
  specTitle: "See the specification",

  formTitle: "Which feature is missing?",
  formText: "Your request will be public, with a link to the app's repository.",
  issueLabel: "Is there already a GitHub issue for it?",
  issueHint: "Paste its link and we fill in the rest",
  fill: "Fill in",
  repoLabel: "App repository on GitHub",
  titleLabel: "Name of the feature",
  bodyLabel: "What should it do?",
  bodyHint: "Say what happens now and what you would like instead.",
  platformLabel: "Where do you use it?",
  publish: "Publish request",
  publishing: "Checking the app…",
  originalIssue: "Original issue on GitHub",

  buildTitle: "Build it yourself",
  buildText: "Studio is a free app that runs on your computer. It uses the Claude, ChatGPT or Google AI plan you already have, and shows you the change before you send it.",
  openStudio: "Open in Studio",
  getStudio: "Get Studio",
  openHint: "Studio has to be running on this computer.",

  studioTitle: "Build mods with the AI plan you already pay for",
  studioText: "Forgeware Studio runs on your computer. Pick a request, choose your AI app, and read the change before you send it.",
  studioDownload: "Download Studio for Windows",
  studioSoon: "Studio is not published yet. It is coming soon.",
  studioTerminal: "Use it on macOS or Linux, or from a terminal",
  studioTerminalText: "You need Node.js 22.13 or newer. This command is always the same:",
  agentsTitle: "Works with",
  agents: [
    ["Claude Code", "Uses your Claude plan. It can edit the project's files but cannot run commands."],
    ["Codex", "Uses your ChatGPT plan. It works in a sandbox with no internet access."],
    ["Antigravity", "Uses your Google AI plan. It can edit the project's files but cannot run commands."],
  ],
  privacyTitle: "Your account stays yours",
  privacyText: "You sign in to each AI app as usual. Studio starts the official app on your computer and never sees your password or your session. The usage counts towards your own plan, under that company's terms.",
  needsTitle: "Before you start",
  needsText: "You need Git and at least one of those AI apps, already signed in.",

  notFound: "This page does not exist",
  goHome: "Go to the home page",
};

const es = {
  navMods: "Mods",
  navRequests: "Peticiones",
  source: "Código fuente en GitHub",
  footer: "Forgeware es un proyecto independiente, sin relación con las apps que modifica.",
  switchTo: "English",
  loading: "Cargando…",
  retry: "Reintentar",

  heroTitle: "Apps open source, con la función que echabas en falta",
  heroText: "Un mod añade una función a una app que ya usas. Cuando la app se actualiza, Forgeware vuelve a montar el mod sobre la versión nueva y lo prueba.",
  heroMods: "Ver los mods",
  heroAsk: "Pedir una función",
  pictureLabel: (v) => `El mismo mod encajado en ${v}`,
  modPiece: "el mod",

  modsTitle: "Listos para descargar",
  forApp: (repo) => `Para ${repo}`,
  details: "Qué hace y cómo se instala",
  download: "Descargar para Windows",
  downloadMeta: (v, mb) => `Versión ${v}, ${mb} MB`,
  noBuild: "La primera versión aún se está preparando.",

  requestsTitle: "Mods que ha pedido la gente",
  requestsText: "Vota lo que usarías. Cualquiera puede crear una petición con su propio plan de IA.",
  noRequests: "Nadie ha pedido nada todavía. ¿A qué app le falta algo que necesitas?",
  allRequests: "Ver todas las peticiones",
  ask: "Pedir una función",
  vote: "Yo también lo quiero",
  voted: "Has votado",
  votes: (n) => (n === 1 ? "1 voto" : `${n} votos`),

  exampleTitle: "Lo que obtienes",
  exampleText: "Un archivo por día en tu carpeta HexLogs. Esto es un ejemplo. Las horas están en UTC.",
  installTitle: "Cómo se instala",
  installSteps: [
    "Descarga el archivo y ábrelo. No hay instalador.",
    "Puede que Windows diga «Windows protegió su PC», porque el archivo no está firmado con un certificado de pago. Elige «Más información» y luego «Ejecutar de todas formas».",
    "Todavía no se actualiza solo. Vuelve aquí para bajar las versiones nuevas.",
  ],
  trustTitle: "Por qué puedes comprobarlo tú",
  trustChange: (files, added, removed) => `Cambia ${files} ${files === 1 ? "archivo" : "archivos"} de la app original: ${added} ${added === 1 ? "línea añadida" : "líneas añadidas"} y ${removed} ${removed === 1 ? "eliminada" : "eliminadas"}.`,
  trustNet: "La revisión automática no encontró en el cambio conexiones de red nuevas, programas que se ejecuten ni librerías añadidas.",
  trustBuild: "GitHub lo compiló en público a partir del código de la propia app.",
  buildLog: "Ver el registro de compilación",
  fingerprint: "Huella del archivo (SHA-256)",
  copy: "Copiar",
  copied: "Copiado",
  historyTitle: "Todas las versiones hasta ahora",
  historyText: "Cada vez que la app publicó una versión, el mod se volvió a montar sobre ella.",
  codeTitle: "Ver el cambio exacto en el código",
  specTitle: "Ver la especificación",

  formTitle: "¿Qué función falta?",
  formText: "Tu petición será pública e incluirá un enlace al repositorio de la app.",
  issueLabel: "¿Ya hay un issue en GitHub?",
  issueHint: "Pega el enlace y rellenamos el resto",
  fill: "Rellenar",
  repoLabel: "Repositorio de la app en GitHub",
  titleLabel: "Nombre de la función",
  bodyLabel: "¿Qué debería hacer?",
  bodyHint: "Cuenta qué pasa ahora y qué te gustaría que pasara.",
  platformLabel: "¿Dónde la usas?",
  publish: "Publicar petición",
  publishing: "Comprobando la app…",
  originalIssue: "Issue original en GitHub",

  buildTitle: "Créalo tú",
  buildText: "Studio es una app gratuita que funciona en tu ordenador. Usa el plan de Claude, ChatGPT o Google AI que ya tienes y te enseña el cambio antes de enviarlo.",
  openStudio: "Abrir en Studio",
  getStudio: "Conseguir Studio",
  openHint: "Studio tiene que estar abierto en este ordenador.",

  studioTitle: "Crea mods con el plan de IA que ya pagas",
  studioText: "Forgeware Studio funciona en tu ordenador. Eliges una petición y tu app de IA, y lees el cambio antes de enviarlo.",
  studioDownload: "Descargar Studio para Windows",
  studioSoon: "Studio todavía no está publicado. Llegará pronto.",
  studioTerminal: "Usarlo en macOS o Linux, o desde una terminal",
  studioTerminalText: "Necesitas Node.js 22.13 o posterior. El comando es siempre el mismo:",
  agentsTitle: "Funciona con",
  agents: [
    ["Claude Code", "Usa tu plan de Claude. Puede editar los archivos del proyecto, pero no ejecutar comandos."],
    ["Codex", "Usa tu plan de ChatGPT. Trabaja en un entorno aislado y sin internet."],
    ["Antigravity", "Usa tu plan de Google AI. Puede editar los archivos del proyecto, pero no ejecutar comandos."],
  ],
  privacyTitle: "Tu cuenta sigue siendo tuya",
  privacyText: "Inicias sesión en cada app de IA como siempre. Studio abre la app oficial en tu ordenador y nunca ve tu contraseña ni tu sesión. El uso cuenta en tu propio plan, según las condiciones de esa empresa.",
  needsTitle: "Antes de empezar",
  needsText: "Necesitas Git y al menos una de esas apps de IA con la sesión iniciada.",

  notFound: "Esta página no existe",
  goHome: "Ir al inicio",
};

const saved = (() => {
  try {
    return localStorage.getItem("language");
  } catch {
    return null;
  }
})();

export const language = saved === "es" ? "es" : "en";
export const t = language === "es" ? es : en;

export function switchLanguage() {
  try {
    localStorage.setItem("language", language === "es" ? "en" : "es");
  } catch {
    return;
  }
  location.reload();
}
