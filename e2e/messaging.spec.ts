import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const shots = path.join(path.dirname(fileURLToPath(import.meta.url)), "screenshots");
fs.mkdirSync(shots, { recursive: true });

const stamp = Date.now().toString(36).slice(-6);
const alice = { username: `a${stamp}li`, displayName: "Alice Hart", password: "cedar-waxwing-42" };
const bob = { username: `b${stamp}ob`, displayName: "Bob Moss", password: "river-stone-42" };
const charlie = { username: `c${stamp}ch`, displayName: "Charlie Quinn", password: "honey-trail-42" };

function bubble(page: Page, text: string) {
  return page.locator('[data-testid="message"]').filter({ hasText: text });
}

async function prepare(page: Page) {
  await page.addInitScript(() => localStorage.setItem("chatnest-theme", "light"));
}

async function signup(page: Page, user: { username: string; displayName: string; password: string }) {
  await page.goto("/");
  await expect(page.getByTestId("login-submit")).toBeVisible();
  await page.getByTestId("auth-switch").click();
  await page.getByTestId("register-display").fill(user.displayName);
  await page.getByTestId("register-username").fill(user.username);
  await page.getByTestId("register-password").fill(user.password);
  await page.getByTestId("register-confirm").fill(user.password);
  await page.getByTestId("register-submit").click();
  await expect(page.getByTestId("app-ready")).toHaveAttribute("data-connected", "true");
}

