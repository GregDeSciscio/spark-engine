#!/usr/bin/env node
/** Exercise the actual input path and fail on GPU pipeline validation errors. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { launchBrowser } from '../../../tools/capture/capture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const captures = path.join(root, 'captures', 'upgrade');
await mkdir(captures, { recursive: true });
const server = await createServer({
  root,
  configFile: path.join(root, 'vite.config.ts'),
  logLevel: 'error',
  server: { port: 5399, strictPort: false, host: '127.0.0.1', hmr: false, watch: null },
});
await server.listen();
let browser;
try {
  browser = await launchBrowser(false);
  const context = await browser.newContext({ viewport: { width: 1360, height: 768 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (['warning', 'error'].includes(m.type())) errors.push(m.text());
  });
  await page.goto(server.resolvedUrls.local[0] + '?materials=1&overlay=0&fixedclock=60&seed=11');
  await page.waitForFunction(() => window.__spark?.ready || window.__spark?.error, null, { timeout: 120000 });
  await page.evaluate(() => {
    const s = window.__spark;
    if (s.error) throw Error(s.error);
    s.engine.stop();
    s.stepFrames(5);
  });
  const step = (n) => page.evaluate((frames) => window.__spark.stepFrames(frames), n);
  const press = async (key) => {
    await page.keyboard.down(key);
    await step(1);
    await page.keyboard.up(key);
    await step(1);
  };
  const shot = (name) => page.screenshot({ path: path.join(captures, name + '.png') });
  const sample = () => page.evaluate(() => {
    const { engine, game } = window.__spark;
    return { ...game.stats().effects, vfx: engine.vfx.stats() };
  });
  const clean = await sample();
  assert.ok(clean.vfx.available, 'The materials check requires WebGPU');
  assert.equal(clean.marks, 0);
  for (let i = 0; i < 4; i++) {
    await press('KeyB');
    await step(2);
  }
  await step(18);
  const bent = await sample();
  assert.ok(bent.bentCells > 1 && bent.marks > 0 && bent.chipBursts === 4);
  assert.ok(bent.vfx.dispatches > clean.vfx.dispatches && bent.vfx.live > 0);
  await shot('steel-bend');
  await press('KeyL');
  await step(5);
  await shot('steel-light');
  await press('KeyT');
  await step(41);
  const impact = await sample();
  assert.ok(impact.dustVolumes > 0 && impact.chipBursts > bent.chipBursts);
  await shot('dust-light');
  await step(295);
  const settled = await sample();
  assert.equal(settled.dustVolumes, 0);
  assert.ok(settled.marks > 0 && settled.bentCells > 0);
  await shot('final-settled');
  assert.deepEqual(errors, []);
  console.log({ bent, impact, settled });
} finally {
  await browser?.close();
  await server.close();
}
