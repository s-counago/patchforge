import { diffElement } from "/diff.js";

const en = {
  switchTo: "Español",
  newMod: "New mod",
  builds: "Your mods",
  requests: "Requested by others",
  noBuilds: "Nothing yet.",
  noRequests: "No open requests right now.",
  newTitle: "Which feature do you want to add?",
  newText: "Your AI app writes the change on this computer. You read it before anything is sent.",
  fromRequest: "This text was written by someone else. Read it before you start: your AI app will follow it.",
  repo: "App repository on GitHub",
  title: "Name of the feature",
  body: "What should it do?",
  platforms: "Where will it run?",
  agent: "Who writes it?",
  noShell: "Can only edit the project's files.",
  shell: "Works in a sandbox with no internet access.",
  missing: "Not installed.",
  setUp: "How to set it up",
  noAgents: "Install one of these AI apps, sign in, and reload this page.",
  noGit: "Git is missing on this computer. Install it from git-scm.com, then open Studio again.",
  start: "Create mod",
  planNote: "This uses your own plan. Large apps can use a good part of your limit.",
  stages: ["Check the app", "Download its code", "Write the change", "Check it is safe"],
  status: { queued: "Waiting", running: "Working", ready: "Ready to review", submitted: "Sent", failed: "Did not work", cancelled: "Cancelled" },
  attempt: (n) => `Attempt ${n} of 3`,
  cancel: "Cancel",
  output: "What your AI app is saying",
  readyTitle: "Read the change before you send it",
  readyText: (files, lines) => `It adds ${lines} ${lines === 1 ? "line" : "lines"} across ${files} ${files === 1 ? "file" : "files"}. The safety check passed, but nobody has compiled or tested it yet.`,
  send: "Send for review",
  sendGithub: "Send as a pull request",
  sendNote: "You finish on the Forgeware site, signed in with GitHub. Your GitHub name appears next to the mod.",
  sendGithubNote: "A pull request goes straight to GitHub from your account.",
  confirmTitle: "Not sent yet",
  confirmText: "Sign in with GitHub on the site to finish sending it.",
  confirm: "Finish on the site",
  legal: "Forgeware is not affiliated with Anthropic, OpenAI or Google.",
  sending: "Sending…",
  sentTitle: "Sent for review",
  sentText: "A person will review it, and then it is compiled and tested before it appears on the site.",
  sentLink: "Follow it on GitHub",
  reference: "Reference",
  folder: "Saved in",
  again: "Try again",
  update: "Rebuild on the latest version",
};

const es = {
  switchTo: "English",
  newMod: "Mod nuevo",
  builds: "Tus mods",
  requests: "Lo que piden otros",
  noBuilds: "Todavía nada.",
  noRequests: "Ahora mismo no hay peticiones.",
  newTitle: "¿Qué función quieres añadir?",
  newText: "Tu app de IA escribe el cambio en este ordenador. Lo lees antes de enviar nada.",
  fromRequest: "Este texto lo ha escrito otra persona. Léelo antes de empezar: tu app de IA lo va a seguir.",
  repo: "Repositorio de la app en GitHub",
  title: "Nombre de la función",
  body: "¿Qué debería hacer?",
  platforms: "¿Dónde va a funcionar?",
  agent: "¿Quién lo escribe?",
  noShell: "Solo puede editar los archivos del proyecto.",
  shell: "Trabaja en un entorno aislado y sin internet.",
  missing: "No está instalada.",
  setUp: "Cómo configurarla",
  noAgents: "Instala una de estas apps de IA, inicia sesión y recarga esta página.",
  noGit: "Falta Git en este ordenador. Instálalo desde git-scm.com y vuelve a abrir Studio.",
  start: "Crear mod",
  planNote: "Esto usa tu propio plan. Con apps grandes puede gastar buena parte de tu límite.",
  stages: ["Comprobar la app", "Descargar su código", "Escribir el cambio", "Revisar que es seguro"],
  status: { queued: "En espera", running: "Trabajando", ready: "Listo para revisar", submitted: "Enviado", failed: "No ha funcionado", cancelled: "Cancelado" },
  attempt: (n) => `Intento ${n} de 3`,
  cancel: "Cancelar",
  output: "Lo que dice tu app de IA",
  readyTitle: "Lee el cambio antes de enviarlo",
  readyText: (files, lines) => `Añade ${lines} ${lines === 1 ? "línea" : "líneas"} en ${files} ${files === 1 ? "archivo" : "archivos"}. Ha pasado la revisión de seguridad, pero todavía nadie lo ha compilado ni probado.`,
  send: "Enviar a revisión",
  sendGithub: "Enviar como pull request",
  sendNote: "Terminas en la web de Forgeware, con tu cuenta de GitHub. Tu nombre de GitHub aparecerá junto al mod.",
  sendGithubNote: "Un pull request va directo a GitHub desde tu cuenta.",
  confirmTitle: "Todavía no se ha enviado",
  confirmText: "Inicia sesión con GitHub en la web para terminar de enviarlo.",
  confirm: "Terminar en la web",
  legal: "Forgeware no tiene relación con Anthropic, OpenAI ni Google.",
  sending: "Enviando…",
  sentTitle: "Enviado a revisión",
  sentText: "Lo revisará una persona. Después se compila y se prueba antes de aparecer en la web.",
  sentLink: "Seguirlo en GitHub",
  reference: "Referencia",
  folder: "Guardado en",
  again: "Volver a intentarlo",
  update: "Rehacer sobre la última versión",
};

