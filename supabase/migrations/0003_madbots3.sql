-- MaDbotS 3.0 Migration
-- 1. Extend user_foods with per-piece columns, nullable per-100g columns, and expanded source check.
-- 2. Replace copy_common_foods_for_user(uid) to copy from personal_food_defaults.
-- 3. Create bot_messages (24-hour chat memory) with RLS and index.
-- 4. Create delete_expired_bot_messages() and schedule via pg_cron if available.

-- 1. Update user_foods schema
alter table public.user_foods
  add column if not exists kcal_per_piece numeric,
  add column if not exists protein_per_piece numeric;

alter table public.user_foods
  alter column kcal_per_100g drop not null,
  alter column protein_per_100g drop not null;

-- Drop any existing source check constraint safely, then add the expanded v3 check constraint
do $$
declare
  c_name text;
begin
  for c_name in
    select con.conname
    from pg_constraint con
    join pg_class rel on rel.oid = con.conrelid
    join pg_namespace nsp on nsp.oid = rel.relnamespace
    where nsp.nspname = 'public'
      and rel.relname = 'user_foods'
      and con.contype = 'c'
      and pg_get_constraintdef(con.oid) ilike '%source%'
  loop
    execute format('alter table public.user_foods drop constraint if exists %I', c_name);
  end loop;
end $$;

alter table public.user_foods
  add constraint user_foods_source_check
  check (
    source in (
      'common',
      'brand',
      'label',
      'user_estimate',
      'skill_add',
      'search',
      'outlet',
      'grocery',
      'protein_powder',
      'personal_default',
      'web'
    )
  );

-- 2. Replace copy_common_foods_for_user(uid uuid) to copy from personal_food_defaults
create or replace function public.copy_common_foods_for_user(uid uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.user_foods (
    user_id,
    food_common_id,
    display_name,
    kcal_per_100g,
    protein_per_100g,
    carbs_per_100g,
    fat_per_100g,
    serving_g,
    kcal_per_piece,
    protein_per_piece,
    source,
    count_staple_protein
  )
  select
    uid,
    null,
    pfd.name,
    pfd.kcal_per_100g,
    pfd.protein_per_100g,
    pfd.carbs_per_100g,
    pfd.fat_per_100g,
    pfd.serving_g,
    pfd.kcal_per_piece,
    pfd.protein_per_piece,
    'personal_default',
    false
  from public.personal_food_defaults pfd
  where pfd.name is not null and length(trim(pfd.name)) > 0
  on conflict (user_id, display_name) do nothing;
end;
$$;

-- 3. Create bot_messages table (24-hour ephemeral chat history)
create table if not exists public.bot_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  bot_id text not null,
  role text not null check (role in ('user', 'model')),
  text text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours')
);

create index if not exists bot_messages_user_bot_created_idx
  on public.bot_messages (user_id, bot_id, created_at);

alter table public.bot_messages enable row level security;

drop policy if exists "bot_messages_own_rows" on public.bot_messages;
create policy "bot_messages_own_rows"
  on public.bot_messages
  for all
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- 4. Expired message cleanup function & optional pg_cron schedule
create or replace function public.delete_expired_bot_messages()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.bot_messages
  where expires_at < now();
end;
$$;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule(
      'delete-expired-bot-messages',
      '*/30 * * * *',
      $cmd$select public.delete_expired_bot_messages();$cmd$
    );
  end if;
exception
  when others then
    raise notice 'pg_cron scheduling skipped: %', sqlerrm;
end $$;
