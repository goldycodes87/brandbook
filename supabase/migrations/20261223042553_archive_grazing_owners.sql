-- An owner who has gone, without losing what they owed.
--
-- Andy Holloman sold out on 30 September 2026 and has no cattle here, but his
-- id is on 35 grazing assignments, 34 expense allocations, 14 expenses, a sale
-- and two paid invoices totalling $6,217.10. Deleting him would gut the
-- evidence behind invoices he has already settled, so he stays forever and is
-- archived instead: hidden from the pickers where you choose who to bill or
-- whose animal this is, fully present everywhere history is read.
--
-- Nullable on purpose. NULL means a current owner, which is every row today,
-- so nothing changes until somebody is archived — and un-archiving is setting
-- it back to NULL.

alter table grazing_owners
  add column if not exists archived_at timestamptz;

comment on column grazing_owners.archived_at is
  'When this owner stopped running cattle here. Archived owners are hidden from '
  'owner pickers but keep every invoice, allocation, grazing record and sale. '
  'NULL means current. Set it back to NULL to reinstate.';

-- The ranch itself can never be archived: its id is where every ranch-owned
-- animal and every unassigned share lands.
create or replace function grazing_owners_block_archiving_self()
returns trigger language plpgsql as $$
begin
  if new.archived_at is not null and new.is_self then
    raise exception 'The ranch''s own owner row cannot be archived';
  end if;
  return new;
end $$;

drop trigger if exists grazing_owners_no_archive_self on grazing_owners;
create trigger grazing_owners_no_archive_self
  before insert or update on grazing_owners
  for each row execute function grazing_owners_block_archiving_self();

create index if not exists grazing_owners_current_idx
  on grazing_owners (archived_at) where archived_at is null;
