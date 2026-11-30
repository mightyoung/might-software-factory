-- No grants or seed data. Studio authorization is independent of organization and ledger permissions.
create table public.studio_screen (
    tenant_id uuid not null references public.tenant(id) on delete restrict,
    screen_key varchar(64) not null check (screen_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
    retired_at timestamptz,
    primary key (tenant_id, screen_key)
);

create table public.studio_tenant_scene_admin (
    tenant_id uuid not null,
    member_id uuid not null,
    primary key (tenant_id, member_id),
    foreign key (tenant_id, member_id) references public.tenant_member(tenant_id, id) on delete restrict
);

create table public.studio_screen_player_reader (
    tenant_id uuid not null,
    screen_key varchar(64) not null,
    member_id uuid not null,
    primary key (tenant_id, screen_key, member_id),
    foreign key (tenant_id, screen_key) references public.studio_screen(tenant_id, screen_key) on delete restrict,
    foreign key (tenant_id, member_id) references public.tenant_member(tenant_id, id) on delete restrict
);

-- A retired identity cannot be reclaimed; publishing and reading both filter retired screens.
create function public.protect_studio_screen_identity() returns trigger language plpgsql as $$
begin
    if tg_op = 'DELETE' then
        raise exception 'Studio screen keys cannot be reused' using errcode = '23514';
    end if;
    if new.tenant_id is distinct from old.tenant_id or new.screen_key is distinct from old.screen_key
            or (old.retired_at is not null and new.retired_at is distinct from old.retired_at) then
        raise exception 'Studio screen identity and retirement are final' using errcode = '23514';
    end if;
    return new;
end $$;

create trigger studio_screen_fixed_identity before update or delete on public.studio_screen
    for each row execute function public.protect_studio_screen_identity();

revoke all on public.studio_screen, public.studio_tenant_scene_admin, public.studio_screen_player_reader from public;

do $$
declare relation text;
begin
    foreach relation in array array['studio_screen','studio_tenant_scene_admin','studio_screen_player_reader'] loop
        execute format('alter table public.%I enable row level security', relation);
        execute format('alter table public.%I force row level security', relation);
        execute format('create policy %I on public.%I using (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid) with check (tenant_id=nullif(current_setting(''app.tenant_id'',true),'''')::uuid)',
                       relation||'_tenant_isolation', relation);
    end loop;
end $$;
