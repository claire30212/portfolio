// Supabase config (anon/publishable key — safe to expose in browser)
const SUPABASE_URL = 'https://tpvhouihekekcgybnzgb.supabase.co';
const SUPABASE_KEY = 'sb_publishable_D8xJND9DJONcH7FOvsMCww_n4a5Rx9D';

const { createClient } = supabase;
const db = createClient(SUPABASE_URL, SUPABASE_KEY);

const TAG_ORDER = ['CélesteDestin', 'Spiritual', 'Lifestyle', 'Creative', 'Kids'];

let allItems = [];

const byId = id => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showStatus(message) {
  byId('status').textContent = message;
  byId('status').hidden = !message;
}

async function loadPortfolio() {
  try {
    const { data, error } = await db
      .from('portfolio_items')
      .select('*')
      .eq('is_public', true)
      .order('created_at', { ascending: false });

    if (error) throw error;
    allItems = data || [];
  } catch (err) {
    console.error('Supabase error:', err);
    showStatus('作品暫時載入不了，請稍後重新整理頁面。');
    return;
  }

  if (allItems.length === 0) {
    showStatus('目前還沒有公開的作品。');
    return;
  }

  byId('itemCount').textContent = allItems.length;
  byId('upcomingLink').hidden = allItems.every(i => i.url);
  buildFilterBar();
  render(null);
}

function buildFilterBar() {
  const bar = byId('filterBar');
  [null, ...TAG_ORDER].forEach(tag => {
    const chip = el('button', 'chip', tag || '全部');
    chip.type = 'button';
    chip.setAttribute('aria-pressed', String(tag === null));
    chip.addEventListener('click', () => {
      bar.querySelectorAll('.chip').forEach(c => c.setAttribute('aria-pressed', String(c === chip)));
      render(tag);
    });
    bar.appendChild(chip);
  });
}

function render(tag) {
  const items = tag ? allItems.filter(i => (i.tags || []).includes(tag)) : allItems;

  fillSection('featured', items.filter(i => i.url && i.featured), true);
  fillSection('all', items.filter(i => i.url && !i.featured), false);
  fillSection('upcoming', items.filter(i => !i.url), false);
  showStatus(items.length ? '' : '這個主題還沒有作品。');
}

function fillSection(id, items, featured) {
  const section = byId(id);
  section.hidden = items.length === 0;
  section.querySelector('.grid').replaceChildren(...items.map(i => createCard(i, featured)));
}

function createCard(item, featured) {
  const card = el(item.url ? 'a' : 'article', featured ? 'card card--featured' : 'card');
  if (item.url) {
    card.href = item.url;
    card.target = '_blank';
    card.rel = 'noopener noreferrer';
  }

  card.appendChild(createCover(item, featured));

  const topics = (item.tags || []).slice(0, 2).join(' · ');
  if (topics || item.platform) {
    const meta = el('p', 'meta', topics);
    if (item.platform) meta.appendChild(el('span', 'platform', (topics ? ' · ' : '') + item.platform));
    card.appendChild(meta);
  }
  card.appendChild(el('h3', '', item.name));
  const desc = item.short_desc || item.description;
  if (desc) card.appendChild(el('p', 'desc', desc));
  if (featured) card.appendChild(el('span', 'more', '查看作品 →'));
  return card;
}

function createCover(item, featured) {
  const cover = el('div', 'cover');
  const typeCover = () => cover.replaceChildren(el('div', 'type-cover', item.name));

  if (!item.cover_url) {
    typeCover();
    return cover;
  }

  const picture = el('picture');
  // Generated covers also come in a near-square size, for featured cards and phones.
  if (item.cover_url.includes('-wide.png')) {
    const tall = el('source');
    tall.media = featured ? '(max-width: 480px), (min-width: 820px)' : '(max-width: 480px)';
    tall.srcset = item.cover_url.replace('-wide.png', '-tall.png');
    picture.appendChild(tall);
  }
  const img = el('img');
  img.alt = '';
  if (!featured) img.loading = 'lazy';
  img.addEventListener('error', typeCover);
  img.src = item.cover_url;
  picture.appendChild(img);
  cover.appendChild(picture);
  return cover;
}

loadPortfolio();
