-- Two things the assistant needs that the schema had nowhere to put.

-- 1. Servicing the semen tank.
--
-- A tank is a vacuum flask of liquid nitrogen that boils off whether or not
-- anybody opens it, so it is topped up on a schedule rather than when it looks
-- low -- by the time straws are warm the genetics are gone. Nothing in the
-- database recorded that: semen_inventory.tank_name is a text label on a straw
-- and knows nothing about the tank it names.
--
-- interval_days defaults to 150 as a placeholder, NOT as a recommendation. The
-- real figure comes off the tank's static holding time and how often it is
-- opened; set it per tank the first time a fill is recorded.
create table if not exists tank_service (
  id            uuid primary key default gen_random_uuid(),
  tank_name     text not null,
  service_type  text not null default 'nitrogen',
  serviced_on   date not null,
  interval_days integer not null default 150,
  vendor        text,
  cost          numeric(10,2),
  notes         text,
  created_at    timestamptz not null default now()
);

create index if not exists tank_service_tank_idx on tank_service (tank_name, serviced_on desc);

comment on table tank_service is
  'Liquid nitrogen fills and inspections for a semen tank. The next fill is serviced_on + interval_days.';
comment on column tank_service.interval_days is
  'Days until the next fill is due. 150 is a placeholder; set it from the tank''s own holding time.';

-- 2. Proposals the assistant has prepared but nobody has approved yet.
--
-- In the app a proposal round-trips through the browser: the tool returns a
-- payload, the card shows it, the tap sends it back. Over a connector there is
-- no card and no browser -- the model itself would be carrying the payload
-- between proposing and confirming, which means the thing finally written
-- could differ from the thing read out, with nothing to compare against.
--
-- So the payload is stored here when it is proposed, and confirming names an
-- id. The model can choose WHICH proposal to confirm; it cannot edit one on
-- the way through. Each action still re-validates its own payload at write
-- time, exactly as it does for the browser path -- this narrows what can be
-- asked for, it does not replace the checks.
create table if not exists ai_proposals (
  id           uuid primary key default gen_random_uuid(),
  action       text not null,
  summary      text not null,
  payload      jsonb not null,
  source       text not null default 'mcp',
  actor        text,
  -- Short-lived on purpose: a proposal confirmed tomorrow was prepared against
  -- a herd that has moved on.
  expires_at   timestamptz not null default (now() + interval '30 minutes'),
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  result_table text,
  result_row   uuid,
  created_at   timestamptz not null default now()
);

create index if not exists ai_proposals_open_idx
  on ai_proposals (created_at desc)
  where confirmed_at is null and cancelled_at is null;

comment on table ai_proposals is
  'A write the assistant prepared and a person has not yet approved. Confirming names an id so the payload cannot change between proposing and writing.';
