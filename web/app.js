import { diffElement } from "/diff.js";
import { language, switchLanguage, t } from "/i18n.js";

const page = document.getElementById("page");
const STUDIO_URL = "http://127.0.0.1:3737/";
const PLATFORMS = { "windows-x64": "Windows", "linux-x64": "Linux", "android-arm64": "Android" };

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const day = (iso) =>
  new Date(iso).toLocaleDateString(language === "es" ? "es-ES" : "en-GB", { day: "numeric", month: "long", year: "numeric" });
const local = (mod) => (language === "es" && mod.config.i18n?.es) || mod.config;

async function api(path, body) {
  const res = await fetch(path, body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { status: res.status });
  return data;
}

let user = null;
const signInUrl = () => `/api/auth/login?next=${encodeURIComponent(location.pathname + location.hash)}`;
/** The app as a slab with a gap, and the same piece fitted into every version. */
function picture(versions) {
  const slab = (x, y, version, front) => `
    <g transform="translate(${x} ${y})">
      <path d="M0 62 188 0l214 70-188 66z" fill="${front ? "#3b2f29" : "#2b221e"}"/>
      <path d="M0 62v74l214 74v-74z" fill="${front ? "#17120f" : "#120e0c"}"/>
      <path d="M214 136v74l188-66V70z" fill="#0c0907"/>
      <path d="M118 65 194 40l84 27-76 27z" fill="#ffd9c7"/>
      <path d="M118 65v-26l84 28v27z" fill="#fff"/>
      <path d="M202 94V67l76-27v27z" fill="#ffc2a6"/>
      <path d="M118 39 194 12l84 28-76 27z" fill="#fff7f3"/>
      <text x="0" y="0" transform="matrix(.945 .327 0 1 22 124)" fill="#fff" font-size="34" font-weight="800">${esc(version)}</text>
    </g>`;
  const shown = versions.slice(0, 3).reverse();
  const step = 118;
  return `
    <svg class="picture" viewBox="0 0 560 ${210 + step * (shown.length - 1) + 20}" role="img" aria-label="${esc(t.pictureLabel(shown.join(", ")))}">
      ${shown.map((v, i) => slab(150 - i * 70 + (3 - shown.length) * -35, 10 + i * step, v, i === shown.length - 1)).join("")}
    </svg>`;
}

function downloadButton(mod) {
  const build = mod.history[0];
  if (!build) return `<p class="message">${t.noBuild}</p>`;
  return `
    <div class="download">
      <a class="button main" href="${esc(build.downloadUrl)}">${t.download}</a>
      <span class="soft small">${esc(t.downloadMeta(build.version, Math.round((build.sizeBytes ?? 0) / 1048576)))}</span>
    </div>`;
}

const EXAMPLE = `# Hex Dictation Log - 2026-12-22

- **[09:12:40 UTC]** *(Slack / Dictation)*: Can we move the review to Thursday?
- **[11:03:05 UTC]** *(Notepad / Dictation)*: Idea for the talk: start with the demo.
- **[16:47:51 UTC]** *(Chrome / Dictation)*: Book the train back on Sunday.`;

function requestRow(request) {
  const { voted } = request;
  return `
    <li class="request">
      <div>
        <h3><a href="/requests/${request.id}">${esc(request.title)}</a></h3>
        <p class="soft small">${esc(t.forApp(request.repo))}</p>
      </div>
      <button class="button vote" type="button" data-vote="${request.id}" ${voted ? "disabled" : ""}>
        <span>${voted ? t.voted : t.vote}</span><b>${request.votes}</b>
      </button>
    </li>`;
}

