-- Tạo một hàng dữ liệu dùng chung cho mỗi tài khoản đăng nhập.
create table if not exists public.vocabulary_data (
  -- ID này phải khớp với tài khoản Supabase Auth hiện tại.
  user_id uuid primary key references auth.users (id) on delete cascade,
  -- Hai kho từ và thiết lập được lưu chung dưới dạng JSON.
  data jsonb not null default '{"words":[],"phrasal_verbs":[],"settings":{"review_count":5,"review_scope":"words","review_focus":"definition"}}'::jsonb,
  -- Thời điểm lần cuối ứng dụng cập nhật bản ghi.
  updated_at timestamptz not null default now()
);

-- Bật Row Level Security để người dùng chỉ truy cập hàng dữ liệu của tài khoản mình.
alter table public.vocabulary_data enable row level security;

-- Cho phép người đăng nhập đọc hàng có user_id trùng với ID trong access token.
drop policy if exists "read own vocabulary" on public.vocabulary_data;
create policy "read own vocabulary"
  on public.vocabulary_data for select to authenticated
  using ((select auth.uid()) = user_id);

-- Chỉ cho phép tạo hàng mà user_id là ID của tài khoản đang đăng nhập.
drop policy if exists "insert own vocabulary" on public.vocabulary_data;
create policy "insert own vocabulary"
  on public.vocabulary_data for insert to authenticated
  with check ((select auth.uid()) = user_id);

-- Chỉ cho phép sửa hàng thuộc tài khoản đang đăng nhập.
drop policy if exists "update own vocabulary" on public.vocabulary_data;
create policy "update own vocabulary"
  on public.vocabulary_data for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- Cấp quyền gọi các thao tác cần dùng qua Supabase Data REST API; RLS vẫn kiểm tra từng hàng.
grant select, insert, update on public.vocabulary_data to authenticated;
