// Renders portfolio covers with headless Chrome:
//   A. a screenshot of the live site inside one shared browser-window frame
//   B. a typography-only cover, when there is no usable screenshot
// Each cover is rendered twice: "wide" (1200x630, small cards + Notion) and
// "tall" (1200x1160, for the near-square featured cards and the two-column phone layout).

const BACKGROUNDS = ['#E3D5C3', '#EADBC8', '#D9C9B8', '#E0D2C1'];
const SIZES = {
  wide: { width: 1200, height: 630 },
  tall: { width: 1200, height: 1160 }
};
const VIEWPORT = { width: 900, height: 700 };
const NARROW_VIEWPORT = { width: 640, height: 700 };
const BAR_HEIGHT = 48;
const FONT_LINK = '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Noto+Sans+TC:wght@400;500&family=Noto+Serif+TC:wght@400;500&display=block">';

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const backgroundFor = number => BACKGROUNDS[(number - 1) % BACKGROUNDS.length];

async function withBrowser(fn) {
  const puppeteer = require('puppeteer');
  const browser = await puppeteer.launch({ args: ['--no-sandbox', '--disable-setuid-sandbox'] });
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

// Runs in the page: true when what is on screen is only a sign-in form.
function looksLikeLogin() {
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  if (/^accounts\.google\./.test(location.hostname)) return true;
  if ([...document.querySelectorAll('input[type="password"]')].some(visible)) return true;
  const text = document.body.innerText.trim();
  const signIn = [...document.querySelectorAll('button, a, [role="button"]')]
    .some(el => visible(el) && /登入|登錄|log ?in|sign ?in/i.test(el.innerText || ''));
  return signIn && text.length < 300;
}

// Runs in the page: the box around the visible text, pictures and controls, i.e. the main block.
function findContentBox() {
  const box = { left: innerWidth, top: innerHeight, right: 0, bottom: 0 };
  const add = r => {
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return;
    if (r.width > innerWidth * 0.95 && r.height > innerHeight * 0.9) return; // page backgrounds
    box.left = Math.min(box.left, Math.max(0, r.left));
    box.top = Math.min(box.top, Math.max(0, r.top));
    box.right = Math.max(box.right, Math.min(innerWidth, r.right));
    box.bottom = Math.max(box.bottom, Math.min(innerHeight, r.bottom));
  };
  // Small floating buttons (music, back to top) are not part of the main block.
  const ignored = el => {
    for (let e = el; e; e = e.parentElement) {
      const style = getComputedStyle(e);
      if (style.visibility === 'hidden' || Number(style.opacity) < 0.1) return true;
      if (style.position === 'fixed' && e.offsetWidth < 100 && e.offsetHeight < 100) return true;
    }
    return false;
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.data.trim() || ignored(node.parentElement)) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    [...range.getClientRects()].forEach(add);
  }
  document.querySelectorAll('img, svg, input, button, [role="button"]').forEach(el => {
    if (!ignored(el)) add(el.getBoundingClientRect());
  });
  return box.right > box.left && box.bottom > box.top
    ? box
    : { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
}

// Zooms in on the main block: as wide as the block needs, in the shape of the window.
// A block taller than the window starts at its top and runs off the bottom edge.
function cropFor({ box, viewport }, aspect) {
  const pad = 44;
  const maxWidth = Math.min(viewport.width, viewport.height * aspect);
  const width = Math.min(maxWidth, Math.max(560, box.right - box.left + pad * 2));
  const height = width / aspect;
  const clamp = (v, max) => Math.max(0, Math.min(max, v));
  const boxHeight = box.bottom - box.top;
  const top = boxHeight + pad * 2 <= height ? box.top - (height - boxHeight) / 2 : box.top - pad;
  return {
    x: clamp((box.left + box.right - width) / 2, viewport.width - width),
    y: clamp(top, viewport.height - height),
    width
  };
}

// True when the image is (almost) one flat colour.
async function isBlank(browser, png) {
  const page = await browser.newPage();
  try {
    return await page.evaluate(async src => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = 160;
      canvas.height = 80;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, 160, 80);
      const { data } = ctx.getImageData(0, 0, 160, 80);
      const lum = [];
      for (let i = 0; i < data.length; i += 4) lum.push(0.3 * data[i] + 0.59 * data[i + 1] + 0.11 * data[i + 2]);
      const mean = lum.reduce((a, b) => a + b) / lum.length;
      const sd = Math.sqrt(lum.reduce((a, b) => a + (b - mean) ** 2, 0) / lum.length);
      return sd < 3;
    }, `data:image/png;base64,${png}`);
  } finally {
    await page.close();
  }
}