async function home() {
  const [{ mods }, requests] = await Promise.all([
    api("/api/mods"),
    api("/api/requests").then((data) => data.requests, () => []),
  ]);
  const versions = mods[0]?.history.map((h) => h.version) ?? [];
  page.innerHTML = `
    <section class="hero band">
      <div>
        <h1>${t.heroTitle}</h1>
        <p>${t.heroText}</p>
        <div class="row">
          <a class="button main" href="#mods">${t.heroMods}</a>
          <a class="button" href="/requests#ask">${t.heroAsk}</a>
        </div>
      </div>
      ${versions.length ? picture(versions) : ""}
    </section>
    <section class="band" id="mods">
      <h2>${t.modsTitle}</h2>
      <ul class="mods">
        ${mods
          .map(
            (mod) => `
          <li class="mod">
            <div class="stack">
              <p class="soft">${esc(t.forApp(mod.config.upstream.repo))}</p>
              <h3 class="big"><a href="/mods/${mod.id}">${esc(local(mod).name)}</a></h3>
              <p>${esc(local(mod).description)}</p>
              ${downloadButton(mod)}
              <a href="/mods/${mod.id}">${t.details}</a>
            </div>
            ${mod.id === "hex-daily-markdown-log" ? `<pre class="example">${esc(EXAMPLE)}</pre>` : ""}
          </li>`,
          )
          .join("")}
      </ul>
    </section>
    <section class="band panel">
      <div class="head">
        <div class="stack"><h2>${t.requestsTitle}</h2><p>${requests.length ? t.requestsText : t.noRequests}</p></div>
        <a class="button main" href="/requests#ask">${t.ask}</a>
      </div>
      ${requests.length ? `<ul>${requests.slice(0, 5).map(requestRow).join("")}</ul><a href="/requests">${t.allRequests}</a>` : ""}
    </section>`;
}

async function modPage(id) {
  const { mod } = await api(`/api/mods/${id}`);
  const build = mod.history[0];
  const { audit } = mod;
  document.title = `${local(mod).name} · Forgeware`;
  page.innerHTML = `
    <section class="hero band">
      <div>
        <p><a class="on-hot" href="https://github.com/${esc(mod.config.upstream.repo)}">${esc(t.forApp(mod.config.upstream.repo))}</a></p>
        <h1>${esc(local(mod).name)}</h1>
        <p>${esc(local(mod).description)}</p>
        ${downloadButton(mod)}
      </div>
      ${mod.history.length ? picture(mod.history.map((h) => h.version)) : ""}
    </section>
    ${
      mod.id === "hex-daily-markdown-log"
        ? `<section class="band split"><div class="stack"><h2>${t.exampleTitle}</h2><p>${t.exampleText}</p></div><pre class="example">${esc(EXAMPLE)}</pre></section>`
        : ""
    }
    <section class="band split panel">
      <h2>${t.installTitle}</h2>
      <ol class="steps">${t.installSteps.map((step) => `<li>${step}</li>`).join("")}</ol>
    </section>
    <section class="band split">
      <h2>${t.trustTitle}</h2>
      <div class="stack">
        <p>${esc(t.trustChange(audit.filesTouched.length, audit.addedLines, audit.removedLines))}</p>
        ${audit.passed ? `<p>${t.trustNet}</p>` : ""}
        ${build?.workflowRunUrl ? `<p>${t.trustBuild} <a href="${esc(build.workflowRunUrl)}">${t.buildLog}</a></p>` : ""}
        ${
          build?.sha256
            ? `<div class="print"><span class="label">${t.fingerprint}</span><code>${esc(build.sha256)}</code>
               <button class="text-button" type="button" data-copy="${esc(build.sha256)}">${t.copy}</button></div>`
            : ""
        }
        <details><summary>${t.codeTitle}</summary><div id="diff"></div></details>
        <details><summary>${t.specTitle}</summary><pre class="spec"></pre></details>
      </div>
    </section>
    ${
      mod.history.length
        ? `<section class="band split panel">
            <div class="stack"><h2>${t.historyTitle}</h2><p>${t.historyText}</p></div>
            <ul class="history">${mod.history
              .map((h) => `<li><b>${esc(h.version)}</b><span>${h.builtAt ? esc(day(h.builtAt)) : ""}</span><a href="${esc(h.downloadUrl)}">${esc(h.fileName)}</a></li>`)
              .join("")}</ul>
          </section>`
        : ""
    }`;
  document.getElementById("diff").append(diffElement(mod.patchDiff));
  page.querySelector(".spec").textContent = mod.specMarkdown;
}

