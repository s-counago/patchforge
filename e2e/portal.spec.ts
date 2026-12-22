import { expect, test, type Page } from "@playwright/test";

const STUDIO = "http://127.0.0.1:3737/";

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  return errors;
}

async function submissions(page: Page): Promise<Array<{ modId: string; author: string }>> {
  const res = await page.request.get("http://127.0.0.1:3798/api/submissions");
  return ((await res.json()) as { submissions: Array<{ modId: string; author: string }> }).submissions;
}

test("a visitor finds a mod, checks it and gets the download", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Open-source apps, with the feature you were missing");
  await expect(page.getByRole("link", { name: "Download for Windows" })).toHaveAttribute("href", /3\.7\.0-windows-x64\.exe$/);

  await page.getByRole("link", { name: "What it does and how to install it" }).click();
  await expect(page).toHaveURL(/\/mods\/hex-daily-markdown-log$/);
  await expect(page.getByText("Windows protected your PC")).toBeVisible();
  await page.getByText("See the exact code change").click();
  await expect(page.locator(".diff .add").filter({ hasText: "append_draft_default" }).first()).toBeVisible();

  await page.goBack();
  await expect(page.getByRole("heading", { name: "Ready to download" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("the site switches to Spanish and remembers it", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Español" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Apps open source, con la función que echabas en falta");
  await expect(page.getByRole("link", { name: "Diario en Markdown para Hex" })).toBeVisible();
  await page.goto("/requests");
  await expect(page.locator("html")).toHaveAttribute("lang", "es");
});

test("an issue becomes a request, and Studio builds, shows and sends it", async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto("/requests");
  await expect(page.getByLabel("Name of the feature")).toBeHidden();
  await page.getByRole("link", { name: "Sign in with GitHub" }).click();
  await expect(page.locator("#account")).toContainText("octocat");
  await page.getByLabel("Is there already a GitHub issue for it?").fill("https://github.com/anomalyco/hex/issues/42");
  await page.getByRole("button", { name: "Fill in" }).click();
  await expect(page.getByLabel("Name of the feature")).toHaveValue("Mute Discord while dictating");
  await page.getByRole("button", { name: "Publish request" }).click();
  await expect(page.getByRole("button", { name: /You voted/ })).toBeDisabled();
  await expect(page.locator("body")).not.toContainText("npx");

  await page.getByRole("link", { name: "Open in Studio" }).click();
  await expect(page).toHaveURL(new RegExp(`^${STUDIO}#request=`));
  await expect(page.getByText("This text was written by someone else")).toBeVisible();
  await expect(page.getByRole("radio", { name: /Claude Code/ })).toBeChecked();
  await expect(page.getByRole("radio", { name: /Codex/ })).toBeDisabled();
  await page.getByRole("button", { name: "Create mod" }).click();

  // A real clone, a stand-in agent, the real audit
  await expect(page.getByRole("heading", { name: "Read the change before you send it" })).toBeVisible();
  await expect(page.locator(".diff .add")).toHaveText("+added by the mod");
  await page.getByRole("button", { name: "Send for review" }).click();
  // Sending finishes on the site, where the person is signed in
  await expect(page).toHaveURL(/127\.0\.0\.1:3798\/submit\/[a-f0-9]{32}$/);
  await expect(page.locator(".diff .add")).toHaveText("+added by the mod");
  expect((await submissions(page)).length).toBe(0);
  await page.getByRole("button", { name: "Send as octocat" }).click();
  await expect(page.getByRole("heading", { name: "Sent for review" })).toBeVisible();
  expect(await submissions(page)).toMatchObject([{ modId: "hex-mute-discord-while-dictating", author: "octocat" }]);

  // Studio notices that it was sent
  await page.goto(STUDIO);
  await page.getByRole("link", { name: /Mute Discord while dictating Ready to review/ }).click();
  await expect(page.getByRole("heading", { name: "Sent for review" })).toBeVisible();
  expect(errors).toEqual([]);
});

test("an app without an open-source licence is refused with the reason", async ({ page }) => {
  await page.goto("/requests");
  await page.getByRole("link", { name: "Sign in with GitHub" }).click();
  await page.getByLabel("App repository on GitHub").fill("example/closed-app");
  await page.getByLabel("Name of the feature").fill("Dark mode");
  await page.getByLabel("What should it do?").fill("Add a dark theme to every screen.");
  await page.getByRole("button", { name: "Publish request" }).click();
  await expect(page.getByRole("alert")).toContainText("no open-source licence");
  await expect(page.getByRole("button", { name: "Publish request" })).toBeEnabled();
});

test("pages fit a phone without sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  for (const path of ["/", "/mods/hex-daily-markdown-log", "/requests", "/studio", STUDIO]) {
    await page.goto(path);
    await expect(page.locator("#page h1")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(360);
  }
});
