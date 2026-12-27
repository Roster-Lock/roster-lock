// Creates and revokes a game token on the Game Tokens page, keyboard only
// (Tab to move between fields, Enter to press buttons - no .click()/.fill()),
// then checks the token itself against match-agent: it works on a game
// route while it exists and stops working once revoked.
import { test, expect, Page, Locator } from "@playwright/test";
import { MATCH_AGENT_URL, MATCH_AGENT_AUTH_CODE, MATCH_AGENT_SETTINGS_STORAGE_KEY } from "../lib/env";

async function seedConnectedSettings(page: Page): Promise<void> {
  await page.addInitScript(
    ({ key, url, authCode }: { key: string, url: string, authCode: string }) => {
      localStorage.setItem(key, JSON.stringify({ url, authCode }));
    },
    { key: MATCH_AGENT_SETTINGS_STORAGE_KEY, url: MATCH_AGENT_URL, authCode: MATCH_AGENT_AUTH_CODE }
  );
}

// Tabs forward until `target` has focus - keeps the test independent of
// exactly how many focusable things (menu button, earlier rows) sit before it.
async function tabTo(page: Page, target: Locator, maxPresses = 40): Promise<void> {
  for (let i = 0; i < maxPresses; i++) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(target).toBeFocused();
}

function tokenSelf(token: string) {
  return fetch(`${MATCH_AGENT_URL}/v1/game-token/self`, { headers: { Authorization: `Bearer ${token}` } });
}

test("create a game token, use it, then revoke it - keyboard only", async ({ page }) => {
  // The e2e config folder persists between runs, so earlier runs' tokens may
  // still be listed - a unique name finds this run's row.
  const name = `e2e game ${Date.now()}`;
  await seedConnectedSettings(page);
  await page.goto("/game-tokens");
  await expect(page.getByRole("heading", { name: "Game Tokens" })).toBeVisible({ timeout: 15_000 });

  await tabTo(page, page.getByLabel("Name"));
  await page.keyboard.type(name);
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Engine")).toBeFocused();
  await page.keyboard.type("e2e-engine");
  // Website left empty - a native-only token, which a Node fetch (no Origin
  // header) can then use below.
  await tabTo(page, page.getByRole("button", { name: "Create token" }));
  await page.keyboard.press("Enter");

  const tokenValue = page.locator(".game-token-value");
  await expect(tokenValue).toBeVisible();
  const token = (await tokenValue.textContent())!.trim();
  expect(token).toMatch(/^[0-9a-f]{64}$/);

  const self = await tokenSelf(token);
  expect(self.status).toBe(200);
  await expect(self.json()).resolves.toMatchObject({ name, engine: "e2e-engine", origin: null });

  await tabTo(page, page.getByRole("button", { name: "Done" }));
  await page.keyboard.press("Enter");
  await expect(tokenValue).toBeHidden();

  const row = page.getByRole("row").filter({ hasText: name });
  await expect(row).toContainText("This computer only");
  await tabTo(page, row.getByRole("button", { name: "Revoke" }));
  await page.keyboard.press("Enter");
  await tabTo(page, row.getByRole("button", { name: "Confirm revoke" }));
  await page.keyboard.press("Enter");
  await expect(row).toHaveCount(0);

  expect((await tokenSelf(token)).status).toBe(401);
});
