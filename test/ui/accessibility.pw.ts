// SPDX-License-Identifier: AGPL-3.0-only
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test('public and Operator views meet automated WCAG A and AA checks', async ({ page }) => {
  const scan = () => new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  await page.goto('/');
  expect((await scan()).violations).toEqual([]);

  await page.goto('/operator');
  await page.getByLabel('Installation secret', { exact: true }).fill('ui-test-secret');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'New Monitor', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'New Monitor', exact: true })).toBeVisible();
  expect((await scan()).violations).toEqual([]);
});