async function requestsPage() {
  const { requests } = await api("/api/requests");
  document.title = `${t.requestsTitle} · Forgeware`;
  page.innerHTML = `
    <section class="band stack">
      <h1>${t.requestsTitle}</h1>
      <p>${requests.length ? t.requestsText : t.noRequests}</p>
      ${requests.length ? `<ul>${requests.map(requestRow).join("")}</ul>` : ""}
    </section>
    <section class="band split panel" id="ask">
      <div class="stack"><h2>${t.formTitle}</h2><p>${t.formText}</p></div>
      ${user ? "" : `<div class="stack"><p>${t.signInToAsk}</p><a class="button main" href="/api/auth/login?next=%2Frequests%23ask">${t.signIn}</a></div>`}
      <form id="request-form" ${user ? "" : "hidden"} class="form" novalidate>
        <div>
          <label for="issue">${t.issueLabel} <span class="soft">${t.issueHint}</span></label>
          <div class="joined"><input type="text" id="issue" inputmode="url" placeholder="https://github.com/owner/app/issues/123" />
          <button class="button" type="button" id="fill">${t.fill}</button></div>
        </div>
        <div><label for="repo">${t.repoLabel}</label><input type="text" id="repo" placeholder="owner/app" autocapitalize="off" spellcheck="false" /></div>
        <div><label for="title">${t.titleLabel}</label><input type="text" id="title" maxlength="80" /></div>
        <div><label for="body">${t.bodyLabel} <span class="soft">${t.bodyHint}</span></label><textarea id="body" maxlength="4000"></textarea></div>
        <fieldset><legend class="label">${t.platformLabel}</legend>
          ${Object.entries(PLATFORMS)
            .map(([id, name], i) => `<label class="check"><input type="checkbox" name="platform" value="${id}" ${i === 0 ? "checked" : ""} />${name}</label>`)
            .join("")}
        </fieldset>
        <p class="message bad" id="form-error" role="alert" hidden></p>
        <button class="button main" type="submit">${t.publish}</button>
      </form>
    </section>`;

  const field = (id) => document.getElementById(id);
  const error = field("form-error");
  const showError = (err) => {
    error.textContent = err.message;
    error.hidden = false;
  };
  field("fill").addEventListener("click", async (event) => {
    event.target.disabled = true;
    error.hidden = true;
    try {
      const issue = await api(`/api/issue?url=${encodeURIComponent(field("issue").value)}`);
      for (const id of ["repo", "title", "body"]) field(id).value = issue[id];
    } catch (err) {
      showError(err);
    }
    event.target.disabled = false;
  });
  field("request-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const submit = event.target.querySelector("[type=submit]");
    submit.disabled = true;
    submit.textContent = t.publishing;
    error.hidden = true;
    try {
      const { request } = await api("/api/requests", {
        sourceUrl: field("issue").value,
        repo: field("repo").value,
        title: field("title").value,
        body: field("body").value,
        platforms: [...document.querySelectorAll("[name=platform]:checked")].map((el) => el.value),
      });
      go(`/requests/${request.id}`);
    } catch (err) {
      showError(err);
      submit.disabled = false;
      submit.textContent = t.publish;
    }
  });
}

