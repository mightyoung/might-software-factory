\set ON_ERROR_STOP on
-- Run only in a freshly created throwaway local database:
-- psql -h 127.0.0.1 -d msf_studio_auth_test -f tools/studio-authorization/verify-pg18.sql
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
create table public.tenant_member(tenant_id uuid references public.tenant, id uuid, primary key(tenant_id,id));
\ir ../../backend/src/main/resources/db/migration/V38__studio_scoped_authorization.sql

insert into public.tenant values ('10000000-0000-4000-8000-000000000001'), ('20000000-0000-4000-8000-000000000001');
insert into public.tenant_member values
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002'),
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000003'),
 ('20000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002');
insert into public.studio_screen values
 ('10000000-0000-4000-8000-000000000001','floor',null),
 ('10000000-0000-4000-8000-000000000001','other',null),
 ('10000000-0000-4000-8000-000000000001','retired',current_timestamp),
 ('20000000-0000-4000-8000-000000000001','floor',null);
insert into public.studio_tenant_scene_admin values
 ('10000000-0000-4000-8000-000000000001','10000000-0000-4000-8000-000000000002');
insert into public.studio_screen_player_reader values
 ('10000000-0000-4000-8000-000000000001','floor','10000000-0000-4000-8000-000000000003'),
 ('10000000-0000-4000-8000-000000000001','retired','10000000-0000-4000-8000-000000000003'),
 ('20000000-0000-4000-8000-000000000001','floor','20000000-0000-4000-8000-000000000002');

do $$
begin
    begin
        insert into public.studio_screen_player_reader values
          ('10000000-0000-4000-8000-000000000001','floor','20000000-0000-4000-8000-000000000002');
        raise exception 'Cross-tenant member assignment accepted';
    exception when foreign_key_violation then null;
    end;
    begin
        update public.studio_screen set retired_at=null where screen_key='retired';
        raise exception 'Retired identity reactivated';
    exception when check_violation then null;
    end;
    begin
        delete from public.studio_screen where screen_key='other';
        raise exception 'Unreferenced screen identity could be deleted and reused';
    exception when check_violation then null;
    end;
end $$;

create role msf_studio_auth_fixture_reader nologin nosuperuser nobypassrls;
grant select on public.studio_screen, public.studio_tenant_scene_admin, public.studio_screen_player_reader
 to msf_studio_auth_fixture_reader;
set local role msf_studio_auth_fixture_reader;

do $$
declare
    a constant uuid := '10000000-0000-4000-8000-000000000001';
    b constant uuid := '20000000-0000-4000-8000-000000000001';
    publisher constant uuid := '10000000-0000-4000-8000-000000000002';
    player constant uuid := '10000000-0000-4000-8000-000000000003';
    visible text[];
begin
    if exists (select from public.studio_screen) then
        raise exception 'No-tenant reads must see no screens';
    end if;
    perform set_config('app.tenant_id',a::text,true);
    if exists (select from public.studio_screen where tenant_id=b) then
        raise exception 'RLS allowed the other tenant';
    end if;
    if not exists (select from public.studio_tenant_scene_admin where tenant_id=a and member_id=publisher)
            or exists (select from public.studio_tenant_scene_admin where tenant_id=a and member_id=player) then
        raise exception 'Publish grant not isolated to its member';
    end if;
    select array_agg(r.screen_key order by r.screen_key) into visible
      from public.studio_screen_player_reader r
      join public.studio_screen s on s.tenant_id=r.tenant_id and s.screen_key=r.screen_key
     where r.tenant_id=a and r.member_id=player and s.retired_at is null;
    if visible is distinct from array['floor'] then
        raise exception 'Player must see only its active exact-screen binding: %',visible;
    end if;
    if exists (select from public.studio_screen_player_reader where member_id=publisher) then
        raise exception 'Publishing must not imply Player read';
    end if;
    perform set_config('app.tenant_id',b::text,true);
    if exists (select from public.studio_screen_player_reader where member_id=player) then
        raise exception 'Same-name screen leaked a cross-tenant assignment';
    end if;
end $$;
rollback;
