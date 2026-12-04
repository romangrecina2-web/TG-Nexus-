-- Supabase migration: 20261204011044_create_tg_nexus_encrypted_state
-- Reconstructed from the applied migration ledger in tg-nexus-prod.

create table public.tg_nexus_state (
  id smallint primary key default 1 check (id = 1),
  schema_version integer not null default 1 check (schema_version = 1),
  revision bigint not null default 0 check (revision >= 0),
  encrypted_payload jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint tg_nexus_state_payload_object
    check (jsonb_typeof(encrypted_payload) = 'object'),
  constraint tg_nexus_state_payload_shape
    check (
      encrypted_payload ?& array['version', 'iv', 'tag', 'data']
      and encrypted_payload->>'version' = '1'
      and jsonb_typeof(encrypted_payload->'iv') = 'string'
      and jsonb_typeof(encrypted_payload->'tag') = 'string'
      and jsonb_typeof(encrypted_payload->'data') = 'string'
    )
);

alter table public.tg_nexus_state enable row level security;

revoke all on table public.tg_nexus_state from anon, authenticated;
grant select, insert, update, delete on table public.tg_nexus_state to service_role;

create or replace function public.write_tg_nexus_state(
  p_expected_revision bigint,
  p_encrypted_payload jsonb
)
returns bigint
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_revision bigint;
begin
  if p_encrypted_payload is null
     or jsonb_typeof(p_encrypted_payload) <> 'object'
     or not (p_encrypted_payload ?& array['version', 'iv', 'tag', 'data'])
     or p_encrypted_payload->>'version' <> '1'
     or jsonb_typeof(p_encrypted_payload->'iv') <> 'string'
     or jsonb_typeof(p_encrypted_payload->'tag') <> 'string'
     or jsonb_typeof(p_encrypted_payload->'data') <> 'string' then
    raise exception 'Invalid encrypted TG Nexus state envelope';
  end if;

  if p_expected_revision is null then
    insert into public.tg_nexus_state (id, schema_version, revision, encrypted_payload)
    values (1, 1, 0, p_encrypted_payload)
    on conflict (id) do nothing
    returning revision into v_revision;
  else
    update public.tg_nexus_state
       set encrypted_payload = p_encrypted_payload,
           revision = revision + 1,
           updated_at = now()
     where id = 1
       and revision = p_expected_revision
    returning revision into v_revision;
  end if;

  return v_revision;
end;
$$;

revoke all on function public.write_tg_nexus_state(bigint, jsonb) from public, anon, authenticated;
grant execute on function public.write_tg_nexus_state(bigint, jsonb) to service_role;
