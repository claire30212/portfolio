require('dotenv').config();
const { Client } = require('@notionhq/client');
const { createClient } = require('@supabase/supabase-js');
const { resolveCoverUrl, isGeneratedCover } = require('./cover-generator');

const notion = new Client({ auth: process.env.NOTION_TOKEN });
// Server-side only: uses the service_role key so it bypasses RLS (needed for writes).
// Never expose SUPABASE_SERVICE_KEY to browser code — app.js uses the public anon key instead.
const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// Notion property names (from "Tools" database)
// 工具名稱  (title)
// 網站介紹  (rich_text)  – description
// 網站      (rich_text)  – url (stored as text)
// 類別      (multi_select) – one topic, taken from the site's topic tags
// 技術      (multi_select) – tech tags
// 開發平台  (select)     – platform
// 是否公開  (checkbox)
// Date      (date)

// Same order as the filter bar in app.js. Notion keeps one topic per tool, so when an
// item has several on the site the first one in this order is used.
const TOPIC_TAGS = ['CélesteDestin', 'Spiritual', 'Lifestyle', 'Creative', 'Kids'];

// Older items stored themes in tech_tags; keep them out of Notion's 技術 column.
const NON_TECH_TAGS = new Set([
  '兒童學習', '身心靈', '生活小工具', '創作工具', '生命靈數', '命理', '九宮格', '水晶',
  '水晶推薦', 'CélesteDestin 水晶工具', '測試', 'auto', 'edited', 'AES-256', ...TOPIC_TAGS
]);
const TECH_ALIASES = { 'Cloudflare Pages': 'Cloudflare', 'Cloudflare Workers': 'Cloudflare' };

function toNotionTopic(tags) {
  const topic = TOPIC_TAGS.find(t => (tags || []).includes(t));
  return topic ? [topic] : [];
}

function toNotionTech(techTags) {
  const cleaned = (techTags || [])
    .filter(t => !NON_TECH_TAGS.has(t))
    .map(t => TECH_ALIASES[t] || t);
  return [...new Set(cleaned)];
}

