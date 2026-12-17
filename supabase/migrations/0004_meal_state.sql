-- Macro-Chief ops mode: per-user current meal state (auto-resets after TTL in app code)
create table if not exists public.meal_state (
  user_id uuid primary key references auth.users(id) on delete cascade,
  items jsonb not null default '[]'::jsonb,
  next_key int not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.meal_state enable row level security;

drop policy if exists "meal_state_own_rows" on public.meal_state;
create policy "meal_state_own_rows" on public.meal_state
  for all to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());
