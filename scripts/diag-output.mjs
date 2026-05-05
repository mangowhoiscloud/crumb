import { chromium } from 'playwright';
import http from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { extname } from 'node:path';

const ROOT = '/Users/mango/.crumb/projects/596ee4eeb63e64ef/sessions/01KQVSE9PC8522CBHE2DYV991Y/artifacts/game';
const ENTRY = 'index.html';

const MIME = {'.html':'text/html','.js':'application/javascript','.mjs':'application/javascript','.css':'text/css','.json':'application/json','.webmanifest':'application/manifest+json','.png':'image/png','.svg':'image/svg+xml','.ico':'image/x-icon'};
const server = http.createServer((req, res) => {
  let p = decodeURI(req.url.split('?')[0]);
  if (p === '/') p = '/' + ENTRY;
  const fp = join(ROOT, p);
  if (!existsSync(fp) || !statSync(fp).isFile()) { res.statusCode=404; res.end(); return; }
  res.setHeader('content-type', MIME[extname(fp)] ?? 'application/octet-stream');
  res.end(readFileSync(fp));
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const url = `http://127.0.0.1:${port}/${ENTRY}`;
console.log(`[serve] ${url}`);

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({ viewport: { width: 414, height: 896 } });
const page = await ctx.newPage();
const consoleMsgs = [];
const pageErrors = [];
const reqs = [];
page.on('console', m => consoleMsgs.push({type:m.type(), text:m.text().slice(0,200)}));
page.on('pageerror', e => pageErrors.push(e.message.slice(0,300)));
page.on('response', r => reqs.push({status:r.status(), url:r.url().replace(`http://127.0.0.1:${port}`,''), type:r.headers()['content-type']?.slice(0,40)}));

try {
  await page.goto(url, { waitUntil: 'load', timeout: 10000 });
  await page.waitForTimeout(3500);
  const canvasInfo = await page.evaluate(() => {
    const c = document.querySelector('canvas');
    const phaser = typeof Phaser !== 'undefined';
    const games = ['game','__GAME__','phaserGame'].map(k => ({k, type: typeof window[k], booted: window[k]?.isBooted}));
    return { canvasFound: !!c, canvasW: c?.width, canvasH: c?.height, canvasClientH: c?.clientHeight, canvasClientW: c?.clientWidth, phaserDefined: phaser, gameGlobals: games };
  });
  await page.screenshot({ path: '/tmp/diag-output.png', fullPage: false });
  console.log('=== console messages (truncated) ===');
  console.log(JSON.stringify(consoleMsgs, null, 2));
  console.log('=== pageerror ===');
  console.log(JSON.stringify(pageErrors, null, 2));
  console.log('=== network requests (status / url / type) ===');
  console.log(reqs.map(r => `${r.status} ${r.url} ${r.type??''}`).join('\n'));
  console.log('=== canvas info ===');
  console.log(JSON.stringify(canvasInfo, null, 2));
  console.log('screenshot: /tmp/diag-output.png');
} catch (e) {
  console.error('[err]', e.message);
} finally {
  await browser.close();
  server.close();
}
