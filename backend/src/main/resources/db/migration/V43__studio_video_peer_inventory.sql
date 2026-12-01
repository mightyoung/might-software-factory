-- Durable, opaque viewer inventory. No gateway addresses, credentials, runtime grants or seed data.
create table public.studio_video_peer_fence (
    tenant_id uuid not null references public.tenant(id) on delete restrict,
    member_id uuid not null,
    source_ref varchar(36) not null check (source_ref ~ '^vid_[0-9a-f]{32}$'),
    cutoff_epoch bigint not null default 0 check (cutoff_epoch >= 0),
    primary key (tenant_id, member_id, source_ref)
);

create table public.studio_video_peer (
    tenant_id uuid not null,
    peer_id uuid not null,
    member_id uuid not null,
    source_ref varchar(36) not null,
    member_epoch bigint not null check (member_epoch >= 0),
    expires_at timestamptz not null,
    closing boolean not null default false,
    primary key (tenant_id, peer_id),
    foreign key (tenant_id, member_id, source_ref)
        references public.studio_video_peer_fence(tenant_id, member_id, source_ref) on delete restrict
);

create index studio_video_peer_scope_epoch
    on public.studio_video_peer(tenant_id, member_id, source_ref, member_epoch);
create index studio_video_peer_expiry
    on public.studio_video_peer(tenant_id, expires_at, peer_id);

revoke all on public.studio_video_peer_fence, public.studio_video_peer from public;
alter table public.studio_video_peer_fence enable row level security;
alter table public.studio_video_peer_fence force row level security;
create policy studio_video_peer_fence_tenant_isolation on public.studio_video_peer_fence
    using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
alter table public.studio_video_peer enable row level security;
alter table public.studio_video_peer force row level security;
create policy studio_video_peer_tenant_isolation on public.studio_video_peer
    using (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    with check (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