// Runs in each frame: true when a sizeable picture or video is on screen. Whether it shows a
// person can't be judged reliably here, so any such picture rules the screenshot out.
function hasLargePicture() {
  const large = el => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const width = Math.min(r.right, innerWidth) - Math.max(r.left, 0);
    const height = Math.min(r.bottom, innerHeight) - Math.max(r.top, 0);
    return width >= 100 && height >= 100 && style.visibility !== 'hidden' && Number(style.opacity) > 0.1;
  };
  const isSvg = src => /^data:image\/svg|\.svg(\?|#|$)/i.test(src);
  if ([...document.querySelectorAll('img')].some(i => !isSvg(i.currentSrc || i.src) && large(i))) return true;
  if ([...document.querySelectorAll('video')].some(large)) return true;
  return [...document.querySelectorAll('*')].some(el => {
    const urls = [...getComputedStyle(el).backgroundImage.matchAll(/url\("?(.*?)"?\)/g)].map(m => m[1]);
    return urls.some(u => !isSvg(u)) && large(el);
  });
}

async function showsPicture(page) {
  const found = await Promise.all(page.frames().map(f => f.evaluate(hasLargePicture).catch(() => false)));
  return found.some(Boolean);
}

async function takeShot(page, viewport) {
  const box = await page.evaluate(findContentBox);
  return { png: await page.screenshot({ type: 'png', encoding: 'base64' }), box, viewport };
}

// Returns { wide, tall } (each a 2x screenshot, its main block and its viewport) or { reason } when the site gives no usable picture.
async function captureSite(browser, url, picturesChecked) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ ...VIEWPORT, deviceScaleFactor: 2 });
    const response = await page.goto(url, { waitUntil: 'load', timeout: 30000 });
    if (response && response.status() >= 400) return { reason: `HTTP ${response.status()}` };
    // Sites that keep a connection open never go idle, so that wait is best effort.
    await page.waitForNetworkIdle({ idleTime: 800, timeout: 10000 }).catch(() => {});
    await page.evaluate(() => document.fonts.ready.then(() => {}));
    await new Promise(r => setTimeout(r, 8000)); // slow data and entrance animations

    if (await page.evaluate(looksLikeLogin)) return { reason: '只有登入畫面' };
    if (!picturesChecked && await showsPicture(page)) return { reason: '畫面裡有圖片，可能是人物照片' };
    const wide = await takeShot(page, VIEWPORT);
    if (await isBlank(browser, wide.png)) return { reason: '畫面空白' };

    // The tall window can't show a full-width layout without cutting its sides,
    // so let those sites switch to their narrow layout first.
    let tall = wide;
    if (wide.box.right - wide.box.left > NARROW_VIEWPORT.width) {
      await page.setViewport({ ...NARROW_VIEWPORT, deviceScaleFactor: 2 });
      await new Promise(r => setTimeout(r, 1500));
      if (!picturesChecked && await showsPicture(page)) return { reason: '畫面裡有圖片，可能是人物照片' };
      tall = await takeShot(page, NARROW_VIEWPORT);
    }
    return { wide, tall };
  } catch (err) {
    return { reason: err.message };
  } finally {
    await page.close();
  }
}