async function requestPage(id) {
  const [{ request }, studio] = await Promise.all([api(`/api/requests/${id}`), api("/api/studio")]);
  const { voted } = request;
  document.title = `${request.title} · Forgeware`;
  page.innerHTML = `
    <section class="band stack">
      <p><a href="https://github.com/${esc(request.repo)}">${esc(t.forApp(request.repo))}</a></p>
      <h1>${esc(request.title)}</h1>
      <p class="written">${esc(request.body)}</p>
      <p class="soft">${request.platforms.map((p) => PLATFORMS[p]).join(", ")} · ${esc(day(request.createdAt))}${request.author ? ` · <a href="https://github.com/${esc(request.author)}" rel="nofollow">${esc(request.author)}</a>` : ""}</p>
      ${request.sourceUrl ? `<a href="${esc(request.sourceUrl)}" rel="nofollow">${t.originalIssue}</a>` : ""}
      <button class="button main vote" type="button" data-vote="${id}" ${voted ? "disabled" : ""}><span>${voted ? t.voted : t.vote}</span><b>${request.votes}</b></button>
    </section>
    <section class="band split panel">
      <h2>${t.buildTitle}</h2>
      <div class="stack">
        <p>${t.buildText}</p>
        ${
          studio.windowsUrl || studio.npm
            ? `<div class="row"><a class="button main" href="${STUDIO_URL}#request=${id}">${t.openStudio}</a><a class="button" href="/studio">${t.getStudio}</a></div>
        <p class="soft small">${t.openHint}</p>`
            : `<p><b>${t.studioSoon}</b></p>`
        }
      </div>
    </section>`;
}

async function submitPage(id) {
  const { draft } = await api(`/api/drafts/${id}`);
  const sent = draft.submissionId;
  document.title = `${draft.name} · Forgeware`;
  page.innerHTML = `
    <section class="band stack">
      <p><a href="https://github.com/${esc(draft.repo)}">${esc(t.forApp(draft.repo))}</a></p>
      <h1>${esc(draft.name)}</h1>
      ${
        sent
          ? `<h2>${t.sentTitle}</h2><p>${t.sentText}</p>
             ${draft.issueUrl ? `<a href="${esc(draft.issueUrl)}">${t.sentLink}</a>` : `<p class="soft">${t.reference}: <code>${esc(sent)}</code></p>`}`
          : `<p>${user ? esc(t.confirmText(user.login)) : t.signInToSend}</p>
             ${
               user
                 ? `<button class="button main" type="button" id="confirm">${esc(t.confirm(user.login))}</button>`
                 : `<a class="button main" href="${esc(signInUrl())}">${t.signIn}</a>`
             }
             <p class="message bad" id="confirm-error" role="alert" hidden></p>`
      }
    </section>
    <section class="band stack"><h2>${t.codeHeading}</h2><div id="diff"></div>
      <details><summary>${t.specTitle}</summary><pre class="spec"></pre></details></section>`;
  document.getElementById("diff").append(diffElement(draft.patchDiff));
  page.querySelector(".spec").textContent = draft.specMarkdown;
  document.getElementById("confirm")?.addEventListener("click", async (event) => {
    event.target.disabled = true;
    try {
      await api(`/api/drafts/${id}/confirm`, {});
      await submitPage(id);
      page.focus();
    } catch (err) {
      const box = document.getElementById("confirm-error");
      box.textContent = err.message;
      box.hidden = false;
      event.target.disabled = false;
    }
  });
}

async function studioPage() {
  const studio = await api("/api/studio");
  document.title = "Forgeware Studio";
  page.innerHTML = `
    <section class="hero band single">
      <div>
        <h1>${t.studioTitle}</h1>
        <p>${t.studioText}</p>
        ${studio.windowsUrl ? `<a class="button main" href="${esc(studio.windowsUrl)}">${t.studioDownload}</a>` : ""}
        ${!studio.windowsUrl && !studio.npm ? `<p><b>${t.studioSoon}</b></p>` : ""}
      </div>
    </section>
    <section class="band split">
      <h2>${t.agentsTitle}</h2>
      <dl class="agents">${t.agents.map(([name, text]) => `<div><dt>${name}</dt><dd>${text}</dd></div>`).join("")}</dl>
    </section>
    <section class="band split panel"><h2>${t.privacyTitle}</h2><p>${t.privacyText}</p></section>
    <section class="band split"><h2>${t.needsTitle}</h2><div class="stack"><p>${t.needsText}</p>
      ${
        studio.npm
          ? `<details><summary>${t.studioTerminal}</summary><p>${t.studioTerminalText}</p><div class="print"><code>npx forgeware studio</code>
             <button class="text-button" type="button" data-copy="npx forgeware studio">${t.copy}</button></div></details>`
          : ""
      }</div></section>`;
}

