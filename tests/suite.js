/* Suite checks for WattOdds: a LossStack project opens in WattOdds with the same P50, and an upstream change
   is offered with Apply and followed. Usage:
     node tests/suite.js <home-page checkout> <loss-stack checkout>
   The hub is served from the home-page checkout (answered for coderenewables.com URLs, so every page shares it). */
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const assert = require('assert');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const home = path.resolve(process.argv[2] || '');
const lsDir = path.resolve(process.argv[3] || '');
const root = path.resolve(__dirname, '..');
if (!fs.existsSync(path.join(home, 'suite/v1/hub.html')) || !fs.existsSync(path.join(lsDir, 'engine.js'))) {
  console.error('usage: node tests/suite.js <home-page checkout> <loss-stack checkout>');
  process.exit(2);
}
const HUB = 'https://coderenewables.com/suite/v1/hub.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));
function waitUp(url) {
  return new Promise((resolve, reject) => {
    const attempt = n => http.get(url, res => { res.resume(); resolve(); }).on('error', () => {
      if (n <= 0) return reject(new Error('server did not start: ' + url));
      setTimeout(() => attempt(n - 1), 100);
    });
    attempt(50);
  });
}
async function until(fn, ms = 10000) {
  const t0 = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch (e) { /* keep waiting */ }
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await sleep(100);
  }
}

// LossStack's own engine makes the project, so the test checks WattOdds against LossStack directly.
const LS = require(path.join(lsDir, 'engine.js'));
const W = require(path.join(lsDir, 'wattodds-items.js'));
function lossProject(gross) {
  const s = LS.defaultState(W, 'wind');
  if (gross) s.wind.grossGWh = gross;
  const r = LS.compute(W, s);
  return {
    state: s,
    summary: { grossGWh: r.gross, net1GWh: r.net1, netNoStore1GWh: r.netNoStore1, netNGWh: r.netN, lossPct1: r.lossPct1, sigma1: r.sigma1, sigmaN: r.sigmaN, years: s.years, capacityMW: r.capacityMW },
    wattoddsProject: LS.toWattOdds(W, s, r),
    appliedFrom: {}
  };
}

