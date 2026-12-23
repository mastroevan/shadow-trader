import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import postcss from 'postcss';
import tailwindcss from 'tailwindcss';

async function openFixture(t) {
  const bundle = await build({
    entryPoints: ['browser/dialogs.jsx'], bundle: true, write: false, jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const { css } = await postcss([tailwindcss()]).process(await readFile('app/globals.css'), {
    from: 'app/globals.css',
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => route.fulfill({ json: {} }));
  await page.goto('http://localhost/');
  await page.setContent('<div id="root"></div>');
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  t.after(() => assert.deepEqual(errors, []));
  return page;
}

test('all seven dialogs return keyboard focus after Escape and button dismissal', async (t) => {
  const page = await openFixture(t);
  const buttons = page.locator('#root > button');
  assert.equal(await buttons.count(), 7);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const dark of [false, true]) {
      await page.evaluate(enabled => document.documentElement.classList.toggle('dark', enabled), dark);
      for (const opener of await buttons.all()) {
        for (const method of ['Escape', 'button']) {
          await opener.focus();
          await page.keyboard.press('Enter');
          const dialog = page.locator('dialog[open]');
          await dialog.waitFor();
          await page.keyboard.press('Tab');
          assert.equal(await dialog.evaluate(d => d.contains(document.activeElement)), true);
          if (method === 'Escape') await page.keyboard.press('Escape');
          else await dialog.getByRole('button', { name: /^Close/i }).first().click();
          await dialog.waitFor({ state: 'detached' });
          await page.waitForFunction(el => document.activeElement === el, await opener.elementHandle());
        }
      }
    }
  }
});

test('an in-flight paper confirmation cannot be dismissed via X, Escape or backdrop', async (t) => {
  const page = await openFixture(t);
  await page.getByLabel('Updating').check();
  await page.getByRole('button', { name: 'Open 5' }).click();
  const dialog = page.locator('dialog[open]');
  const close = dialog.getByRole('button', { name: 'Close confirmation' });
  await close.waitFor();
  assert.equal(await close.isDisabled(), true);
  await close.evaluate(button => button.click());
  await page.keyboard.press('Escape');
  await page.mouse.click(2, 2);
  assert.equal(await dialog.count(), 1);
});

test('comparison waits for the agent registry and recovers on refresh without guessing models', async (t) => {
  const page = await openFixture(t);
  let offline = true;
  await page.route('**/agent/models', route => route.fulfill({
    json: {
      source: offline ? 'fallback' : 'agent',
      providers: [{
        id: 'openai', name: 'OpenAI', is_configured: true, default_fast: 'custom-fast',
        models: [{ id: 'custom-fast', name: 'custom-fast', tier: 'fast' }],
      }],
    },
  }));
  await page.getByRole('button', { name: 'Open 4' }).click();
  await page.getByText(/Could not load models/).waitFor();
  const compare = page.getByRole('button', { name: 'Compare Theses' });
  assert.equal(await compare.isDisabled(), true);
  offline = false;
  await page.getByRole('button', { name: 'Refresh models' }).click();
  await page.getByRole('checkbox', { name: /custom-fast/ }).waitFor();
  assert.equal(await compare.isEnabled(), true);
});