function notFound() {
  page.innerHTML = `<section class="band stack"><h1>${t.notFound}</h1><a class="button main" href="/">${t.goHome}</a></section>`;
}

let visit = 0;
async function render() {
  const current = ++visit;
  const { pathname, hash } = location;
  const mod = /^\/mods\/([a-z0-9-]+)$/.exec(pathname);
  const submit = /^\/submit\/([a-f0-9]{32})$/.exec(pathname);
  const request = /^\/requests\/([a-z0-9]{12})$/.exec(pathname);
  document.title = "Forgeware";
  page.innerHTML = `<p class="band soft">${t.loading}</p>`;
  try {
    if (pathname === "/") await home();
    else if (mod) await modPage(mod[1]);
    else if (pathname === "/requests") await requestsPage();
    else if (request) await requestPage(request[1]);
    else if (submit) await submitPage(submit[1]);
    else if (pathname === "/studio") await studioPage();
    else notFound();
  } catch (err) {
    if (current !== visit) return;
    if (err.status === 404 && !submit) return notFound();
    page.innerHTML = `<section class="band stack"><p class="message bad">${esc(err.message)}</p><button class="button" type="button" id="retry">${t.retry}</button></section>`;
    document.getElementById("retry").addEventListener("click", render);
    return;
  }
  // A slower page finished after the person had moved on
  if (current !== visit) return render();
  if (hash) document.getElementById(hash.slice(1))?.scrollIntoView();
}

function go(path) {
  history.pushState(null, "", path);
  scrollTo(0, 0);
  void render().then(() => page.focus({ preventScroll: true }));
}

document.addEventListener("click", async (event) => {
  const link = event.target.closest("a[href]");
  if (link && link.origin === location.origin && !link.pathname.startsWith("/api/") && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.button === 0) {
    const samePage = link.pathname === location.pathname;
    if (samePage && link.hash) return;
    event.preventDefault();
    go(link.pathname + link.hash);
    return;
  }
  const vote = event.target.closest("[data-vote]");
  if (vote) {
    if (!user) return location.assign(signInUrl());
    vote.disabled = true;
    try {
      const { request } = await api(`/api/requests/${vote.dataset.vote}/vote`, {});
      vote.querySelector("span").textContent = t.voted;
      vote.querySelector("b").textContent = request.votes;
    } catch (err) {
      vote.disabled = false;
      vote.querySelector("span").textContent = err.message;
    }
    return;
  }
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    await navigator.clipboard.writeText(copy.dataset.copy).catch(() => {});
    copy.textContent = t.copied;
    setTimeout(() => (copy.textContent = t.copy), 1500);
  }
});
addEventListener("popstate", render);

document.documentElement.lang = language;
for (const el of document.querySelectorAll("[data-t]")) el.textContent = t[el.dataset.t];
const languageButton = document.getElementById("language");
languageButton.textContent = t.switchTo;
languageButton.lang = language === "es" ? "en" : "es";
languageButton.addEventListener("click", switchLanguage);

function showAccount() {
  const box = document.getElementById("account");
  box.innerHTML = user
    ? `<span class="who">${esc(user.login)}</span><button class="text-button" type="button" id="sign-out">${t.signOut}</button>`
    : `<a href="/api/auth/login" id="sign-in">${t.signInShort}</a>`;
  document.getElementById("sign-out")?.addEventListener("click", async () => {
    await api("/api/auth/logout", {});
    location.reload();
  });
  // Resolved on click, because the page may have changed since
  document.getElementById("sign-in")?.addEventListener("click", (event) => (event.currentTarget.href = signInUrl()));
}

user = await api("/api/me").then((data) => data.user, () => null);
showAccount();
await render();
if (new URLSearchParams(location.search).get("signin") === "failed") {
  history.replaceState(null, "", "/");
  page.insertAdjacentHTML("afterbegin", `<p class="message bad band-note" role="alert">${t.signInFailed}</p>`);
}
