-- The ranch's own cattle carried owner_id NULL. They now name the is_self
-- grazing_owners row -- "Legacy Land & Cattle (Me)" -- so a cow Grant owns has
-- an owner like any other, instead of a blank that every reader had to know to
-- interpret.
--
-- Safe only alongside lib/ranch-owned.ts, which reads NULL and the is_self id
-- as the same thing. The guard that would otherwise break is the home-lease
-- billing test `owner_id !== null`, which decides whether an animal is charged
-- grazing: left raw, it would start invoicing Grant for his own herd on his own
-- place. Nothing else keyed off NULL -- the expense allocator already folded it
-- into this owner via ownerKeyOf(), which is why no split moves. Verified
-- before and after on Q4 2026 herd-days: 1011 / 738, 57.8% / 42.2% either way.
--
-- grazing_assignments goes with it. Every null-owner assignment was verified to
-- belong to a null-owner animal first (44 rows, 0 mismatches), so the owner
-- recorded for a finished quarter is unchanged; a row whose owner_id was
-- already set is left alone, because that is the snapshot of who owned the
-- animal THEN and must not be rewritten.

do $$
declare self_id uuid;
begin
  select id into self_id from grazing_owners where is_self = true;

  if self_id is null then
    raise exception 'No grazing_owners row with is_self = true; nothing to point at';
  end if;

  -- An assignment with an owner already is somebody's finished quarter.
  update grazing_assignments ga
     set owner_id = self_id
    from animals a
   where a.id = ga.animal_id
     and ga.owner_id is null
     and a.owner_id is null;

  update animals set owner_id = self_id where owner_id is null;
end $$;
