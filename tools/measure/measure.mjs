/* 実ブラウザで開いて測る。読むだけでは分からないことを、実際に押して確かめる。
 *
 *   node tools/measure/measure.mjs            … このリポジトリを測る
 *   node tools/measure/measure.mjs --json out.json
 *
 * playwright-core は入れていない（CI では走らせない）。手元で測るときだけ:
 *   npm i --no-save playwright-core
 * ブラウザは環境にあるものを使う。PLAYWRIGHT_CHROMIUM で場所を指定できる。
 */
import { readFileSync, writeFileSync, cpSync, mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
/* 画面の中の実測（コントラスト・タップ領域・横スクロール）は、艦隊で共通の scanPage に任せる。
 * 以前はここに scan.js を置いていた。測るものは同じなのに、リポジトリごとに手書きした道具が
 * 細かいところで別の答えを出していた（よそでは色をアルファで 2 度割り、半透明の地を明るく読んで
 * いた）。正本は 1 本にして、ここでは結果をこれまでの報告の形に写すだけにする。
 * ⚠️ 正本の写しなので、ここからは直さない。直すときはポータルの standards/ を直して配る。 */
import { scanPage } from '../../.claude/skills/giga-measure/scripts/inpage.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
/* タップ領域の下限。quality.config.json に measure.tapMinPx があればそれに従う
 * （共通の道具 measure-ui.mjs と同じ読み方。2 つの道具で基準がずれないように）。無ければ 44px のまま */
const tapMinFromConfig = Number(JSON.parse(readFileSync(join(ROOT, 'quality.config.json'), 'utf8')).measure?.tapMinPx);
const TAP_MIN_PX = tapMinFromConfig > 0 ? tapMinFromConfig : 44;
const PORT = Number(process.env.MEASURE_PORT || 8181);
const BASE = `http://127.0.0.1:${PORT}/`;

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright-core'));
} catch {
  console.error('playwright-core が見つからない。`npm i --no-save playwright-core` を実行すること。');
  process.exit(1);
}

const findChromium = () => {
  if (process.env.PLAYWRIGHT_CHROMIUM) return process.env.PLAYWRIGHT_CHROMIUM;
  const base = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (base && existsSync(base)) {
    // 中のフォルダの名前は版によって違う（いまは chrome-linux64、前は chrome-linux）。
    // 名前を 1 つに決め打ちしていたので、版が上がってから在りもしない場所を指していた
    const dirs = readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
    for (const dir of dirs) {
      for (const sub of ['chrome-linux64', 'chrome-linux']) {
        const p = join(base, dir, sub, 'chrome');
        if (existsSync(p)) return p;
      }
    }
  }
  return undefined; // playwright-core の既定に任せる
};

const VIEWPORTS = [
  { name: 'Chromebook 1366x768', width: 1366, height: 768 },
  { name: 'iPad 810x1080', width: 810, height: 1080 },
  { name: 'iPhone SE 375x667', width: 375, height: 667 },
  { name: '最小 320x568', width: 320, height: 568 },
];

// 画面を歩く。開くだけでなく、押して開いたところまで測る。
const SCREENS = [
  { name: '初期表示', act: async () => {} },
  {
    name: '入力あり',
    act: async (page) => {
      await page.fill('input[name="title"]', 'ぼくの夏休み').catch(() => {});
      await page.fill('input[name="class"]', '三年二組').catch(() => {});
      await page.fill('input[name="name"]', 'やまだ たろう').catch(() => {});
      await page.fill('textarea[name="content"]', 'きのう、家族で海に行った。\n「およげるかな。」とお父さんが言った。とても楽しかった！').catch(() => {});
      await page.waitForTimeout(300);
    },
  },
  {
    name: 'プレビュー',
    act: async (page) => {
      await page.fill('textarea[name="content"]', 'きのう、家族で海に行った。\n「およげるかな。」とお父さんが言った。').catch(() => {});
      await page.click('button:has-text("をみる")').catch(() => {});
      await page.waitForTimeout(500);
    },
  },
  {
    name: '設定モーダル',
    act: async (page) => {
      await page.click('button[aria-label="設定をひらく"], button[title="設定"]').catch(() => {});
      await page.waitForTimeout(400);
    },
  },
];

