-- No default managers, runtime grants or enrollment mechanism.
create table public.studio_access_manager (
    tenant_id uuid not null,
    member_id uuid not null,
    primary key (tenant_id, member_id),
    foreign key (tenant_id, member_id) references public.tenant_member(tenant_id, id) on delete restrict
);

revoke all on public.studio_access_manager from public;
alter table public.studio_access_manager enable row level security;
alter table public.studio_access_manager force row level security;
create policy studio_access_manager_tenant_isolation on public.studio_access_manager
    using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