(async () => {
  const servers = [spawn('python3', ['-m', 'http.server', '8101', '--directory', home], { stdio: 'ignore' }),
    spawn('python3', ['-m', 'http.server', '8102', '--directory', root], { stdio: 'ignore' })];
  let passed = 0, failed = 0;
  const check = async (name, fn) => {
    try { await fn(); passed++; console.log('ok   ' + name); }
    catch (e) { failed++; console.log('FAIL ' + name + ': ' + e.message); }
  };
  let browser;
  try {
    await waitUp('http://localhost:8101/suite/v1/hub.html');
    await waitUp('http://localhost:8102/dist/wind-energy-uncertainty.html');
    browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    // every suite URL is answered from the home-page checkout, so all pages share one hub
    await ctx.route(/^https:\/\/coderenewables\.com\/suite\/v1\//, route => {
      const file = path.join(home, new URL(route.request().url()).pathname);
      route.fulfill({ status: 200, contentType: file.endsWith('.js') ? 'application/javascript' : 'text/html', body: fs.readFileSync(file) });
    });
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, r => r.fulfill({ status: 200, body: '' }));

    // a LossStack stand-in creates the project and writes the lossstack section
    const ls = await ctx.newPage();
    await ls.goto('http://localhost:8101/tests/fixtures/page.html?tool=lossstack&hub=' + encodeURIComponent(HUB));
    await until(() => ls.evaluate(async () => (await CRSuite.ready).mode === 'shared'));
    const id = await ls.evaluate(async (proj) => {
      const p = await CRSuite.create({ name: 'Suite test wind', tech: 'wind' });
      await CRSuite.write('lossstack', proj);
      return p.id;
    }, lossProject());
    const lsSection = await ls.evaluate(() => CRSuite.current()).then(p => p.sections.lossstack.value);
    await ls.close();

    // WattOdds opens the project
    const wo = await ctx.newPage();
    const errors = [];
    wo.on('pageerror', e => errors.push(e.message));
    wo.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await wo.goto(`http://localhost:8102/dist/wind-energy-uncertainty.html?project=${id}`);
    await until(() => wo.evaluate(async () => (await CRSuite.ready).mode === 'shared'));
    const wattP50 = await until(async () => {
      const p = await wo.evaluate(() => CRSuite.current());
      return p && p.sections.wattodds ? p : null;
    });

    await check('WattOdds writes its section with the LossStack year-1 P50', async () => {
      const got = wattP50.sections.wattodds.value.summary.p50GWh;
      const want = lsSection.summary.netNoStore1GWh;
      assert.ok(Math.abs(got - want) < 1e-6, `P50 ${got} vs LossStack ${want}`);
    });
    await check('the wake loss item comes across unchanged', async () => {
      const got = wattP50.sections.wattodds.value.project.items.wake_int;
      const want = lsSection.wattoddsProject.items.wake_int;
      for (const k of Object.keys(want)) assert.deepStrictEqual(got[k], want[k], 'wake_int.' + k);
    });
    await check('the project bar shows WattOdds as the current tool, with LossStack and WindNudge before it', async () => {
      const chips = await wo.$$eval('.crs-pipe li', li => li.map(x => x.textContent.trim()));
      assert.ok(chips[0].startsWith('WindNudge') && chips[1].startsWith('LossStack') && chips[2].startsWith('WattOdds'), chips.join(' | '));
      assert.strictEqual(await wo.$eval('.crs-chip[aria-current]', e => e.textContent.trim().startsWith('WattOdds')), true);
    });

    // LossStack changes gross energy: WattOdds offers the change, Apply follows it
    const ls2 = await ctx.newPage();
    await ls2.goto('http://localhost:8101/tests/fixtures/page.html?tool=lossstack&hub=' + encodeURIComponent(HUB));
    await until(() => ls2.evaluate(async () => (await CRSuite.ready).mode === 'shared'));
    await ls2.evaluate(async ({ pid, proj }) => { await CRSuite.open(pid); await CRSuite.write('lossstack', proj); }, { pid: id, proj: lossProject(500) });
    const newP50 = LS.compute(W, (() => { const s = LS.defaultState(W, 'wind'); s.wind.grossGWh = 500; return s; })()).netNoStore1;
    await check('an upstream LossStack change is offered, and Apply moves the P50', async () => {
      await wo.waitForFunction(() => /LossStack has new losses/.test((document.querySelector('.crs-notice') || {}).textContent || ''), null, { timeout: 8000 });
      await wo.click('.crs-notice button.crs-btn.primary');
      const p = await until(async () => {
        const c = await wo.evaluate(() => CRSuite.current());
        return c && Math.abs(c.sections.wattodds.value.summary.p50GWh - newP50) < 1e-6 ? c : null;
      }, 10000);
      assert.ok(p, 'P50 did not follow');
    });
    // LossStack gets the uncertainty files: the terms and the factor follow, and the report lists what has no evidence
    const fixture = f => JSON.parse(fs.readFileSync(path.join(lsDir, 'tests/fixtures', f), 'utf8'));
    const unc = ['energywakecalc-1.0.0.summary', 'uncertainty-gokaatru-mast-1', 'uncertainty-gokaatru-mast-2', 'uncertainty-windwhisper', 'uncertainty-energywakecalc'].reduce((s, f) => {
      const r = LS.fromJson(W, fixture(f + '.json'), s); assert.ok(!r.error, r.error); return r.state;
    }, LS.defaultState(W, 'wind'));
    const send = s => ls2.evaluate(v => CRSuite.write('lossstack', v), Object.assign(lossProject(), { state: s, wattoddsProject: LS.toWattOdds(W, s) }));
    const apply = async () => {
      await wo.waitForFunction(() => /LossStack has new losses/.test((document.querySelector('.crs-notice') || {}).textContent || ''), null, { timeout: 8000 });
      await wo.click('.crs-notice button.crs-btn.primary');
    };
    const mine = f => until(async () => { const c = await wo.evaluate(() => CRSuite.current()), p = c.sections.wattodds.value.project; return f(p) ? p : null; });
    await check('uncertainty files reach WattOdds through the shared project', async () => {
      await send(unc); await apply();
      const p = await mine(x => x.uncertainty);
      assert.strictEqual(p.energy.sens, 1.45);
      assert.strictEqual(p.items.mcp.entered.v, 2.02);
      assert.strictEqual(p.items.ref_consistency.mode, 'none');
      assert.strictEqual(p.devices.length, 1);
      assert.strictEqual(p.devices[0].items.cup_op.entered.v, 1.2);
    });
    await check('the full report lists the items without evidence, with a line for the analyst', async () => {
      await wo.click('button[data-act="mode"][data-val="steps"]');
      await wo.click('.stage-btn[data-stage="results"]');
      const txt = await wo.$eval('#openItems', e => e.textContent);
      assert.ok(/Wind speed distribution/.test(txt) && /no method/.test(txt) && /Accepted by the analyst/.test(txt), txt);
      assert.ok(!/Long-term correction/.test(txt), 'a supported item is not listed');
      if (process.argv[4]) await (await wo.$('#openItems')).screenshot({ path: path.join(process.argv[4], 'open-items.png') });
    });
    await check('cards say where a value came from and what covers an item', async () => {
      await wo.click('.stage-btn[data-stage="historical"]');
      assert.ok(/Calculated, gokaatru 2026\.12\.4: months and r2, average of 2 masts/.test(await wo.$eval('#it-mcp', e => e.textContent)));
      assert.ok(/Already counted in/.test(await wo.$eval('#it-ref_consistency', e => e.textContent)));
      assert.ok(/No evidence yet/.test(await wo.$eval('#it-ws_dist', e => e.textContent)));
      if (process.argv[4]) await wo.screenshot({ path: path.join(process.argv[4], 'historical.png'), fullPage: true });
    });
    await check('WindWhisper\'s flow model error takes the distance the analyst chooses, and keeps it', async () => {
      const files = v => { const s = JSON.parse(JSON.stringify(unc)), f = s.uncertainty.find(x => JSON.stringify(x).includes('leave_one_mast_out_rms'));
        const t = (f.terms || f.data.terms).find(x => x.id === 'horiz_approp'); t.value = v; t.basis = 'assumed'; t.method = 'complexity_and_masts'; return LS.sanitize(W, s); };
      await send(files(4.8)); await apply(); await mine(x => x.items.horiz_approp.entered.v === 4.8);
      await wo.click('.stage-btn[data-stage="results"]');
      assert.ok(/Flow model suitability[^]*distance to the masts not confirmed/.test(await wo.$eval('#openItems', e => e.textContent)));
      await wo.click('.stage-btn[data-stage="horizontal"]');
      { const t = await wo.$eval('#distFactor', e => e.textContent); assert.ok(/4\.8 % .{1,3} 1\.25 for distance = 6\.0 %/.test(t), t); }
      await wo.selectOption('[data-path$="horiz_approp.inputs.fileDist"]', '10');
      await wo.waitForFunction(() => /4\.8 % .{1,3} 1\.50 for distance = 7\.2 %/.test(document.querySelector('#distFactor').textContent));
      if (process.argv[4]) await (await wo.$('#it-horiz_approp')).screenshot({ path: path.join(process.argv[4], 'distance.png') });
      await wo.click('.stage-btn[data-stage="results"]');
      assert.ok(!/not confirmed/.test(await wo.$eval('#openItems', e => e.textContent)));
      await send(files(3.9)); await apply();
      const p = await mine(x => x.items.horiz_approp.entered.v === 3.9);
      assert.strictEqual(p.items.horiz_approp.inputs.fileDist, '10');
    });
    await check('terms go back to the starting values when LossStack drops the files', async () => {
      await send(LS.sanitize(W, Object.assign({}, unc, { uncertainty: [] }))); await apply();
      const p = await mine(x => !x.uncertainty);
      assert.strictEqual(p.energy.sensMode, 'computed'); assert.strictEqual(p.items.mcp.mode, 'calc'); assert.ok(!p.items.mcp.evidence);
    });
    await check('WindNudge\'s factor does not replace the whole plant\'s, and takes over when that goes', async () => {
      await send(unc); await apply(); await mine(x => x.uncertainty);
      await ls2.evaluate(v => CRSuite.write('windnudge', v), { export: { tool: 'WindNudge', speed_to_aep_ratio: 1.7, base: { hub_speed_ms: 6.6 }, site: {}, turbine: {} } });
      await wo.waitForFunction(() => /WindNudge has new results/.test((document.querySelector('.crs-notice') || {}).textContent || ''), null, { timeout: 8000 });
      await wo.click('.crs-notice button.crs-btn.primary');
      let p = await mine(x => x.climate.meanWs === 6.6);
      assert.strictEqual(p.energy.sens, 1.45); assert.strictEqual(p.energy.sensFrom.tool, 'EnergyWakeCalc');
      await wo.click('.stage-btn[data-stage="conversion"]');
      assert.ok(/From EnergyWakeCalc 1\.0\.0: the whole plant, after wakes/.test(await wo.$eval('#factorFrom', e => e.textContent)));
      if (process.argv[4]) await wo.screenshot({ path: path.join(process.argv[4], 'factor.png') });
      await send(LS.sanitize(W, Object.assign({}, unc, { uncertainty: [] }))); await apply();
      p = await mine(x => !x.uncertainty);
      assert.strictEqual(p.energy.sens, 1.7); assert.strictEqual(p.energy.sensFrom.tool, 'WindNudge');
      assert.ok(/one turbine, without wakes/.test(await wo.$eval('#factorFrom', e => e.textContent)));
    });
    await ls2.close();

    await check('no page errors', async () => {
      assert.strictEqual(errors.length, 0, errors.join(' | '));
    });
    await wo.close();
    await ctx.close();
  } finally {
    if (browser) await browser.close();
    servers.forEach(s => s.kill());
  }
  console.log(`suite: ${passed} checks passed${failed ? `, ${failed} failed` : ''}`);
  if (failed) process.exitCode = 1;
})().catch(e => { console.error(e); process.exitCode = 1; });
