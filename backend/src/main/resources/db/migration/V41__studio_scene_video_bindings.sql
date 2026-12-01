-- Standalone scene plane only. No runtime grants, source enrollment, endpoints or seed data.
-- The registry stores opaque identities, never a locator or credential.
create table public.studio_video_source (
    tenant_id uuid not null references public.tenant(id) on delete restrict,
    source_ref varchar(36) not null check (source_ref ~ '^vid_[0-9a-f]{32}$'),
    retired_at timestamptz,
    primary key (tenant_id, source_ref)
);

create table public.studio_video_source_reader (
    tenant_id uuid not null,
    source_ref varchar(36) not null,
    member_id uuid not null,
    primary key (tenant_id, source_ref, member_id),
    foreign key (tenant_id, source_ref) references public.studio_video_source(tenant_id, source_ref) on delete restrict,
    foreign key (tenant_id, member_id) references public.tenant_member(tenant_id, id) on delete restrict
);

-- The schema models one standalone plane per publication. Model-face slots are a separate contract.
create table public.studio_scene_video_binding (
    tenant_id uuid not null,
    screen_key varchar(64) not null,
    version bigint not null,
    source_ref varchar(36) not null,
    primary key (tenant_id, screen_key, version),
    foreign key (tenant_id, screen_key, version)
        references public.studio_publication(tenant_id, screen_key, version) on delete restrict,
    foreign key (tenant_id, source_ref) references public.studio_video_source(tenant_id, source_ref) on delete restrict
);
create index studio_scene_video_binding_source on public.studio_scene_video_binding(tenant_id, source_ref);
create index studio_video_source_reader_member on public.studio_video_source_reader(tenant_id, member_id);

-- A new binding requires a different release. Revocation affects access, not historical identity.
create trigger studio_scene_video_binding_immutable before update or delete or truncate on public.studio_scene_video_binding
    for each statement execute function public.reject_studio_publication_mutation();

revoke all on public.studio_video_source, public.studio_video_source_reader, public.studio_scene_video_binding from public;
do $$
declare relation text;
begin
    foreach relation in array array['studio_video_source','studio_video_source_reader','studio_scene_video_binding'] loop
        execute format('alter table public.%I enable row level security', relation);
        execute format('alter table public.%I force row level security', relation);
        execute format('create policy %I on public.%I using (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid) with check (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid)',
                       relation||'_tenant_isolation', relation);
    end loop;
end $$;
