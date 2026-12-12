import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { randomBytes } from 'node:crypto';
import { createFleet } from '../platform/fleet.mjs';
import { serveFleet } from '../platform/server.mjs';
import { exampleSite } from '../platform/example-site.mjs';
import { supervise } from '../platform/supervise.mjs';
import { readFile } from 'node:fs/promises';

const key = () => randomBytes(32).toString('hex');
test(
  'console runs a real script, controls the same browser, and manages the fleet',
  {
    timeout: 110_000,
    skip: Number(process.versions.node.split('.')[0]) < 24,
  },
  async (t) => {
    const web = await exampleSite(0);
    t.after(() => web.close());
    const token = key();
    const agentToken = key();
    const tenant = 'workshop';
    const descriptor = {
      name: 'local-a',
      tenant,
      region: 'local',
      token: key(),
      origins: [web.origin],
      code: true,
    };
    const handle = await supervise(descriptor);
    t.after(() => handle.close());
    const fleet = createFleet({ workers: [{ ...descriptor, url: handle.url }] });
    await fleet.start();
    const http = await serveFleet(fleet, {
      port: 0,
      demo: true,
      identities: [
        { token, tenant, role: 'operator' },
        { token: agentToken, tenant, role: 'agent' },
      ],
    });
    t.after(() => http.close());
    const state = http.url + '/api/state';
    assert.equal((await fetch(state)).status, 401);
    assert.equal(
      (await fetch(state, { headers: { origin: 'https://example.com', authorization: 'Bearer ' + token } }))
        .status,
      403,
    );
    const r = await fetch(http.url + '/v1/render', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + agentToken },
      body: JSON.stringify({ url: web.origin }),
    });
    assert.equal((await r.json()).title, 'Order review');
    const browser = await chromium.launch({ chromiumSandbox: true });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1350, height: 960 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    const button = (name) => page.getByRole('button', { name, exact: true });
    const shot = async (name) => {
      if (process.env.CAPTURE_DIR)
        await page.screenshot({ path: process.env.CAPTURE_DIR + '/' + name + '.png', fullPage: true });
    };
    await page.goto(http.url);
    await page.getByLabel('Access token').fill(token);
    await button('Connect').click();
    const editor = page.getByLabel('Program', { exact: true });
    const program = (await readFile('examples/orders.js', 'utf8')).replace(
      'http://127.0.0.1:7332',
      web.origin,
    );
    await editor.fill(program);
    await button('Run code').click();
    await page
      .getByText(/Total \$935/)
      .first()
      .waitFor();
    const output = JSON.parse(await page.locator('pre').first().innerText());
    assert.deepEqual(
      output.checks.map((c) => c.correct),
      [true, true, true],
    );
    await shot('console');
    await page
      .getByText(/View timings/)
      .first()
      .click();
    await page.getByText('1. browser.open').waitFor();
    await page.setViewportSize({ width: 390, height: 840 });
    await shot('mobile');
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.setViewportSize({ width: 1350, height: 960 });
    await button('Browsers').click();
    await page.getByLabel('Starting URL').fill(web.origin);
    await button('Open browser').click();
    await page.getByAltText('Current browser viewport').waitFor();
    await button('Take control').click();
    await button('Return to agent').waitFor();
    await shot('human');
    await button('Return to agent').click();
    await page.getByText('Run on this page').waitFor();
    await page
      .getByLabel('Program', { exact: true })
      .last()
      .fill('return await tools.browser.text({selector:"h1"});');
    await button('Run code').click();
    await page.locator('pre:visible,[role=alert]:visible').first().waitFor();
    assert.match(await page.locator('main').innerText(), /"Order review"/);
    await button('End browser').click();
    await page.getByText('No live browsers').waitFor();
    await button('Workers').click();
    await button('Drain').click();
    await button('Resume').click();
    await button('History').click();
    await page.getByLabel('Filter requests').fill('session-code');
    await page.getByText('session-code', { exact: true }).waitFor();
    await button('Disconnect').click();
    await button('Connect').waitFor();
    assert.deepEqual(errors, []);
  },
);
