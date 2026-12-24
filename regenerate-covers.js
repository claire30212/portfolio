// Regenerates the covers of all public items, in two steps so they can be checked in between:
//   node regenerate-covers.js render <folder>    draws them to local files, changes nothing else
//   node regenerate-covers.js publish <folder>   uploads those files, then updates Supabase and Notion
//   node regenerate-covers.js restore <file>     puts back the cover_url values saved in a backup JSON
const fs = require('fs');
const path = require('path');
const { notion, supabase } = require('./notion-sync');
const { renderItemCover, uploadCover } = require('./cover-generator');

const CONCURRENCY = 5; // each render runs its own headless Chrome

async function forEachItem(items, fn) {
  const queue = [...items];
  let failed = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      try {
        await fn(item);
      } catch (err) {
        failed++;
        console.error(`❌ ${item.name}: ${err.message}`);
      }
    }
  }));
  if (failed) throw new Error(`${failed} 個作品失敗，已停止`);
}

async function saveCoverUrls(items, urls) {
  await forEachItem(items, async item => {
    const res = await supabase.from('portfolio_items').update({ cover_url: urls.get(item.id) }).eq('id', item.id);
    if (res.error) throw new Error(res.error.message);
  });
  console.log(`✅ 資料庫：${items.length}`);

  const linked = items.filter(i => i.notion_page_id);
  await forEachItem(linked, item => notion.pages.update({
    page_id: item.notion_page_id,
    cover: { external: { url: urls.get(item.id) } }
  }));
  console.log(`✅ Notion：${linked.length}`);
}

async function render(items, file) {
  await forEachItem(items, async item => {
    const cover = await renderItemCover(item);
    fs.writeFileSync(file(item, 'wide'), cover.wide);
    fs.writeFileSync(file(item, 'tall'), cover.tall);
    console.log(`${cover.kind} ${item.name}${cover.reason ? `（${cover.reason}）` : ''}`);
  });
}

async function publish(items, file) {
  // Read every file first, so a missing one stops the run before anything is changed.
  const covers = new Map(items.map(i => [i.id, {
    wide: fs.readFileSync(file(i, 'wide')),
    tall: fs.readFileSync(file(i, 'tall'))
  }]));
  const urls = new Map();
  await forEachItem(items, async item => urls.set(item.id, await uploadCover(item.name, covers.get(item.id))));
  console.log(`✅ 封面上傳：${urls.size}`);
  await saveCoverUrls(items, urls);
}

async function restore(items, backupFile) {
  const urls = new Map(JSON.parse(fs.readFileSync(backupFile, 'utf8')).map(i => [i.id, i.cover_url]));
  await saveCoverUrls(items.filter(i => urls.get(i.id)), urls);
}

async function main() {
  const [mode, target] = process.argv.slice(2);
  if (!['render', 'publish', 'restore'].includes(mode) || !target) {
    throw new Error('用法：node regenerate-covers.js render|publish <資料夾>，或 restore <備份檔>');
  }
  const { data: items, error } = await supabase.from('portfolio_items').select('*').eq('is_public', true);
  if (error) throw new Error(error.message);
  const file = (item, size) => path.join(target, `${item.id}-${size}.png`);

  if (mode === 'restore') return restore(items, target);
  if (mode === 'publish') return publish(items, file);
  fs.mkdirSync(target, { recursive: true });
  return render(items, file);
}

main().catch(err => { console.error(err.message); process.exitCode = 1; });