const plainText = prop => ((prop && (prop.title || prop.rich_text)) || []).map(t => t.plain_text).join('');
const normalizeUrl = u => (u || '').trim().replace(/\/+$/, '').toLowerCase();
const normalizeName = n => (n || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();

// Every live page in the Tools database (pages in the trash are not returned).
async function listNotionPages() {
  const pages = [];
  let cursor;
  do {
    const res = await notion.databases.query({
      database_id: process.env.NOTION_DATABASE_ID,
      start_cursor: cursor
    });
    pages.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return pages;
}

// Finds the live page in the Tools database with the same URL, or else the same name.
async function findNotionPage({ name, url }) {
  const pages = await listNotionPages();
  const byUrl = url && pages.find(p => normalizeUrl(plainText(p.properties['網站'])) === normalizeUrl(url));
  return byUrl || pages.find(p => normalizeName(plainText(p.properties['工具名稱'])) === normalizeName(name)) || null;
}

// Returns the linked page id, or a matching live page if the link is empty or in the trash.
async function resolveNotionPageId({ notionPageId, name, url }) {
  if (notionPageId) {
    try {
      const page = await notion.pages.retrieve({ page_id: notionPageId });
      if (!page.archived && !page.in_trash) return notionPageId;
    } catch (err) {
      if (err.code !== 'object_not_found') throw err;
    }
  }
  const match = await findNotionPage({ name, url });
  return match ? match.id : null;
}

function buildNotionProperties({ name, description, url, tags = [], techTags = [], platform, isPublic }) {
  const properties = {
    '工具名稱': {
      title: [{ text: { content: name } }]
    }
  };

  if (isPublic !== undefined) {
    properties['是否公開'] = { checkbox: isPublic };
  }
  if (description !== undefined) {
    properties['網站介紹'] = {
      rich_text: description ? [{ text: { content: description } }] : []
    };
  }
  if (url !== undefined) {
    properties['網站'] = {
      rich_text: url ? [{ text: { content: url } }] : []
    };
  }
  if (tags !== undefined) {
    properties['類別'] = { multi_select: toNotionTopic(tags).map(name => ({ name })) };
  }
  // Leave 技術 alone when the site has nothing to say about it.
  const tech = toNotionTech(techTags);
  if (tech.length > 0) {
    properties['技術'] = { multi_select: tech.map(name => ({ name })) };
  }
  if (platform !== undefined) {
    properties['開發平台'] = platform ? { select: { name: platform } } : { select: null };
  }

  return properties;
}

// Admin saves and the Notion pull run one at a time, so a pull can't read Notion halfway
// through a save and put the old values back.
let queue = Promise.resolve();
function exclusive(fn) {
  return (...args) => {
    const run = queue.then(() => fn(...args));
    queue = run.catch(() => {});
    return run;
  };
}

async function addToPortfolio({ name, description, shortDesc, url, tags = [], techTags = [], platform, coverUrl, isPublic = true }) {
  // --- Resolve cover image: explicit > framed site screenshot > typography cover ---
  const resolvedCoverUrl = await resolveCoverUrl({ name, url, tags, coverUrl });

  // --- Notion ---
  // Reuse the page if the tool is already listed in Notion, so it isn't added twice.
  const notionPayload = {
    properties: buildNotionProperties({ name, description, url, tags, techTags, platform, isPublic }),
    cover: { external: { url: resolvedCoverUrl } }
  };

  const existingPage = await findNotionPage({ name, url });
  const notionPage = existingPage
    ? await notion.pages.update({ page_id: existingPage.id, ...notionPayload })
    : await notion.pages.create({ parent: { database_id: process.env.NOTION_DATABASE_ID }, ...notionPayload });
  console.log(`✅ Notion page ${existingPage ? 'updated' : 'created'}:`, notionPage.id);

  // --- Supabase ---
  const { data, error } = await supabase
    .from('portfolio_items')
    .insert([{
      name,
      description: description || null,
      short_desc: shortDesc || null,
      url: url || null,
      tags,
      tech_tags: techTags,
      platform: platform || null,
      notion_page_id: notionPage.id,
      cover_url: resolvedCoverUrl,
      is_public: isPublic
    }])
    .select();

  if (error) throw new Error(`Supabase insert failed: ${error.message}`);
  console.log('✅ Supabase record created:', data[0].id);

  return { notion: notionPage, supabase: data[0] };
}

async function listPortfolioItems() {
  const { data, error } = await supabase
    .from('portfolio_items')
    .select('*')
    .order('created_at', { ascending: false });

  if (error) throw new Error(`Supabase select failed: ${error.message}`);
  return data;
}

// Updates a portfolio item in Supabase and keeps the linked Notion page in sync.
// `fields` may include: name, description, shortDesc, url, tags, platform, coverUrl, isPublic
// (shortDesc is the card text on the site; Notion has no matching property)
// If `regenerateCover` is true, coverUrl is re-resolved (OG image / generated SVG)
// instead of using fields.coverUrl directly.
async function updatePortfolioItem(id, fields = {}, { regenerateCover = false } = {}) {
  const { data: existingRows, error: fetchError } = await supabase
    .from('portfolio_items')
    .select('*')
    .eq('id', id)
    .single();

  if (fetchError) throw new Error(`Supabase fetch failed: ${fetchError.message}`);
  const existing = existingRows;

  const merged = {
    name: fields.name !== undefined ? fields.name : existing.name,
    description: fields.description !== undefined ? fields.description : existing.description,
    shortDesc: fields.shortDesc !== undefined ? fields.shortDesc : existing.short_desc,
    url: fields.url !== undefined ? fields.url : existing.url,
    tags: fields.tags !== undefined ? fields.tags : existing.tags,
    techTags: fields.techTags !== undefined ? fields.techTags : existing.tech_tags,
    platform: fields.platform !== undefined ? fields.platform : existing.platform,
    isPublic: fields.isPublic !== undefined ? fields.isPublic : existing.is_public
  };

  let coverUrl = fields.coverUrl !== undefined ? fields.coverUrl : existing.cover_url;
  if (regenerateCover) {
    coverUrl = await resolveCoverUrl({ id, name: merged.name, url: merged.url, tags: merged.tags, coverUrl: null });
  }

  const supabaseUpdate = {
    name: merged.name,
    description: merged.description || null,
    short_desc: merged.shortDesc || null,
    url: merged.url || null,
    tags: merged.tags || [],
    tech_tags: merged.techTags || [],
    platform: merged.platform || null,
    cover_url: coverUrl || null,
    is_public: merged.isPublic
  };

  const { data, error } = await supabase
    .from('portfolio_items')
    .update(supabaseUpdate)
    .eq('id', id)
    .select()
    .single();

  if (error) throw new Error(`Supabase update failed: ${error.message}`);

  const notionPageId = await resolveNotionPageId({
    notionPageId: existing.notion_page_id,
    name: merged.name,
    url: merged.url
  });

  if (notionPageId) {
    await notion.pages.update({
      page_id: notionPageId,
      properties: buildNotionProperties({
        name: merged.name,
        description: merged.description,
        url: merged.url,
        tags: merged.tags,
        techTags: merged.techTags,
        platform: merged.platform,
        isPublic: merged.isPublic
      }),
      cover: coverUrl ? { external: { url: coverUrl } } : null
    });

    if (notionPageId !== existing.notion_page_id) {
      const { error: linkError } = await supabase
        .from('portfolio_items')
        .update({ notion_page_id: notionPageId })
        .eq('id', id);
      if (linkError) throw new Error(`Supabase link update failed: ${linkError.message}`);
      data.notion_page_id = notionPageId;
    }
  }

  return data;
}

async function deletePortfolioItem(id) {
  const { data: existing, error: fetchError } = await supabase
    .from('portfolio_items')
    .select('notion_page_id')
    .eq('id', id)
    .single();

  if (fetchError) throw new Error(`Supabase fetch failed: ${fetchError.message}`);

  const { error } = await supabase
    .from('portfolio_items')
    .delete()
    .eq('id', id);

  if (error) throw new Error(`Supabase delete failed: ${error.message}`);

  if (existing && existing.notion_page_id) {
    await notion.pages.update({ page_id: existing.notion_page_id, archived: true });
  }

  return { id };
}

// Backfills cover_url for every item that has no real cover yet — either missing
// entirely or still using our generated Morandi SVG fallback (isGeneratedCover()).
// Hand-made assets (e.g. covers/kids-points.svg) and real og:image/screenshot covers
// are left untouched. Syncs the result to both Supabase (cover_url) and Notion (page cover).
async function backfillMissingCovers() {
  const { data: allItems, error } = await supabase
    .from('portfolio_items')
    .select('*');

  if (error) throw new Error(`Supabase select failed: ${error.message}`);

  const items = allItems.filter(item => isGeneratedCover(item.cover_url));

  const results = [];
  for (const item of items) {
    try {
      const coverUrl = await resolveCoverUrl({ name: item.name, url: item.url, coverUrl: null });

      const { error: updateError } = await supabase
        .from('portfolio_items')
        .update({ cover_url: coverUrl })
        .eq('id', item.id);
      if (updateError) throw new Error(`Supabase update failed: ${updateError.message}`);

      if (item.notion_page_id) {
        await notion.pages.update({
          page_id: item.notion_page_id,
          cover: { external: { url: coverUrl } }
        });
      }

      console.log(`✅ ${item.name} → ${coverUrl}`);
      results.push({ id: item.id, name: item.name, coverUrl, ok: true });
    } catch (err) {
      console.error(`❌ ${item.name}: ${err.message}`);
      results.push({ id: item.id, name: item.name, ok: false, error: err.message });
    }
  }

  return results;
}

const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));