const language = localStorage.getItem("language") === "es" ? "es" : "en";
const t = language === "es" ? es : en;
const PLATFORMS = { "windows-x64": "Windows", "linux-x64": "Linux", "android-arm64": "Android" };
const page = document.getElementById("page");
const state = { agents: [], jobs: [], requests: [], git: true, github: false };

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

async function api(path, body) {
  const res = await fetch(path, body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

function sidebar() {
  const here = location.hash;
  const item = (href, title, note) =>
    `<li><a href="${href}" ${here === href ? 'aria-current="page"' : ""}><b>${esc(title)}</b><span class="soft small">${esc(note)}</span></a></li>`;
  document.getElementById("builds").innerHTML =
    state.jobs.map((job) => item(`#build=${job.id}`, job.name, t.status[job.status])).join("") || `<li class="soft">${t.noBuilds}</li>`;
  document.getElementById("requests").innerHTML =
    state.requests.map((r) => item(`#request=${r.id}`, r.title, r.repo)).join("") || `<li class="soft">${t.noRequests}</li>`;
}

function newPage(request, draft) {
  const from = request ?? draft;
  const usable = state.agents.filter((a) => a.installed);
  const chosen = usable.find((a) => a.id === draft?.agent) ?? usable[0];
  page.innerHTML = `
    <div class="stack"><h1>${request ? esc(request.title) : t.newTitle}</h1><p>${t.newText}</p></div>
    ${state.git ? "" : `<p class="message bad">${t.noGit}</p>`}
    ${request ? `<p class="message">${t.fromRequest}</p>` : ""}
    <form id="new-form" novalidate>
      <div><label for="repo">${t.repo}</label><input type="text" id="repo" placeholder="owner/app" value="${esc(from?.repo)}" spellcheck="false" /></div>
      <div><label for="title">${t.title}</label><input type="text" id="title" maxlength="80" value="${esc(from?.title ?? from?.name)}" /></div>
      <div><label for="body">${t.body}</label><textarea id="body" maxlength="4000">${esc(from?.body)}</textarea></div>
      <fieldset><legend class="label">${t.platforms}</legend><div class="checks">
        ${Object.entries(PLATFORMS)
          .map(([id, name]) => `<label class="check"><input type="checkbox" name="platform" value="${id}" ${(from?.platforms ?? ["windows-x64"]).includes(id) ? "checked" : ""} />${name}</label>`)
          .join("")}
      </div></fieldset>
      <fieldset><legend class="label">${t.agent}</legend>
        ${usable.length ? "" : `<p class="message">${t.noAgents}</p>`}
        ${state.agents
          .map(
            (a) => `<label class="choice"><input type="radio" name="agent" value="${a.id}" ${a === chosen ? "checked" : ""} ${a.installed ? "" : "disabled"} />
            <span><b>${esc(a.label)}</b><span class="soft">${a.installed ? (a.runsCommands ? t.shell : t.noShell) : `${t.missing} <a href="${esc(a.setupUrl)}" target="_blank" rel="noreferrer">${t.setUp}</a>`}</span></span></label>`,
          )
          .join("")}
      </fieldset>
      <p class="message bad" id="error" role="alert" hidden></p>
      <p class="soft small">${t.planNote} ${t.legal}</p>
      <button class="button main" type="submit" ${usable.length && state.git ? "" : "disabled"}>${t.start}</button>
    </form>`;
  document.getElementById("new-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = event.target.querySelector("[type=submit]");
    submit.disabled = true;
    try {
      const { job } = await api("/api/builds", {
        repo: document.getElementById("repo").value,
        title: document.getElementById("title").value,
        body: document.getElementById("body").value,
        platforms: [...document.querySelectorAll("[name=platform]:checked")].map((el) => el.value),
        agent: document.querySelector("[name=agent]:checked")?.value,
        sourceUrl: request?.sourceUrl,
        requestId: request?.id ?? draft?.requestId,
      });
      upsert(job);
      location.hash = `build=${job.id}`;
    } catch (err) {
      const box = document.getElementById("error");
      box.textContent = err.message;
      box.hidden = false;
      submit.disabled = false;
    }
  });
}

function progress(job) {
  const at = { waiting: -1, inspecting: 0, cloning: 1, writing: 2, checking: 3, done: 4 }[job.stage];
  return `<ol class="progress">${t.stages.map((name, i) => `<li class="${i < at ? "done" : i === at ? "now" : ""}" ${i === at ? 'aria-current="step"' : ""}>${name}</li>`).join("")}</ol>`;
}

async function buildPage(id) {
  const { job, log, patch } = await api(`/api/builds/${id}`);
  if (location.hash !== `#build=${id}`) return;
  const working = job.status === "queued" || job.status === "running";
  const link = /^https:\/\/github\.com\//.test(job.submissionUrl ?? "") ? job.submissionUrl : null;
  page.innerHTML = `
    <div class="stack"><p class="soft">${esc(job.repo)}${job.version ? ` ${esc(job.version)}` : ""}</p><h1>${esc(job.name)}</h1>
      <p role="status"><b>${t.status[job.status]}</b>${job.status === "running" && job.attempt > 1 ? `, ${t.attempt(job.attempt).toLowerCase()}` : ""}</p></div>
    ${working ? `${progress(job)}<div class="row"><button class="button" type="button" id="cancel">${t.cancel}</button></div>` : ""}
    ${job.error ? `<p class="message bad written">${esc(job.error)}</p>` : ""}
    ${job.status === "failed" || job.status === "cancelled" ? `<div class="row"><button class="button main" type="button" id="again">${t.again}</button></div>` : ""}
    ${
      job.status === "ready" && job.kind === "create"
        ? `<div class="stack"><h2>${t.readyTitle}</h2><p>${esc(t.readyText(job.filesTouched.length, job.addedLines))}</p></div>`
        : ""
    }
    ${
      job.status === "submitted"
        ? `<div class="stack"><h2>${t.sentTitle}</h2><p>${t.sentText}</p>${link ? `<a href="${esc(link)}" target="_blank" rel="noreferrer">${t.sentLink}</a>` : `<p class="soft">${t.reference}: <code>${esc(job.submissionId)}</code></p>`}</div>`
        : ""
    }
    ${
      job.status === "ready" && job.confirmUrl
        ? `<div class="message stack"><p><b>${t.confirmTitle}</b><br />${t.confirmText}</p><a class="button main" href="${esc(job.confirmUrl)}">${t.confirm}</a></div>`
        : ""
    }
    <div id="diff" ${patch ? "" : "hidden"}></div>
    ${
      job.status === "ready" && job.kind === "create"
        ? `<div class="stack"><div class="row"><button class="button main" type="button" data-send="forgeware">${t.send}</button>
           ${state.github ? `<button class="button" type="button" data-send="github">${t.sendGithub}</button>` : ""}</div>
           <p class="soft small">${t.sendNote}${state.github ? ` ${t.sendGithubNote}` : ""}</p><p class="message bad" id="send-error" role="alert" hidden></p></div>`
        : ""
    }
    ${job.modDir ? `<div class="row"><button class="text-button" type="button" id="update">${t.update}</button></div><p class="soft small">${t.folder} <code>${esc(job.modDir)}</code></p>` : ""}
    <details id="output" ${working ? "open" : ""} ${log || working ? "" : "hidden"}><summary>${t.output}</summary><pre class="log" id="log"></pre></details>`;
  if (patch) document.getElementById("diff").append(diffElement(patch));
  const logBox = document.getElementById("log");
  logBox.textContent = log;
  logBox.scrollTop = logBox.scrollHeight;

  document.getElementById("cancel")?.addEventListener("click", (event) => {
    event.target.disabled = true;
    void api(`/api/builds/${id}/cancel`, {});
  });
  document.getElementById("update")?.addEventListener("click", async () => {
    const { job: update } = await api(`/api/mods/${job.modId}/update`, { agent: job.agent });
    upsert(update);
    location.hash = `build=${update.id}`;
  });
  document.getElementById("again")?.addEventListener("click", () => {
    history.pushState(null, "", "#new");
    sidebar();
    newPage(null, job);
  });
  for (const button of page.querySelectorAll("[data-send]")) {
    button.addEventListener("click", async () => {
      const buttons = page.querySelectorAll("[data-send]");
      const label = button.textContent;
      for (const b of buttons) b.disabled = true;
      button.textContent = t.sending;
      try {
        const { job: sent } = await api(`/api/builds/${id}/submit`, { via: button.dataset.send });
        if (sent.confirmUrl && sent.status === "ready") location.assign(sent.confirmUrl);
      } catch (err) {
        const box = document.getElementById("send-error");
        box.textContent = err.message;
        box.hidden = false;
        button.textContent = label;
        for (const b of buttons) b.disabled = false;
      }
    });
  }
}

function upsert(job) {
  const index = state.jobs.findIndex((j) => j.id === job.id);
  if (index < 0) state.jobs.unshift(job);
  else state.jobs[index] = job;
  sidebar();
}

async function render() {
  sidebar();
  const [, kind, id] = /^#(build|request)=([a-z0-9]{12})$/.exec(location.hash) ?? [];
  try {
    if (kind === "build") await buildPage(id);
    else if (kind === "request") newPage((await api(`/api/requests/${id}`)).request);
    else newPage();
  } catch (err) {
    page.innerHTML = `<p class="message bad">${esc(err.message)}</p>`;
  }
}

const events = new EventSource("/api/events");
events.addEventListener("job", (event) => {
  const job = JSON.parse(event.data);
  upsert(job);
  if (location.hash === `#build=${job.id}`) void buildPage(job.id);
});
events.addEventListener("output", (event) => {
  const { id, text } = JSON.parse(event.data);
  const box = document.getElementById("log");
  if (!box || location.hash !== `#build=${id}`) return;
  box.textContent += text;
  box.scrollTop = box.scrollHeight;
});
addEventListener("hashchange", () => {
  scrollTo(0, 0);
  void render();
});

document.documentElement.lang = language;
for (const el of document.querySelectorAll("[data-t]")) el.textContent = t[el.dataset.t];
const languageButton = document.getElementById("language");
languageButton.textContent = t.switchTo;
languageButton.addEventListener("click", () => {
  localStorage.setItem("language", language === "es" ? "en" : "es");
  location.reload();
});
Object.assign(state, await api("/api/state"));
await render();
state.requests = await api("/api/requests").then((data) => data.requests, () => []);
sidebar();
