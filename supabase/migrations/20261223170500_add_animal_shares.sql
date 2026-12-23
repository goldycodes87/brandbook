-- An animal owned by more than one person. See lib/animal-shares.ts.
--
-- animals.owner_id holds one owner, and that assumption runs through the
-- expense split, the grazing fee, the owner portal and the sale records. A
-- show heifer bought 50/50 has no way to be recorded: put her under either
-- name and the other man's half is invisible.
--
-- Shares are DATED, for the same reason grazing_assignments carry their own
-- owner_id: a quarter that has been billed must not change when a half-interest
-- is later sold.
--
-- An animal with NO rows here is wholly its animals.owner_id, which is every
-- animal today. Nothing changes until a share exists.

create table if not exists animal_shares (
  id             uuid primary key default gen_random_uuid(),
  animal_id      uuid not null references animals(id) on delete cascade,
  owner_id       uuid not null references grazing_owners(id),
  share_pct      numeric(6,3) not null check (share_pct > 0 and share_pct <= 100),
  effective_from date not null,
  effective_to   date,
  notes          text,
  created_at     timestamptz default now(),
  constraint animal_shares_dates check (effective_to is null or effective_to >= effective_from)
);

comment on table animal_shares is
  'Fractional ownership. An animal with no rows is wholly animals.owner_id. '
  'Shares are dated so a billed quarter does not change when a share later moves.';

create index if not exists animal_shares_animal_idx on animal_shares (animal_id, effective_from);
create index if not exists animal_shares_owner_idx  on animal_shares (owner_id);

create unique index if not exists animal_shares_one_live_per_owner
  on animal_shares (animal_id, owner_id) where effective_to is null;

-- Shares live on a given day must total 100%. Enforced on write rather than
-- trusted, because a split that silently sums to 90% would hand the missing
-- tenth to nobody and every percentage on the invoice would be wrong a little.
create or replace function animal_shares_must_total_100()
returns trigger language plpgsql as $$
declare
  target uuid := coalesce(new.animal_id, old.animal_id);
  on_day date := coalesce(new.effective_from, old.effective_from);
  total  numeric;
begin
  select coalesce(sum(share_pct), 0) into total
  from animal_shares
  where animal_id = target
    and effective_from <= on_day
    and (effective_to is null or effective_to >= on_day);

  -- Zero is allowed: it is how shares are closed out before an animal goes
  -- back to a single owner.
  if total <> 0 and abs(total - 100) > 0.001 then
    raise exception 'Shares of animal % on % come to %%%, not 100%%', target, on_day, total;
  end if;
  return null;
end $$;

drop trigger if exists animal_shares_total_check on animal_shares;
create constraint trigger animal_shares_total_check
  after insert or update or delete on animal_shares
  deferrable initially deferred
  for each row execute function animal_shares_must_total_100();
