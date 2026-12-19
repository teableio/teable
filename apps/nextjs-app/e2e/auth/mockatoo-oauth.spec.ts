import { expect, test } from '@playwright/test';

const mockOrigin = 'https://app.mockatoo.globalunderdog.com';
const email = process.env.MOCKATOO_TEST_EMAIL;
const password = process.env.MOCKATOO_TEST_PASSWORD;

async function clickGithub(page: import('@playwright/test').Page) {
  try {
    await page.getByRole('button', { name: /github/i }).click({ timeout: 20_000 });
  } catch (error) {
    const text = (await page.content()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 2000);
    console.error(`GitHub button failed at ${page.url()}: ${text}`, error);
    throw error;
  }
}

test.describe.configure({ timeout: 90_000 });

test('GitHub sign-in reaches Mockatoo without credentials', async ({ page }) => {
  await page.goto('/auth/login');
  await clickGithub(page);
  await expect(page).toHaveURL(new RegExp(`${mockOrigin.replaceAll('.', '\\.')}/github/login/oauth/authorize`));
});

test('GitHub sign-in completes with Mockatoo credentials', async ({ browser }) => {
  test.skip(!email || !password, '::notice::MOCKATOO_TEST_EMAIL and MOCKATOO_TEST_PASSWORD are absent');

  const page = await browser.newPage();
  await page.goto('/auth/login');
  await clickGithub(page);
  await page.waitForURL(new RegExp(`${mockOrigin.replaceAll('.', '\\.')}/github/`));

  await page.locator('input[type="email"]').fill(email!);
  await page.locator('input[type="password"]').fill(password!);
  await page.getByRole('button', { name: /sign in|log in|continue|authorize/i }).click();

  await expect(page).not.toHaveURL(/\/auth\/login/);
  await page.close();
});
