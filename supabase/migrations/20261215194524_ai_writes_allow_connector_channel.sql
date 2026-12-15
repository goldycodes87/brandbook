-- A write that arrives through the MCP connector is neither a tap in the app
-- nor a spoken yes on a phone call, and the audit log should say so: the
-- channel is how you tell afterwards how strong the confirmation was.
--
-- This matters more than labelling. executeProposal() does not check the error
-- from its own ai_writes insert, so with 'connector' outside the CHECK the
-- write would land and the record of it would be dropped on the floor.
alter table ai_writes drop constraint if exists ai_writes_channel_check;
alter table ai_writes add constraint ai_writes_channel_check
  check (channel = any (array['text'::text, 'voice'::text, 'connector'::text]));
