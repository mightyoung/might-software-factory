-- Dormant publication storage: no runtime grants or production seeds.
create table public.studio_publication (
    tenant_id uuid not null,
    screen_key varchar(64) not null,
    version bigint not null check (version > 0),
    canonical_sha256 varchar(64) not null,
    canonical_bytes bytea not null check (octet_length(canonical_bytes) between 1 and 262144),
    primary key (tenant_id,screen_key,version),
    foreign key (tenant_id,screen_key) references public.studio_screen(tenant_id,screen_key) on delete restrict,
    check (canonical_sha256 = pg_catalog.encode(pg_catalog.sha256(canonical_bytes),'hex'))
);

revoke all on public.studio_publication from public;
alter table public.studio_publication enable row level security;
alter table public.studio_publication force row level security;
create policy studio_publication_tenant_isolation on public.studio_publication
    using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

create function public.reject_studio_publication_mutation() returns trigger language plpgsql as $$
begin
    raise exception 'Studio publication is immutable' using errcode = '23514';
end $$;

create trigger studio_publication_immutable before update or delete or truncate on public.studio_publication
    for each statement execute function public.reject_studio_publication_mutation();