function readNotionPage(page) {
  const p = page.properties;
  const options = prop => ((prop && prop.multi_select) || []).map(o => o.name);
  return {
    name: plainText(p['工具名稱']).trim(),
    description: plainText(p['網站介紹']).trim() || null,
    url: plainText(p['網站']).trim() || null,
    platform: (p['開發平台'] && p['開發平台'].select && p['開發平台'].select.name) || null,
    topics: options(p['類別']),
    tech: options(p['技術']),
    isPublic: !!(p['是否公開'] && p['是否公開'].checkbox)
  };
}

// Fields of a site item that differ from its Notion page.
function diffFromNotion(item, page) {
  const n = readNotionPage(page);
  const changes = {};
  if (n.name && n.name !== item.name) changes.name = n.name;
  if (n.description !== (item.description || null)) changes.description = n.description;
  if (n.url !== (item.url || null)) changes.url = n.url;
  if (n.platform !== (item.platform || null)) changes.platform = n.platform;
  if (n.isPublic !== !!item.is_public) changes.is_public = n.isPublic;
  // Notion holds one topic and no legacy tags, so only replace the site's tags on a real change.
  if (!sameSet(n.topics, toNotionTopic(item.tags))) changes.tags = n.topics;
  if (!sameSet(n.tech, toNotionTech(item.tech_tags))) changes.tech_tags = n.tech;
  if (item.notion_page_id !== page.id) changes.notion_page_id = page.id;
  return changes;
}

