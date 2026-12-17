-- Medicine bought for the herd rather than for one animal.
--
-- "Medication" is animal_specific: it bills whoever owns the animal, and so it
-- needs one. A box of 25 calf boluses bought ahead of the calf crop has no
-- animal to name, which left it uncategorised and showing as "Uncategorised"
-- on a bill. That is also the standing rule for this ranch -- medicine bought
-- for no named animal is a herd expense -- so this is the shared counterpart.
--
-- Not "Working Animals", which is the cost of a working day (wormer, ear tags,
-- branding, vaccines, all given at once). This is stock bought to have on hand.
--
-- Schedule F line 31, the same as Medication, Vet Bill and Working Animals:
-- veterinary, breeding and medicine. shared + one_time, so it splits on the
-- animal-days of the day it was bought, like any other one-off herd cost.

insert into expense_categories (name, description, expense_type, calculation_type, schedule_f_line, sort_order, is_active)
values (
  'Medication (Herd)',
  'Medicine bought for the herd rather than for one named animal — boluses, bulk dewormer, a bottle kept on hand. Splits across owners. For one animal''s medicine use Medication.',
  'shared',
  'one_time',
  '31',
  5,
  true
)
on conflict do nothing;