/* ⚠️ 前回の測定が途中で落ちてサーバーが残っていると、こちらの起動が黙って失敗し、
 *    ブラウザは「前回の測定用ディレクトリ」を見にいく。直したはずの CSS が
 *    直っていないように見え、原因が分からなくなる。使う前に必ず塞がっていないか見る。 */
const assertPortFree = () => new Promise((resolve, reject) => {
  const probe = createServer();
  probe.once('error', (err) => reject(new Error(
    `ポート ${PORT} が使われている（${err.code}）。前回の測定のサーバーが残っている可能性がある。`
    + ' `pkill -f tools/measure/serve.mjs` してから、もう一度走らせること。',
  )));
  probe.once('listening', () => probe.close(() => resolve()));
  probe.listen(PORT, '127.0.0.1');
});

/* 配っていないもの（測る複製に写さない）。ここに無いものは、足せば何もしなくても写る */
const NOT_SERVED = new Set(['.git', '.github', '.claude', '.agents', 'node_modules', 'docs', 'src', 'tests', 'tools', 'scripts']);

const serveDir = (dir) => spawn(process.execPath, [join(HERE, 'serve.mjs'), dir, String(PORT)], { stdio: 'ignore' });

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const main = async () => {
  await assertPortFree();
  // sw.js を書き換えて更新の挙動を測るため、リポジトリの複製を配る
  const work = mkdtempSync(join(tmpdir(), 'genko-measure-'));
  // 配っているものは丸ごと写し、配らないものだけを外す。写すものを名前で並べていたときは、
  // あとから足した fonts.css・fonts/・web/giga-app-links.js が抜けて、測るたびに 404 が
  // 40 件出て落ちていた（本番では読めているのに、測る側だけが壊れて見える）
  cpSync(ROOT, work, {
    recursive: true,
    filter: (src) => {
      const top = relative(ROOT, src).split(sep)[0];
      return !top || !NOT_SERVED.has(top);
    },
  });
  const server = serveDir(work);
  await wait(600);

  const executablePath = findChromium();
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  const report = {
    url: BASE,
    consoleErrors: [], pageErrors: [], cspViolations: [], failedRequests: [],
    screens: [], pwa: {},
  };

  const attach = (page, where) => {
    page.on('console', (m) => {
      const t = m.text();
      if (/Content Security Policy|Refused to (load|execute|apply)/i.test(t)) report.cspViolations.push(`[${where}] ${t}`);
      else if (m.type() === 'error') report.consoleErrors.push(`[${where}] ${t}`);
    });
    page.on('pageerror', (e) => report.pageErrors.push(`[${where}] ${e.message}`));
    page.on('requestfailed', (r) => {
      // Google Fonts は学校のフィルタリングと同じ状態を再現するため、届かなくてよい
      if (/fonts\.(googleapis|gstatic)\.com/.test(r.url())) return;
      report.failedRequests.push(`[${where}] ${r.url()} :: ${r.failure()?.errorText}`);
    });
  };

  // ── 表示（コントラスト・タップ・横スクロール） ────────────────────
  for (const vp of VIEWPORTS) {
    for (const screen of SCREENS) {
      const where = `${vp.name}/${screen.name}`;
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: 2 });
      const page = await ctx.newPage();
      attach(page, where);
      await page.goto(BASE, { waitUntil: 'load' }).catch((e) => report.pageErrors.push(`goto ${where}: ${e.message}`));
      await page.waitForTimeout(900);
      await screen.act(page);
      // CSP が効いているので addScriptTag（DOM に <script> を挿す）は弾かれる。
      // 検査そのものは CDP 経由で流し込む（page.evaluate に関数を渡すと、そうなる）。
      const scan = await page.evaluate(scanPage, { tapMinPx: TAP_MIN_PX });
      const rendered = await page.evaluate(() => document.querySelectorAll('#root *').length);
      /* scanPage はプレースホルダも文字として測り、同じ contrast に入れて返す。この道具は
         「案内文」を別の欄で報告してきたので、いま見えているプレースホルダの文言で分けなおす */
      const shownPlaceholders = new Set(await page.evaluate(() => [...document.querySelectorAll('input[placeholder], textarea[placeholder]')]
        .filter((el) => el.matches(':placeholder-shown'))
        .map((el) => el.getAttribute('placeholder').replace(/\s+/g, ' ').trim().slice(0, 40))));
      const isPlaceholder = (c) => /^(input|textarea)(?![\w-])/.test(c.selector.split(' > ').pop()) && shownPlaceholders.has(c.text);
      const toRow = (c) => ({
        text: c.text, path: c.selector, color: c.color, bg: c.background,
        fontSize: c.fontSizePx, bold: c.bold, large: c.required === 3, ratio: c.ratio, need: c.required,
      });
      report.screens.push({
        viewport: vp.name, screen: screen.name, rendered,
        contrast: scan.contrast.filter((c) => !isPlaceholder(c)).map(toRow),
        placeholders: scan.contrast.filter(isPlaceholder).map(toRow),
        taps: scan.taps.map((t) => ({ path: t.selector, label: t.label, w: t.width, h: t.height })),
        overflow: {
          scrollWidth: scan.overflow.scrollWidth,
          clientWidth: scan.overflow.clientWidth,
          offenders: scan.overflow.offenders.map((o) => ({ path: o.selector, right: o.right })),
        },
        // 何も見ていないのに 0 件、を見分けるための数。地が絵の文字は色の比で判定できず、ここに数える
        checked: scan.checked,
        imageBackgrounds: scan.skipped.imageBackgrounds,
      });
      await ctx.close();
    }
  }

  // ── PWA の挙動（§7-5） ─────────────────────────────────────────────
  {
    const ctx = await browser.newContext({ viewport: { width: 1366, height: 768 } });
    const page = await ctx.newPage();
    attach(page, 'PWA');

    // (1) まっさらな状態で1回開き、画面遷移の回数を数える。1回なら正常、2回なら勝手にリロードしている
    let navigations = 0;
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) navigations += 1; });
    await page.goto(BASE, { waitUntil: 'load' });
    await page.waitForTimeout(3000);
    report.pwa.firstVisitNavigations = navigations;

    // (2) Service Worker が実際に登録されているか（sw.js を読んでも分からない）
    report.pwa.registered = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      return !!(reg && (reg.active || reg.installing || reg.waiting));
    });
    report.pwa.controlled = await page.evaluate(() => !!navigator.serviceWorker.controller);
    report.pwa.caches = await page.evaluate(() => caches.keys());

    // (3) 他アプリのキャッシュを巻き添えにしないか
    await page.evaluate(async () => {
      const c = await caches.open('other-app-static-v1');
      await c.put('/other-app-marker', new Response('別アプリの控え'));
    });

    /* (4) 版を上げる → 3秒放置して waiting のままか（押すまで切り替わらない）
     *
     * ⚠️ 版の文字列を決め打ちしない。以前は 'v2' を 'v3' に置きかえていたが、版を
     *    build-sw.mjs が中身から決めるようになって（'v1e5b5a99' など）から一度も当たらず、
     *    sw.js が変わらないので更新そのものが起きていなかった。「押すまで切り替わらない」を
     *    確かめたつもりで、何も確かめていなかった。いま入っている版を読み、それを変える。
     *    読めなければ、検査が空振りしているので止める。 */
    const swPath = join(work, 'sw.js');
    const swSrc = readFileSync(swPath, 'utf8');
    const VERSION_RE = /const APP_VERSION = '([^']*)'/;
    const oldVersion = (swSrc.match(VERSION_RE) || [])[1];
    if (!oldVersion) throw new Error('sw.js に APP_VERSION が見つからない。版を上げる検査が空振りする');
    const newVersion = `${oldVersion}-next`;
    writeFileSync(swPath, swSrc.replace(VERSION_RE, `const APP_VERSION = '${newVersion}'`));
    report.pwa.versionBump = `${oldVersion} → ${newVersion}`;
    await page.reload({ waitUntil: 'load' });
    await page.waitForTimeout(1200);
    await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); if (r) await r.update(); });
    // 新しい版が待機に入るまで待つ（入るのに数秒かかることがある）
    const isWaiting = () => page.evaluate(async () => {
      const r = await navigator.serviceWorker.getRegistration();
      return !!(r && r.waiting);
    });
    for (let i = 0; i < 30 && !(await isWaiting()); i++) await wait(500);
    // 待機に入ってから、さらに3秒放置しても待機のままか。
    // ここが本題。勝手に切り替わると、書きかけの作文が消える。
    await page.waitForTimeout(3000);
    report.pwa.waitingAfter3s = await isWaiting();
    report.pwa.updateBannerVisible = await page.locator('text=あたらしい ばんが あります').isVisible().catch(() => false);
    report.pwa.cachesBeforeApply = await page.evaluate(() => caches.keys());

    // (5) 押したら切り替わるか
    if (report.pwa.updateBannerVisible) {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'load', timeout: 15000 }).catch(() => {}),
        page.click('button:has-text("さいしんに する")'),
      ]);
      await page.waitForTimeout(2500);
    }
    report.pwa.cachesAfterApply = await page.evaluate(() => caches.keys());
    report.pwa.otherAppCacheSurvived = report.pwa.cachesAfterApply.includes('other-app-static-v1');
    /* 古い版の控えが「あった」うえで「消えた」ときだけ ✅ にする。以前は名前を 'v2' と決め打ちして
       いて、そもそも無い控えを探していたので、何が起きても ✅ になっていた */
    const oldCache = `genko-lite-static-${oldVersion}`;
    report.pwa.oldCacheRemoved = report.pwa.cachesBeforeApply.includes(oldCache) && !report.pwa.cachesAfterApply.includes(oldCache);

    /* (6) 圏外で起動するか
     *
     * ⚠️ context.setOffline(true) だけでは足りない。
     *    Service Worker 自身の fetch はこれを素通りしてサーバーへ届いてしまい、
     *    「キャッシュから出た」ように見えて実際はネットワークから出ている。
     *    実測でも、控えを消したのに本体が表示され、offline.html が出なかった。
     *    サーバーそのものを止めるのが、本当の圏外である。 */
    server.kill();
    await wait(500);
    await ctx.setOffline(true);
    await page.goto(BASE, { waitUntil: 'load' }).catch(() => {});
    await page.waitForTimeout(1200);
    report.pwa.worksOffline = await page.evaluate(() => !!document.querySelector('textarea[name="content"]'));

    // (7) 本体の控えが無ければ offline.html が出るか
    await page.evaluate(async () => {
      for (const key of await caches.keys()) {
        const c = await caches.open(key);
        for (const req of await c.keys()) {
          if (/index\.html$|\/$/.test(new URL(req.url).pathname)) await c.delete(req);
        }
      }
    });
    await page.goto(`${BASE}?offline-test`, { waitUntil: 'load' }).catch(() => {});
    await page.waitForTimeout(800);
    report.pwa.offlineFallbackShown = await page.evaluate(() => /つながっていません/.test(document.body.textContent || ''));
    await ctx.close();
  }

  await browser.close();
  server.kill();   // 圏外の測定で止めているが、途中で抜けた場合に備えて念のため
  process.on('exit', () => { try { server.kill(); } catch { /* すでに終わっている */ } });
  rmSync(work, { recursive: true, force: true });

  const jsonIdx = process.argv.indexOf('--json');
  const out = JSON.stringify(report, null, 2);
  if (jsonIdx >= 0 && process.argv[jsonIdx + 1]) writeFileSync(process.argv[jsonIdx + 1], out);

  // ── まとめ ────────────────────────────────────────────────────────
  const uniq = (key) => {
    const m = new Map();
    for (const s of report.screens) for (const c of s[key]) m.set(`${c.path}|${c.text}`, c);
    return [...m.values()];
  };
  const contrast = uniq('contrast');
  const placeholders = uniq('placeholders');
  const taps = (() => {
    const m = new Map();
    for (const s of report.screens) for (const c of s.taps) m.set(`${c.path}|${c.label}`, c);
    return [...m.values()];
  })();
  const overflow = report.screens.filter((s) => s.overflow.scrollWidth > s.overflow.clientWidth + 1);

  console.log('=== 表示 ===');
  console.log(`コントラスト基準未満 : ${contrast.length} 件`);
  for (const c of contrast) console.log(`   ${c.ratio} (要 ${c.need}) ${c.color} on ${c.bg} 「${c.text}」`);
  console.log(`案内文（プレースホルダ）: ${placeholders.length} 件`);
  for (const c of placeholders) console.log(`   ${c.ratio} (要 ${c.need}) ${c.color} on ${c.bg} 「${c.text}」`);
  console.log(`タップ${TAP_MIN_PX}px未満       : ${taps.length} 件`);
  for (const t of taps) console.log(`   ${t.w}x${t.h} 「${t.label}」 ${t.path.split(' > ').pop()}`);
  console.log(`横スクロール発生     : ${overflow.length} 件`);
  const imageBackgrounds = report.screens.reduce((n, s) => n + s.imageBackgrounds, 0);
  if (imageBackgrounds) console.log(`（地が絵の文字 ${imageBackgrounds} か所は、色の比では判定していない。画面写真で見ること）`);
  console.log(`JS エラー            : ${report.pageErrors.length} 件`);
  for (const e of report.pageErrors) console.log(`   ${e}`);
  console.log(`コンソールエラー     : ${report.consoleErrors.length} 件`);
  for (const e of report.consoleErrors) console.log(`   ${e}`);
  console.log(`CSP 違反             : ${report.cspViolations.length} 件`);
  for (const e of report.cspViolations) console.log(`   ${e}`);
  console.log(`読み込み失敗         : ${report.failedRequests.length} 件（Google Fonts は除外）`);
  for (const e of report.failedRequests) console.log(`   ${e}`);

  console.log('\n=== PWA ===');
  const yn = (v) => (v ? '✅' : '❌');
  console.log(`初回訪問の画面遷移       : ${report.pwa.firstVisitNavigations} 回 ${report.pwa.firstVisitNavigations === 1 ? '✅' : '❌ 勝手にリロードしている'}`);
  console.log(`Service Worker の登録    : ${yn(report.pwa.registered)}`);
  console.log(`版を上げて更新を起こした : ${report.pwa.versionBump}`);
  console.log(`3秒放置で waiting のまま : ${yn(report.pwa.waitingAfter3s)}（押すまで切り替わらない）`);
  console.log(`更新の案内が出た         : ${yn(report.pwa.updateBannerVisible)}`);
  console.log(`押したら古い版が消えた   : ${yn(report.pwa.oldCacheRemoved)}`);
  console.log(`他アプリのキャッシュ残存 : ${yn(report.pwa.otherAppCacheSurvived)}`);
  console.log(`圏外で起動する           : ${yn(report.pwa.worksOffline)}`);
  console.log(`offline.html が出る      : ${yn(report.pwa.offlineFallbackShown)}`);
  console.log(`キャッシュ一覧           : ${report.pwa.cachesAfterApply.join(', ')}`);

  const failed = contrast.length || placeholders.length || taps.length || overflow.length
    || report.pageErrors.length || report.cspViolations.length || report.failedRequests.length
    || report.pwa.firstVisitNavigations !== 1 || !report.pwa.registered || !report.pwa.waitingAfter3s
    || !report.pwa.otherAppCacheSurvived || !report.pwa.worksOffline || !report.pwa.offlineFallbackShown;
  process.exit(failed ? 1 : 0);
};

main();
