import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  // The embed must not load the real Vidcore site during tests.
  await page.route("https://vidcore.io/**", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Vidcore</title>" }),
  );
});

test("movie watch page embeds the Vidcore player with the b!nje theme", async ({ page }) => {
  await page.goto("/en/watch/353486");

  const frame = page.locator("iframe");
  await expect(frame).toBeVisible();
  await expect(frame).toHaveAttribute("title", "Jumanji: Welcome to the Jungle");
  // Vidcore blocks known embedding domains by Referer; the embed must not send one.
  await expect(frame).toHaveAttribute("referrerpolicy", "no-referrer");

  const url = new URL(await frame.getAttribute("src") ?? "");
  expect(url.origin).toBe("https://vidcore.io");
  expect(url.pathname).toBe("/movie/353486");
  expect(url.searchParams.get("theme")).toBe("e11d48");
  expect(url.searchParams.get("autoPlay")).toBe("true");
  expect(url.searchParams.get("sub")).toBe("en");
});

test("the French locale sets the French default subtitle", async ({ page }) => {
  await page.goto("/fr/watch/353486");

  const src = await page.locator("iframe").getAttribute("src");
  expect(new URL(src ?? "").searchParams.get("sub")).toBe("fr");
});

test("tv watch page embeds the requested season and episode", async ({ page }) => {
  await page.goto("/en/watch/tv/1399?s=2&e=3");

  const frame = page.locator("iframe");
  await expect(frame).toBeVisible();
  const url = new URL(await frame.getAttribute("src") ?? "");
  expect(url.pathname).toBe("/tv/1399/2/3");
  expect(url.searchParams.get("theme")).toBe("e11d48");
});

test("the episode strip switches the embed", async ({ page }) => {
  await page.goto("/en/watch/tv/1399?s=1&e=1");

  const frame = page.locator("iframe");
  await expect.poll(() => frame.getAttribute("src")).toContain("https://vidcore.io/tv/1399/1/1?");

  await page.locator('a[href*="s=1&e=2"]').first().click();

  await expect.poll(() => frame.getAttribute("src")).toContain("https://vidcore.io/tv/1399/1/2?");
  await expect(page).toHaveURL(/s=1&e=2$/);
});

test("the episode strip moves to the next season at the finale", async ({ page }) => {
  await page.goto("/en/watch/tv/1399?s=1&e=10");

  await page.getByRole("button", { name: "Next" }).click();

  const frame = page.locator("iframe");
  await expect.poll(() => frame.getAttribute("src")).toContain("https://vidcore.io/tv/1399/2/1?");
  await expect(page).toHaveURL(/s=2&e=1$/);
});
