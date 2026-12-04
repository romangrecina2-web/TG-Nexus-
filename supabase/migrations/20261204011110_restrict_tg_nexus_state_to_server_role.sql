-- Supabase migration: 20261204011110_restrict_tg_nexus_state_to_server_role
-- Reconstructed from the applied migration ledger in tg-nexus-prod.

create policy tg_nexus_state_server_only
on public.tg_nexus_state
for all
to service_role
using (true)
with check (true);
