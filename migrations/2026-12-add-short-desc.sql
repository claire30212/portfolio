-- 卡片用的短描述（40 字內）。前台優先顯示 short_desc，沒有才用 description。
-- 2026-12 使用者已在 Supabase SQL Editor 執行，這裡只留紀錄（實際限制以資料庫為準）。
alter table public.portfolio_items
  add column if not exists short_desc text
  check (char_length(short_desc) <= 40);