// Copies edits made in Notion to the site. Pages with 是否公開 ticked are added if missing;
// unticking it, or trashing the page, hides the item. Nothing is ever deleted from Supabase.
async function pullFromNotion() {
  const pages = await listNotionPages();
  if (!pages.some(p => readNotionPage(p).isPublic)) {
    throw new Error('Notion 沒有任何公開的工具，為避免誤把網站清空，這次不同步');
  }

  const items = await listPortfolioItems();
  const result = { added: [], updated: [], hidden: [] };
  const matched = new Set();
  const livePageIds = new Set(pages.map(p => p.id));

  const save = async (item, changes) => {
    const { error } = await supabase.from('portfolio_items').update(changes).eq('id', item.id);
    if (error) throw new Error(`Supabase update failed: ${error.message}`);
  };

  for (const page of pages) {
    const n = readNotionPage(page);
    if (!n.name) continue;

    const free = items.filter(i => !matched.has(i.id));
    const unlinked = free.filter(i => !livePageIds.has(i.notion_page_id));
    const item =
      free.find(i => i.notion_page_id === page.id) ||
      (n.url && unlinked.find(i => normalizeUrl(i.url) === normalizeUrl(n.url))) ||
      unlinked.find(i => normalizeName(i.name) === normalizeName(n.name));

    if (item) {
      matched.add(item.id);
      const changes = diffFromNotion(item, page);
      if (Object.keys(changes).length > 0) {
        await save(item, changes);
        result.updated.push(`${n.name} (${Object.keys(changes).join(', ')})`);
      }
    } else if (n.isPublic) {
      const coverUrl = await resolveCoverUrl({ name: n.name, url: n.url, tags: n.topics, coverUrl: null });
      const { error } = await supabase.from('portfolio_items').insert([{
        name: n.name,
        description: n.description,
        url: n.url,
        tags: n.topics,
        tech_tags: n.tech,
        platform: n.platform,
        notion_page_id: page.id,
        cover_url: coverUrl,
        is_public: true
      }]);
      if (error) throw new Error(`Supabase insert failed: ${error.message}`);
      result.added.push(n.name);
    }
  }

  // Linked page no longer in the database: hide the item only once Notion confirms the trash.
  for (const item of items.filter(i => !matched.has(i.id) && i.notion_page_id && i.is_public)) {
    const page = await notion.pages.retrieve({ page_id: item.notion_page_id });
    if (page.archived || page.in_trash) {
      await save(item, { is_public: false });
      result.hidden.push(item.name);
    }
  }

  return result;
}

module.exports = {
  addToPortfolio: exclusive(addToPortfolio),
  listPortfolioItems,
  updatePortfolioItem: exclusive(updatePortfolioItem),
  deletePortfolioItem: exclusive(deletePortfolioItem),
  pullFromNotion: exclusive(pullFromNotion),
  backfillMissingCovers,
  notion,
  supabase
};