function framedHtml({ shot, number, size }) {
  const { width, height } = SIZES[size];
  const side = Math.round(width * 0.12);
  const top = Math.round(height * 0.12);
  const windowWidth = width - side * 2;
  const crop = cropFor(shot, windowWidth / (height - top - BAR_HEIGHT));
  const scale = windowWidth / crop.width;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { margin: 0; box-sizing: border-box; }
    body { width: ${width}px; height: ${height}px; background: ${backgroundFor(number)}; overflow: hidden; }
    .window { position: absolute; left: ${side}px; right: ${side}px; top: ${top}px; bottom: 0;
      display: flex; flex-direction: column; overflow: hidden; background: #FBF8F3;
      border-radius: 22px 22px 0 0; box-shadow: 0 20px 70px rgba(59,51,44,.34), 0 4px 16px rgba(59,51,44,.16); }
    .bar { flex: 0 0 ${BAR_HEIGHT}px; display: flex; align-items: center; gap: 11px; padding-left: 24px; }
    .bar i { width: 13px; height: 13px; border-radius: 50%; background: #D8CCBD; }
    .shot { flex: 1; position: relative; overflow: hidden; }
    img { position: absolute; width: ${shot.viewport.width * scale}px; left: ${-crop.x * scale}px; top: ${-crop.y * scale}px; }
  </style></head><body><div class="window"><div class="bar"><i></i><i></i><i></i></div>
  <div class="shot"><img src="data:image/png;base64,${shot.png}"></div></div></body></html>`;
}

function typeHtml({ name, tags, number, size }) {
  const { width, height } = SIZES[size];
  const tall = size === 'tall';
  return `<!DOCTYPE html><html lang="zh-TW"><head><meta charset="utf-8">${FONT_LINK}<style>
    * { margin: 0; box-sizing: border-box; }
    body { width: ${width}px; height: ${height}px; padding: ${tall ? 116 : 76}px 100px; background: ${backgroundFor(number)};
      color: #3B332C; display: flex; flex-direction: column; overflow: hidden; }
    .top { display: flex; justify-content: flex-end; font: 400 ${tall ? 42 : 36}px 'Noto Sans TC', sans-serif;
      color: #5C5147; letter-spacing: .04em; }
    .main { flex: 1; min-height: 0; display: flex; flex-direction: column; justify-content: center; }
    h1 { font: 500 112px/1.3 'Noto Serif TC', serif; text-wrap: balance; word-break: keep-all; overflow-wrap: anywhere; }
    /* Cards show covers at about 0.29x, so this is 48px long and 1px thick on the page. */
    hr { width: 165px; height: 4px; flex: none; border: 0; background: #B08D57; margin-top: 36px; }
  </style></head><body>
    <div class="top"><span>${escapeHtml((tags || [])[0] || '')}</span></div>
    <div class="main"><h1>${escapeHtml(name)}</h1><hr></div>
  </body></html>`;
}

async function renderHtml(browser, html, size) {
  const page = await browser.newPage();
  try {
    await page.setViewport(SIZES[size]);
    await page.setContent(html, { waitUntil: 'load', timeout: 30000 });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map(img => img.decode()));
      // Shrink long titles until they fit the space under the number.
      const h1 = document.querySelector('h1');
      const main = document.querySelector('.main');
      if (!h1) return;
      let px = 112;
      const tooBig = () => h1.offsetHeight + 40 > main.clientHeight || h1.scrollWidth > h1.clientWidth;
      while (px > 48 && tooBig()) h1.style.fontSize = `${px -= 4}px`;
    });
    return Buffer.from(await page.screenshot({ type: 'png' }));
  } finally {
    await page.close();
  }
}

// Returns { kind: 'A' | 'B', reason, wide, tall } where wide/tall are PNG buffers.
async function renderCover({ name, url, tags, number, picturesChecked }) {
  return withBrowser(async browser => {
    const site = url ? await captureSite(browser, url, picturesChecked) : { reason: '沒有網址' };
    const html = size => (site.wide
      ? framedHtml({ shot: site[size], number, size })
      : typeHtml({ name, tags, number, size }));
    return {
      kind: site.wide ? 'A' : 'B',
      reason: site.reason || null,
      wide: await renderHtml(browser, html('wide'), 'wide'),
      tall: await renderHtml(browser, html('tall'), 'tall')
    };
  });
}

module.exports = { renderCover };
