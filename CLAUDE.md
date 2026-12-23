# Brand Book — Claude Code Instructions

## Project
Cattle ranch OS. Mobile-first PWA.
Stack: Next.js 15, TypeScript, Tailwind,
Supabase, Vercel, next-pwa.

## Rules
- export const dynamic = 'force-dynamic'
  must be LINE 1 of every route.ts
- Supabase init INSIDE functions only
  via createAdminClient()
- Always work on main branch
- npm run build must pass before done
- Never remove working features
- Mobile-first on all UI
- Deploy ONLY by pushing to main.
  Vercel's GitHub integration builds
  automatically. Never run vercel
  deploy or the Vercel deploy tool —
  it double-builds the same commit.

## Auth Pattern
- /api/auth/session POST sets httpOnly
  cookie named brandbook_session
- middleware checks cookie only
- No auth checks in layouts ever
- window.location.href not router.push

## Paths
- App: /projects/brandbook
- Deploy: Vercel via GitHub push

## DATABASE RULES — READ FIRST

Supabase MCP is configured in .mcp.json
with PAT auth. TypeScript types are in
lib/database.types.ts (generated from
live DB, authoritative source of truth).

BEFORE writing ANY Supabase query:
1. Check lib/database.types.ts for
   exact column names and types
2. Use MCP execute_sql to verify if
   unsure — never guess
3. Never invent column names

## ANIMALS SELF-JOIN — CRITICAL
animals table has dam_id, sire_id,
donor_dam_id pointing to itself.
PostgREST CANNOT handle nested
animals joins inside animals query.
PGRST201 every time. Broken 4x.

ALWAYS fetch these as SEPARATE queries
AFTER the main animals query:
- dam (via dam_id)
- sire (via sire_id)
- donor_dam (via donor_dam_id)
- calves (.or dam_id.eq/sire_id.eq)

See comment block at top of:
  app/api/animals/[id]/route.ts
  app/api/animals/route.ts

## TWO FKs TO ONE TABLE = HINT REQUIRED

The animals self-join below is one case of a general rule, and treating it
as the only case shipped the same bug again in Dec 2026: grazing_history
embedded leases(...) when grazing_assignments has TWO foreign keys into
leases, and the tool failed with PGRST201 on every call.

Before embedding table B inside a query on table A, check whether A has more
than one FK to B. If it does, name the key:
  leases!grazing_assignments_lease_id_fkey(property_name)

The pairs in this database that need a hint:
  animals -> animals              (dam, sire, donor_dam, pair)       4
  reproduction_events -> animals  (animal, calf, donor_dam, sire)    4
  embryo_inventory -> animals     (donor_dam, recipient, sire)       3
  grazing_assignments -> leases   (lease_id, moved_from_lease_id)    2
  sales -> grazing_owners         (owner_id, buyer_owner_id)         2
  calf_transfers -> grazing_owners(from_owner_id, to_owner_id)       2
  health_events -> portal_people  (administered_by, prescribed_by)   2
  receipt_line_items -> lease_expenses (matched, created)            2

Re-run this to catch new ones:
  select c.conrelid::regclass, cl.relname, count(*)
  from pg_constraint c join pg_class cl on cl.oid=c.confrelid
  where c.contype='f' and c.connamespace='public'::regnamespace
  group by 1,2 having count(*) > 1;

A WRONG hint fails differently: PGRST200, not PGRST201. Prove a hint against
live PostgREST before shipping -- bare, hinted, and deliberately wrong.

## VERIFIED LIVE DB COLUMNS

### reproduction_events (from lib/database.types.ts)
id, animal_id, event_type, event_date,
sire_id, breed_method, conception_method,
ai_technician, expected_calving_date,
calving_ease_score, preg_check_result,
calf_id, weaning_date, weaning_weight_lbs,
sire_name_text, days_bred, donor_dam_id,
notes, created_at

### health_events
id, animal_id, event_type, event_date,
drug_name, dose_amount, dose_unit,
withdrawal_days, withdrawal_clear_date,
bcs_score, administered_by, notes, created_at

### weights
id, animal_id, weighed_at, weight_lbs,
source, notes

### grazing_assignments
id, animal_id, lease_id,
start_date, end_date, created_at