test("two people and a group exchange encrypted messages", async ({ browser }) => {
  const loginContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  const loginPage = await loginContext.newPage();
  await prepare(loginPage);
  await loginPage.goto("/");
  await expect(loginPage.getByTestId("login-submit")).toBeVisible();
  await loginPage.screenshot({ path: path.join(shots, "login.png") });
  await loginContext.close();

  const aliceContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  const bobContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  const charlieContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "en-US" });
  const alicePage = await aliceContext.newPage();
  const bobPage = await bobContext.newPage();
  const charliePage = await charlieContext.newPage();
  await prepare(alicePage);
  await prepare(bobPage);
  await prepare(charliePage);

  await signup(alicePage, alice);
  await signup(bobPage, bob);
  await signup(charliePage, charlie);

  await alicePage.getByTestId("user-search").fill(bob.username);
  await alicePage.locator(`[data-testid="user-result"][data-username="${bob.username}"]`).click();
  await expect(alicePage.getByTestId("encryption-banner")).toBeVisible();
  await expect(bobPage.locator(`[data-testid="chat-row"][data-name="${alice.displayName}"]`)).toBeVisible();

  const hello = "Hello from Alice — the cedar waxwing arrives at dusk";
  await alicePage.getByTestId("message-input").fill(hello);
  await alicePage.getByTestId("send-button").click();
  await expect(bobPage.locator(`[data-testid="chat-row"][data-name="${alice.displayName}"]`)).toContainText("cedar waxwing");
  const outgoing = alicePage.locator('[data-testid="message"][data-outgoing="true"]', { hasText: "cedar waxwing" });
  await expect(outgoing.locator('[data-testid="tick"]')).toHaveAttribute("data-status", "delivered");
  await expect(bobPage.getByTestId("unread")).toHaveText("1");

  await bobPage.locator(`[data-testid="chat-row"][data-name="${alice.displayName}"]`).click();
  await expect(bubble(bobPage, hello)).toBeVisible();
  await expect(outgoing.locator('[data-testid="tick"]')).toHaveAttribute("data-status", "read");

  await alicePage.getByTestId("message-input").fill("still writing the note");
  await expect(bobPage.getByTestId("typing-indicator")).toContainText("typing");
  await alicePage.getByTestId("message-input").fill("");

  await bobPage.getByTestId("message-input").fill("The river stone is in my pocket");
  await bobPage.getByTestId("send-button").click();
  await expect(bubble(alicePage, "river stone")).toBeVisible();

  const png = await alicePage.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 160;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("canvas");
    context.fillStyle = "#1e6b45";
    context.fillRect(0, 0, 240, 160);
    context.fillStyle = "#f2c14e";
    context.beginPath();
    context.arc(120, 80, 40, 0, Math.PI * 2);
    context.fill();
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((value) => resolve(value as Blob), "image/png"));
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  await alicePage.getByTestId("image-input").setInputFiles({
    name: "nest-mark.png",
    mimeType: "image/png",
    buffer: Buffer.from(png),
  });
  await expect(alicePage.getByTestId("image-preview")).toBeVisible();
  await alicePage.getByTestId("message-input").fill("field note");
  await alicePage.getByTestId("send-button").click();
  await expect(bobPage.getByTestId("message-image")).toBeVisible();
  await expect(bubble(bobPage, "field note")).toBeVisible();
  await expect(alicePage.locator('[data-testid="message"]', { hasText: "field note" }).locator('[data-testid="tick"]')).toHaveAttribute(
    "data-status",
    "read",
  );

  await alicePage.screenshot({ path: path.join(shots, "conversation.png") });

  await alicePage.getByTestId("encryption-banner").click();
  await expect(alicePage.locator("[data-testid=safety-number] span")).toHaveCount(12);
  const aliceNumber = (await alicePage.getByTestId("safety-number").innerText()).replace(/\s+/g, " ").trim();
  await alicePage.screenshot({ path: path.join(shots, "safety-number.png") });
  await bobPage.getByTestId("encryption-banner").click();
  await expect(bobPage.locator("[data-testid=safety-number] span")).toHaveCount(12);
  const bobNumber = (await bobPage.getByTestId("safety-number").innerText()).replace(/\s+/g, " ").trim();
  expect(aliceNumber).toBe(bobNumber);
  await alicePage.getByTestId("close-modal").click();
  await bobPage.getByTestId("close-modal").click();

  await alicePage.getByTestId("emoji-button").click();
  await alicePage.locator('[data-testid="emoji-item"][data-emoji="🌿"]').click();
  await expect(alicePage.getByTestId("message-input")).toHaveValue("🌿");
  await alicePage.getByTestId("message-input").fill("");

  await alicePage.getByTestId("chat-search-toggle").click();
  await alicePage.getByTestId("chat-search").fill("waxwing");
  await expect(bubble(alicePage, "cedar waxwing")).toBeVisible();
  await expect(bubble(alicePage, "field note")).toHaveCount(0);
  await alicePage.getByTestId("chat-search").fill("");
  await expect(bubble(alicePage, "field note")).toBeVisible();

  await alicePage.getByTestId("new-group").click();
  await alicePage.getByTestId("group-name").fill("Nest Circle");
  await alicePage.getByTestId("group-search").fill(bob.username);
  await alicePage.locator(`[data-testid="group-member-toggle"][data-username="${bob.username}"]`).click();
  await alicePage.getByTestId("group-search").fill(charlie.username);
  await alicePage.locator(`[data-testid="group-member-toggle"][data-username="${charlie.username}"]`).click();
  await alicePage.getByTestId("group-create").click();
  await expect(bubble(alicePage, "Welcome to Nest Circle")).toHaveCount(0);
  await alicePage.getByTestId("message-input").fill("Welcome to Nest Circle");
  await alicePage.getByTestId("send-button").click();

  await bobPage.locator('[data-testid="chat-row"][data-name="Nest Circle"]').click();
  await expect(bubble(bobPage, "Welcome to Nest Circle")).toBeVisible();
  await bobPage.getByTestId("message-input").fill("Bob is here");
  await bobPage.getByTestId("send-button").click();

  await charliePage.locator('[data-testid="chat-row"][data-name="Nest Circle"]').click();
  await expect(bubble(charliePage, "Welcome to Nest Circle")).toBeVisible();
  await charliePage.getByTestId("message-input").fill("Charlie too");
  await charliePage.getByTestId("send-button").click();

  await expect(bubble(alicePage, "Bob is here")).toBeVisible();
  await expect(bubble(alicePage, "Charlie too")).toBeVisible();
  await alicePage.screenshot({ path: path.join(shots, "group-chat.png") });

  await alicePage.reload();
  await expect(alicePage.getByTestId("app-ready")).toHaveAttribute("data-connected", "true");
  await alicePage.locator('[data-testid="chat-row"][data-name="Nest Circle"]').click();
  await expect(bubble(alicePage, "Welcome to Nest Circle")).toBeVisible();
  await expect(bubble(alicePage, "Unable to decrypt")).toHaveCount(0);
  await alicePage.locator(`[data-testid="chat-row"][data-name="${bob.displayName}"]`).click();
  await expect(bubble(alicePage, "cedar waxwing")).toBeVisible();
  await expect(alicePage.getByTestId("message-image")).toBeVisible();

  await alicePage.setViewportSize({ width: 390, height: 844 });
  await expect(alicePage.getByTestId("back")).toBeVisible();
  await alicePage.screenshot({ path: path.join(shots, "mobile.png") });
  await alicePage.getByTestId("back").click();
  await expect(alicePage.getByTestId("chat-list")).toBeVisible();
  await expect(alicePage.getByTestId("conversation")).toBeHidden();
  await alicePage.getByTestId("theme-toggle").click();
  await expect.poll(() => alicePage.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
  await alicePage.setViewportSize({ width: 1440, height: 900 });
  await alicePage.locator('[data-testid="chat-row"][data-name="Nest Circle"]').click();
  await expect(bubble(alicePage, "Charlie too")).toBeVisible();
  await alicePage.screenshot({ path: path.join(shots, "dark-mode.png") });

  await aliceContext.close();
  await bobContext.close();
  await charlieContext.close();
});
