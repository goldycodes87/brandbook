-- Grazing lines now carry the quarter they pay for, so a later invoice can ask
-- "how much of Q4's grazing has this owner been billed" and settle only the
-- shortfall. Lines written before the field have to be told.
--
-- A normal quarterly invoice's period IS its grazing quarter — the generator
-- stamps p_period_start from the billing quarter. An expenses-only invoice
-- carries the expense quarter instead, and has no grazing line at all, so
-- matching on the description is enough to tell them apart.
--
-- Voided invoices are left alone: they are superseded paper and the catch-up
-- already ignores them.

update invoices i
set line_items = (
  select jsonb_agg(
    case
      when line->>'description' like 'Grazing%'
        then line || jsonb_build_object('grazing_for', to_char(i.period_start, 'YYYY-MM-DD'))
      else line
    end
    order by ord
  )
  from jsonb_array_elements(i.line_items::jsonb) with ordinality as t(line, ord)
)
where i.status <> 'void'
  and i.period_start is not null
  and i.line_items::jsonb @> '[{}]'
  and exists (
    select 1 from jsonb_array_elements(i.line_items::jsonb) l
    where l->>'description' like 'Grazing%'
      and l->>'grazing_for' is null
  );
