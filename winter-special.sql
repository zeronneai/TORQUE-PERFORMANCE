-- Winter Special: allow billing_type 'winter' on player_memberships.
-- Run once in the Supabase SQL editor. Safe to re-run.
alter table public.player_memberships drop constraint if exists player_memberships_billing_type_chk;
alter table public.player_memberships
  add constraint player_memberships_billing_type_chk
  check (billing_type is null or billing_type in ('stand','m6','m12','annual','winter')) not valid;
