import { expect, test, type Page } from "@playwright/test";

import { expectViewScreenshots, visualOnly } from "../helpers/visual";

/**
 * Open a sign-in page without its script. The script only draws the WebGL background, which
 * no baseline could match; the canvas then stays invisible, as it does before the first frame.
 */
async function open(page: Page, path: string): Promise<void> {
  await page.route(/\.js$/, (route) => route.abort());
  await page.goto(path);
}

test("The viewer and dashboard sign-in pages match their baselines", async ({ page }) => {
  visualOnly();
  await open(page, "/splash.html");
  const body = page.locator("body");
  await expectViewScreenshots(page, body, "splash");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: /Sign in with GitHub/ })).toBeFocused();
  await expectViewScreenshots(page, body, "splash-focus");

  // The background shows once its first frame is drawn.
  const canvas = page.locator("canvas");
  await expect(canvas).toHaveCSS("opacity", "0");
  await canvas.evaluate((element) => {
    element.setAttribute("data-rendered", "");
  });
  await expect(canvas).toHaveCSS("opacity", "1");

  await page.goto("/dashboard-splash.html");
  await expectViewScreenshots(page, body, "dashboard-splash");
});

test("The Soldr pairing page matches its baselines", async ({ page }) => {
  visualOnly();
  await open(page, "/pair.html");
  const body = page.locator("body");
  await expectViewScreenshots(page, body, "pair");
  // The page background is in the baselines above; the states below need the card only.
  const card = page.locator("main");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Forge CI" })).toBeFocused();
  await expectViewScreenshots(page, card, "pair-focus-home");
  await page.getByLabel("Forge CI pairing code").fill("abcde-23456");
  await expectViewScreenshots(page, card, "pair-code");

  const canvas = page.locator("canvas");
  await expect(canvas).toHaveCSS("opacity", "0");
  await canvas.evaluate((element) => {
    element.setAttribute("data-rendered", "");
  });
  await expect(canvas).toHaveCSS("opacity", "0.72");
});
