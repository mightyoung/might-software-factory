\set ON_ERROR_STOP on
begin;
do $$
begin
    if current_database() <> 'msf_studio_auth_test'
            or host(inet_server_addr()) is distinct from '127.0.0.1'
            or current_setting('server_version_num')::int / 10000 <> 18
            or exists (select from pg_class c join pg_namespace n on n.oid=c.relnamespace
                        where n.nspname='public' and c.relkind in ('r','p')) then
        raise exception 'Expected empty dedicated PostgreSQL 18 fixture on IPv4 loopback';
    end if;
end $$;
create table public.tenant(id uuid primary key);
create table public.tenant_member(
    tenant_id uuid references public.tenant, id uuid, status text not null, auth_epoch bigint not null,
    primary key(tenant_id,id));
create table public.audit_event(
    tenant_id uuid not null, id uuid not null, actor_id uuid not null, action text not null,
    resource_type text not null, resource_id uuid not null, result text not null, diff_redacted jsonb,
    trace_id text not null, policy_version text not null, occurred_at timestamptz not null,
    primary key(tenant_id,id),
    constraint fixture_audit_rejection check(trace_id <> 'ffffffff-ffff-4fff-8fff-ffffffffffff'));
\ir ../../backend/src/main/resources/db/migration/V38__studio_scoped_authorization.sql
\ir ../../backend/src/main/resources/db/migration/V39__studio_access_managers.sql
\ir ../../backend/src/main/resources/db/migration/V40__studio_published_versions.sql
\ir ../../backend/src/main/resources/db/migration/V41__studio_scene_video_bindings.sql
\ir ../../backend/src/main/resources/db/migration/V42__studio_video_revocations.sql
\ir ../../backend/src/main/resources/db/migration/V43__studio_video_peer_inventory.sql
insert into public.tenant values ('10000000-0000-4000-8000-000000000001'), ('20000000-0000-4000-8000-000000000001');
insert into public.tenant_member values
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002','ACTIVE',0),
 ('20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','ACTIVE',0);
insert into public.studio_screen values
 ('10000000-0000-4000-8000-000000000001','floor',null),
 ('20000000-0000-4000-8000-000000000001','floor',null);
insert into public.tenant_member values
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000004','ACTIVE',0),
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000005','ACTIVE',0),
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000006','INACTIVE',0),
 ('20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000004','ACTIVE',0);
insert into public.studio_access_manager values
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000004'),
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000006'),
 ('20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000004');
insert into public.studio_screen values
 ('10000000-0000-4000-8000-000000000001','published-floor',null),
 ('20000000-0000-4000-8000-000000000001','published-floor',null);
insert into public.studio_tenant_scene_admin values
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000004'),
 ('20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000004');
insert into public.studio_screen_player_reader values
 ('10000000-0000-4000-8000-000000000001','published-floor','10000000-0000-4000-8000-000000000005'),
 ('20000000-0000-4000-8000-000000000001','published-floor','20000000-0000-4000-8000-000000000002');
-- Isolated screens for concurrent publication and retirement acceptance. The second publisher is a separate member.
insert into public.tenant_member values
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000007','ACTIVE',0);
insert into public.studio_tenant_scene_admin values
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000007');
insert into public.studio_screen values
 ('10000000-0000-4000-8000-000000000001','race-commit',null),
 ('10000000-0000-4000-8000-000000000001','race-rollback',null),
 ('10000000-0000-4000-8000-000000000001','retire-with-publication',null),
 ('20000000-0000-4000-8000-000000000001','retire-with-publication',null);
insert into public.studio_screen_player_reader values
 ('10000000-0000-4000-8000-000000000001','race-commit','10000000-0000-4000-8000-000000000005'),
 ('10000000-0000-4000-8000-000000000001','race-rollback','10000000-0000-4000-8000-000000000005'),
 ('10000000-0000-4000-8000-000000000001','retire-with-publication','10000000-0000-4000-8000-000000000005'),
 ('20000000-0000-4000-8000-000000000001','retire-with-publication','20000000-0000-4000-8000-000000000002');
create table public.studio_write_fixture(id text primary key check(id='msf-studio-write-pg18-fixture-v1'));
insert into public.studio_write_fixture values('msf-studio-write-pg18-fixture-v1');
create role msf_studio_auth_fixture_writer nologin nosuperuser nobypassrls;
grant select on public.studio_access_manager, public.studio_screen, public.tenant_member, public.audit_event to msf_studio_auth_fixture_writer;
grant select, insert, delete on public.studio_tenant_scene_admin, public.studio_screen_player_reader to msf_studio_auth_fixture_writer;
grant insert(tenant_id,screen_key), update(retired_at) on public.studio_screen to msf_studio_auth_fixture_writer;
grant update(auth_epoch) on public.tenant_member to msf_studio_auth_fixture_writer;
grant select, insert on public.studio_publication to msf_studio_auth_fixture_writer;
grant select on public.studio_video_source, public.studio_video_source_reader, public.studio_scene_video_binding to msf_studio_auth_fixture_writer;
grant delete on public.studio_video_source_reader to msf_studio_auth_fixture_writer;
grant insert on public.audit_event to msf_studio_auth_fixture_writer;
grant select, insert on public.studio_video_revocation to msf_studio_auth_fixture_writer;
create role msf_studio_auth_fixture_replay nologin nosuperuser nobypassrls;
grant select, delete on public.studio_video_revocation to msf_studio_auth_fixture_replay;
grant update(attempts, next_attempt_at) on public.studio_video_revocation to msf_studio_auth_fixture_replay;
create role msf_studio_auth_fixture_peer nologin nosuperuser nobypassrls;
grant select, insert on public.studio_video_peer_fence, public.studio_video_peer to msf_studio_auth_fixture_peer;
grant update(cutoff_epoch) on public.studio_video_peer_fence to msf_studio_auth_fixture_peer;
grant update(closing), delete on public.studio_video_peer to msf_studio_auth_fixture_peer;
commit;
