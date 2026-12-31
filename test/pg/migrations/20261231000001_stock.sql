-- Palladium stock master (was Airtable base appeEsQofgu9tgngN).
--
-- rec_id is the id the apps see. It is the Airtable record id for copied rows and a made-up one of the
-- same shape (rec + 14 characters) for new rows. Other bases already store these ids (a supplier
-- quote's "Supplier Key", for one) and the apps check their shape, so they must keep working.
-- Links between tables are held as rec_id for the same reason, and are now enforced.

do $$
declare r text;
begin
  foreach r in array array['app_delivery', 'app_scheduler', 'app_residential'] loop
    if not exists (select 1 from pg_roles where rolname = r) then execute format('create role %I nologin', r); end if;
  end loop;
end $$;

create schema if not exists stock;

-- ── items: PALLADIUM STOCK ───────────────────────────────────────────────────────────────────────
-- The code is NOT unique yet: on 31 Dec 2026 four codes were on two rows each and 20 rows had none.
-- Once those are settled a later migration adds the unique index.
create table stock.items (
  id                        uuid primary key default gen_random_uuid(),
  airtable_id               text unique,
  rec_id                    text generated always as (coalesce(airtable_id, 'rec' || left(replace(id::text, '-', ''), 14))) stored unique,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  palladium_stock_code      text,
  legacy_stock_code         text,
  product_name              text,
  short_description         text,
  long_description          text,
  manufacturer              text,
  brand                     text,
  manufacturer_part_number  text,
  barcode                   text,
  main_category             text,
  sub_category              text,
  product_group             text,
  department                text,
  stock_type                text,
  electrical_classification text,
  unit_of_measure           text,
  current_stock             numeric,   -- Palladium's: only the sync writes it (agent.js), as before
  minimum_stock             numeric,
  maximum_stock             numeric,
  reorder_level             numeric,
  safety_stock              numeric,
  lead_time_days            numeric,
  storage_location          text,
  bin_number                text,
  warehouse                 text,
  preferred_supplier        text,
  last_purchased_from       text,      -- Palladium's, to price_last_updated
  last_purchase_date        date,
  last_po_number            text,
  last_purchase_price       numeric(14,2),
  selling_price             numeric(14,2),
  price_last_updated        date,
  inventory_unit_cost       numeric(14,2),
  inventory_cost_updated    date,
  certifications            text,
  sabs_approved             boolean not null default false,
  warranty                  text,
  country_of_origin         text,
  vat_applicable            boolean not null default false,
  vat_rate                  numeric,   -- 0.15 = 15%
  import_item               boolean not null default false,
  currency                  text,
  exchange_rate             numeric,
  status                    text,
  replacement_item          boolean not null default false,
  replaced_by               text references stock.items (rec_id) deferrable initially deferred,
  palladium_master_status   text,
  master_match_note         text
);
create index items_code        on stock.items (upper(btrim(palladium_stock_code)));
create index items_replaced_by on stock.items (replaced_by) where replaced_by is not null;

-- ── supplier price lists: PA Electrical, ROMOR and Century Electrical, one table ─────────────────
create table stock.supplier_items (
  id                       uuid primary key default gen_random_uuid(),
  airtable_id              text unique,
  rec_id                   text generated always as (coalesce(airtable_id, 'rec' || left(replace(id::text, '-', ''), 14))) stored unique,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  supplier                 text not null check (supplier in ('PA Electrical', 'ROMOR', 'Century Electrical')),
  supplier_stock_code      text not null,
  supplier_catalogue_code  text,        -- ROMOR's own code; supplier_stock_code holds TAGEX's ROMOR-00xx
  supplier_description     text,
  manufacturer             text,
  manufacturer_part_number text,
  supplier_barcode         text,
  pack_size                text,
  pack_quantity            numeric,
  minimum_order_quantity   numeric,
  unit                     text,
  category                 text,
  sub_category             text,
  list_price               numeric(14,2),
  discount                 numeric,     -- 0.1 = 10%
  vat_inclusive            boolean not null default false,
  currency                 text,
  availability             text,
  stock_level              numeric,
  lead_time_days           numeric,
  delivery_days            numeric,
  price_effective_date     date,
  price_expiry_date        date,
  price_list_version       text,
  supplier_website         text,
  sales_representative     text,
  representative_email     text,
  representative_phone     text,
  notes                    text,
  import_batch_number      text,
  date_imported            date,
  last_updated             date,
  status                   text,
  mapping_status           text,
  supplier_bin_location    text,
  source_invoice_number    text,
  source_invoice_date      date,
  source_po_number         text,
  source_quote_number      text,
  source_quote_date        date,
  type                     text,
  size                     text,
  cores                    numeric,
  rating                   text,
  poles                    text,
  material                 text,
  variant_family           text,
  price_variance_note      text,
  -- Airtable: IF({List Price}, {List Price} * (1 - discount)); a 0 or blank price has no net price
  net_price                numeric generated always as (nullif(list_price, 0) * (1 - coalesce(discount, 0))) stored,
  price_per_unit           numeric generated always as
    (nullif(list_price, 0) * (1 - coalesce(discount, 0)) / coalesce(nullif(pack_quantity, 0), 1)) stored,
  unique (supplier, supplier_stock_code)
);

-- One supplier item can stand for several stock items (ROMOR has one on five).
create table stock.supplier_item_links (
  supplier_item text not null references stock.supplier_items (rec_id),
  item          text not null references stock.items (rec_id),
  primary key (supplier_item, item)
);
create index supplier_item_links_item on stock.supplier_item_links (item);

-- ── price history: append-only ───────────────────────────────────────────────────────────────────
create table stock.price_history (
  id               uuid primary key default gen_random_uuid(),
  airtable_id      text unique,
  created_at       timestamptz not null default now(),
  price_history_id text,
  date             date,
  supplier         text,
  supplier_item    text references stock.supplier_items (rec_id),
  item             text references stock.items (rec_id),
  old_price        numeric,
  new_price        numeric,
  import_batch     text
);

-- ── import log and column mapping ────────────────────────────────────────────────────────────────
create table stock.import_log (
  id                 uuid primary key default gen_random_uuid(),
  airtable_id        text unique,
  rec_id             text generated always as (coalesce(airtable_id, 'rec' || left(replace(id::text, '-', ''), 14))) stored unique,
  created_at         timestamptz not null default now(),
  import_number      text not null,
  supplier           text,
  date               date,
  user_name          text,
  filename           text,
  rows_imported      numeric,
  rows_updated       numeric,
  rows_created       numeric,
  rows_rejected      numeric,
  status             text,
  duration_seconds   numeric,
  notes              text,
  rollback_available boolean not null default false
);
create table stock.import_log_items (
  import_log text not null references stock.import_log (rec_id),
  item       text not null references stock.items (rec_id),
  primary key (import_log, item)
);
create table stock.import_column_mapping (
  id                   uuid primary key default gen_random_uuid(),
  airtable_id          text unique,
  created_at           timestamptz not null default now(),
  source_column_name   text not null,
  supplier             text,
  source_document_type text,
  maps_to_field        text,
  notes                text,
  confirmed_from_file  text,
  sequence             numeric
);

-- ── suppliers: who TAGEX buys from (TAGEX BOM quotes) ────────────────────────────────────────────
create table stock.suppliers (
  id             uuid primary key default gen_random_uuid(),
  airtable_id    text unique,
  rec_id         text generated always as (coalesce(airtable_id, 'rec' || left(replace(id::text, '-', ''), 14))) stored unique,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  supplier_name  text not null,
  short_code     text,
  contact_person text,
  email          text,
  phone          text,
  vat_number     text,
  payment_terms  text,
  active         boolean not null default false,
  notes          text,
  created_by_app text,
  created_at_app timestamptz            -- the app's own "Created At" field
);

-- ── other requests ───────────────────────────────────────────────────────────────────────────────
create table stock.other_requests (
  id                  uuid primary key default gen_random_uuid(),
  airtable_id         text unique,
  rec_id              text generated always as (coalesce(airtable_id, 'rec' || left(replace(id::text, '-', ''), 14))) stored unique,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  request_number      text not null unique check (request_number ~ '^OR-\d{4}-\d{5}$'),
  requested_by        text,
  requested_by_app    text,
  requested_at        timestamptz,
  needed_by           date,
  priority            text,
  deliver_to          text,
  reason_notes        text,
  request_status      text,
  submitted_at        timestamptz,
  handled_by          text,
  response            text,
  picking_slip_number text
);
create table stock.other_request_lines (
  id                   uuid primary key default gen_random_uuid(),
  airtable_id          text unique,
  rec_id               text generated always as (coalesce(airtable_id, 'rec' || left(replace(id::text, '-', ''), 14))) stored unique,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  line_ref             text,
  other_request        text not null references stock.other_requests (rec_id),
  line_no              numeric,
  category             text,
  description          text,
  size_spec            text,
  palladium_stock_code text,
  qty                  numeric,
  unit                 text
);
create index other_request_lines_request on stock.other_request_lines (other_request);
-- Pictures of an item, up to ten. Added, never changed or removed.
create table stock.other_request_photos (
  id           uuid primary key default gen_random_uuid(),
  airtable_id  text unique,             -- the Airtable attachment id (att…)
  created_at   timestamptz not null default now(),
  line         text not null references stock.other_request_lines (rec_id),
  position     int not null default 0,
  filename     text not null,
  content_type text,
  size_bytes   bigint,
  sha256       text not null,
  storage_path text not null
);
create index other_request_photos_line on stock.other_request_photos (line);

-- ── views: what Airtable worked out ──────────────────────────────────────────────────────────────
-- Airtable shows 0 for Lowest/Highest when no supplier has a price; here that is blank.
create view stock.items_v with (security_invoker = true) as
select i.*, p.pa_price_per_unit, p.romor_price_per_unit, p.century_price_per_unit,
       least(p.pa_price_per_unit, p.romor_price_per_unit, p.century_price_per_unit)    as lowest_supplier_price,
       greatest(p.pa_price_per_unit, p.romor_price_per_unit, p.century_price_per_unit) as highest_supplier_price,
       (select avg(x) from unnest(array[p.pa_price_per_unit, p.romor_price_per_unit, p.century_price_per_unit]) x) as average_supplier_price,
       case i.preferred_supplier when 'PA Electrical' then p.pa_price_per_unit
                                 when 'ROMOR' then p.romor_price_per_unit
                                 when 'Century Electrical' then p.century_price_per_unit end as preferred_supplier_price,
       (nullif(i.selling_price, 0) - nullif(i.last_purchase_price, 0)) / nullif(i.last_purchase_price, 0) * 100 as markup_pct,
       (nullif(i.selling_price, 0) - nullif(i.last_purchase_price, 0)) / nullif(i.selling_price, 0) * 100       as margin_pct
from stock.items i
left join lateral (
  select min(s.price_per_unit) filter (where s.supplier = 'PA Electrical')      as pa_price_per_unit,
         min(s.price_per_unit) filter (where s.supplier = 'ROMOR')              as romor_price_per_unit,
         min(s.price_per_unit) filter (where s.supplier = 'Century Electrical') as century_price_per_unit
  from stock.supplier_item_links l join stock.supplier_items s on s.rec_id = l.supplier_item
  where l.item = i.rec_id
) p on true;

create view stock.other_request_lines_v with (security_invoker = true) as
select l.*, r.requested_by_app,
       coalesce(trim_scale(l.qty)::text, '') || ' ' || coalesce(l.unit, '') || ' x ' || coalesce(l.description, '')
         || case when coalesce(l.size_spec, '') <> '' then ' (' || l.size_spec || ')' else '' end
         || ' [' || coalesce(l.category, '') || ']'
         || case when coalesce(l.palladium_stock_code, '') <> '' then ' ' || l.palladium_stock_code else '' end as line_summary
from stock.other_request_lines l join stock.other_requests r on r.rec_id = l.other_request;

create view stock.other_requests_v with (security_invoker = true) as
select r.*,
       (select string_agg(l.line_summary, E'\n' order by l.line_no, l.created_at)
          from stock.other_request_lines_v l where l.other_request = r.rec_id) as items,
       (select count(*)::int from stock.other_request_photos p
          join stock.other_request_lines l on l.rec_id = p.line where l.other_request = r.rec_id) as photo_count
from stock.other_requests r;

-- ── what three pairs of Airtable automations did ─────────────────────────────────────────────────
-- "Log Price Change": a changed net price goes into price_history. OLD is known here, so the
-- "Last Known Net Price" helper field is gone.
create function stock.log_price_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(current_setting('app.migrating', true), '') = 'on' then return null; end if;
  insert into stock.price_history (date, supplier, supplier_item, old_price, new_price, import_batch)
  values ((now() at time zone 'Africa/Johannesburg')::date, new.supplier, new.rec_id, old.net_price, new.net_price, new.import_batch_number);
  return null;
end $$;
create trigger supplier_items_price after update on stock.supplier_items
  for each row when (old.net_price is distinct from new.net_price) execute function stock.log_price_change();

-- "Flag Unmatched Items": an item tied to no stock item goes to Pending Review. Judged when the
-- transaction ends, so an item and its link may be saved together in either order.
create function stock.flag_unmatched() returns trigger
language plpgsql security definer set search_path = '' as $$
declare rid text := case when tg_table_name = 'supplier_items' then to_jsonb(new) ->> 'rec_id' else to_jsonb(old) ->> 'supplier_item' end;
begin
  if coalesce(current_setting('app.migrating', true), '') = 'on' then return null; end if;
  if not exists (select 1 from stock.supplier_item_links l where l.supplier_item = rid) then
    update stock.supplier_items set status = 'Pending Review' where rec_id = rid and status is distinct from 'Pending Review';
  end if;
  return null;
end $$;
create constraint trigger supplier_items_unmatched after insert on stock.supplier_items
  deferrable initially deferred for each row execute function stock.flag_unmatched();
create constraint trigger supplier_item_links_unmatched after delete on stock.supplier_item_links
  deferrable initially deferred for each row execute function stock.flag_unmatched();
-- The seventh, the email to Shantell when an Other Request is submitted, is sent by the delivery app.

revoke execute on function stock.log_price_change(), stock.flag_unmatched() from public;

-- ── shared triggers ──────────────────────────────────────────────────────────────────────────────
do $$
declare t text;
begin
  foreach t in array array['items', 'supplier_items', 'price_history', 'import_log', 'import_column_mapping', 'other_requests', 'other_request_lines'] loop
    execute format('create trigger %I before insert or update on stock.%I for each row execute function tagex.check_choices()', t || '_choices', t);
  end loop;
  foreach t in array array['items', 'supplier_items', 'suppliers', 'other_requests', 'other_request_lines'] loop
    execute format('create trigger %I before update on stock.%I for each row execute function tagex.touch_updated_at()', t || '_touch', t);
    execute format('create trigger %I after insert or update or delete on stock.%I for each row execute function audit.log_changes(''updated_at'')', t || '_audit', t);
  end loop;
  foreach t in array array['price_history', 'other_request_photos'] loop
    execute format('create trigger %I before update or delete on stock.%I for each row execute function tagex.append_only()', t || '_append_only', t);
  end loop;
end $$;

-- ── access ───────────────────────────────────────────────────────────────────────────────────────
-- The apps' own rules (who may edit the catalogue, who sees costs, what the Palladium sync may
-- write) stay in the apps, as now. No app may delete anything here.
do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'stock' loop
    execute format('alter table stock.%I enable row level security', t);
    execute format('create policy apps on stock.%I for all to app_delivery, app_residential using (true) with check (true)', t);
    execute format('create policy readers on stock.%I for select to app_scheduler using (true)', t);
  end loop;
end $$;
revoke all on schema stock from public;
grant usage on schema stock, tagex to app_delivery, app_residential, app_scheduler;
grant select on tagex.choices to app_delivery, app_residential, app_scheduler;
grant select on stock.items, stock.supplier_items, stock.supplier_item_links, stock.items_v to app_delivery, app_residential, app_scheduler;
grant select on stock.suppliers, stock.other_requests, stock.other_request_lines, stock.other_request_photos,
                stock.other_requests_v, stock.other_request_lines_v to app_delivery, app_residential;
grant insert, update on stock.items, stock.suppliers, stock.other_requests, stock.other_request_lines to app_delivery, app_residential;
grant insert on stock.other_request_photos to app_delivery, app_residential;
