import { expect, test } from "@playwright/test";

function nationalPhone() {
  const suffix = String(2600 + (Date.now() % 7000)).padStart(4, "0");
  return `415555${suffix}`;
}

async function sendWhenReady(page: import("@playwright/test").Page) {
  await expect(async () => {
    await page.getByTestId("otp-send").click();
    await expect(page.getByTestId("demo-code")).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 55_000 });
}

async function enterCode(page: import("@playwright/test").Page, code: string) {
  for (let index = 0; index < 6; index += 1) {
    await page.getByTestId(`otp-digit-${index}`).fill(code[index] ?? "");
  }
}

test("phone code signup and login", async ({ page }) => {
  const stamp = Date.now().toString(36).slice(-6);
  const username = `p${stamp}`.slice(0, 12);
  const phone = nationalPhone();
  await page.addInitScript(() => localStorage.setItem("chatnest-theme", "light"));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByTestId("otp-open").click();
  await page.getByTestId("otp-channel-phone").click();
  await page.getByTestId("otp-purpose-signup").click();
  await page.getByTestId("otp-display").fill("Phone Nest");
  await page.getByTestId("otp-username").fill(username);
  await page.getByTestId("phone-country").selectOption("US");
  await page.getByTestId("phone-national").fill(phone);
  await page.getByTestId("otp-send").click();
  await expect(page.getByTestId("demo-banner")).toContainText("SMS");
  const code = (await page.getByTestId("demo-code").innerText()).replace(/\D/g, "");
  await enterCode(page, code);
  await page.getByTestId("otp-verify").click();
  await expect(page.getByTestId("app-ready")).toHaveAttribute("data-connected", "true");
  await page.getByTestId("profile-button").click();
  await expect(page.getByTestId("profile-phone")).toContainText("+1");
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByTestId("logout").click();
  await page.getByTestId("otp-open").click();
  await page.getByTestId("otp-channel-phone").click();
  await page.getByTestId("phone-national").fill(phone);
  await sendWhenReady(page);
  const loginCode = (await page.getByTestId("demo-code").innerText()).replace(/\D/g, "");
  await enterCode(page, loginCode);
  await page.getByTestId("otp-verify").click();
  await expect(page.getByTestId("app-ready")).toHaveAttribute("data-connected", "true");
});

test("email code signup and login", async ({ page }) => {
  const stamp = Date.now().toString(36).slice(-6);
  const username = `e${stamp}`.slice(0, 12);
  const email = `nest${stamp}@example.com`;
  await page.addInitScript(() => localStorage.setItem("chatnest-theme", "light"));
  await page.goto("/");
  await page.getByTestId("otp-open").click();
  await page.getByTestId("otp-channel-email").click();
  await page.getByTestId("otp-purpose-signup").click();
  await page.getByTestId("otp-display").fill("Email Nest");
  await page.getByTestId("otp-username").fill(username);
  await page.getByTestId("email-address").fill(email.toUpperCase());
  await page.getByTestId("otp-send").click();
  await expect(page.getByTestId("demo-banner")).toContainText("email");
  const code = (await page.getByTestId("demo-code").innerText()).replace(/\D/g, "");
  await enterCode(page, code);
  await page.getByTestId("otp-verify").click();
  await expect(page.getByTestId("app-ready")).toHaveAttribute("data-connected", "true");
  await page.getByTestId("profile-button").click();
  await expect(page.getByTestId("profile-email")).toHaveText(email);
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByTestId("logout").click();
  await page.getByTestId("otp-open").click();
  await page.getByTestId("otp-channel-email").click();
  await page.getByTestId("email-address").fill(email);
  await sendWhenReady(page);
  const loginCode = (await page.getByTestId("demo-code").innerText()).replace(/\D/g, "");
  await enterCode(page, loginCode);
  await page.getByTestId("otp-verify").click();
  await expect(page.getByTestId("app-ready")).toHaveAttribute("data-connected", "true");
});
