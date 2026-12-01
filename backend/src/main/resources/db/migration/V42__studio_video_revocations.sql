-- Durable withdrawal delivery. No gateway addresses, credentials, runtime grants or seed data.
create table public.studio_video_revocation (
    tenant_id uuid not null references public.tenant(id) on delete restrict,
    event_id uuid not null,
    member_id uuid not null,
    source_ref varchar(36) not null check (source_ref ~ '^vid_[0-9a-f]{32}$'),
    revoked_epoch bigint not null check (revoked_epoch > 0),
    attempts integer not null default 0 check (attempts >= 0),
    next_attempt_at timestamptz not null default clock_timestamp(),
    primary key (tenant_id, event_id)
);

create index studio_video_revocation_due
    on public.studio_video_revocation(tenant_id, next_attempt_at, event_id);

revoke all on public.studio_video_revocation from public;
alter table public.studio_video_revocation enable row level security;
alter table public.studio_video_revocation force row level security;
create policy studio_video_revocation_tenant_isolation on public.studio_video_revocation
    using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
