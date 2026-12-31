-- TAGEX foundation: shared helpers every schema uses.
--
--   audit.change_log        one row per changed column, filled by audit.log_changes()
--   tagex.choices           allowed values of "single/multiple select" columns, any schema
--   tagex.check_choices()   trigger that enforces tagex.choices
--   tagex.append_only()     trigger that refuses UPDATE/DELETE (bypassed only by the copy tool)
--
-- Session settings the apps set per transaction (lib/db.js does this):
--   app.actor      email of the signed-in user, recorded in audit.change_log
--   app.migrating  'on' only inside the Airtable copy tool

create schema if not exists audit;
create schema if not exists tagex;

-- ── audit ────────────────────────────────────────────────────────────────────────────────────────
create table if not exists audit.change_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  schema_name text not null,
  table_name  text not null,
  row_id      text not null,
  op          text not null check (op in ('INSERT', 'UPDATE', 'DELETE')),
  column_name text,
  old_value   jsonb,
  new_value   jsonb,
  actor       text
);
create index if not exists change_log_row on audit.change_log (schema_name, table_name, row_id, at);

-- One row per changed column on UPDATE; one row per operation on INSERT/DELETE.
-- Columns listed in TG_ARGV are not logged (e.g. updated_at). Skipped entirely while migrating,
-- so copying history from Airtable does not invent a change log.
create or replace function audit.log_changes() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  o jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  n jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
  rid text := coalesce(n ->> 'id', o ->> 'id');
  who text := nullif(current_setting('app.actor', true), '');
  k text;
begin
  if coalesce(current_setting('app.migrating', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  if tg_op = 'UPDATE' then
    for k in select jsonb_object_keys(n) loop
      if k = any (tg_argv) then continue; end if;
      if (o -> k) is distinct from (n -> k) then
        insert into audit.change_log (schema_name, table_name, row_id, op, column_name, old_value, new_value, actor)
        values (tg_table_schema, tg_table_name, rid, 'UPDATE', k, o -> k, n -> k, who);
      end if;
    end loop;
  else
    insert into audit.change_log (schema_name, table_name, row_id, op, old_value, new_value, actor)
    values (tg_table_schema, tg_table_name, rid, tg_op, o, n, who);
  end if;
  return coalesce(new, old);
end $$;

-- ── select choices ───────────────────────────────────────────────────────────────────────────────
create table if not exists tagex.choices (
  schema_name text not null,
  table_name  text not null,
  column_name text not null,
  value       text not null,
  sort        int  not null default 0,
  active      boolean not null default true,   -- retired values stay valid on old rows only
  primary key (schema_name, table_name, column_name, value)
);

-- Every column that has rows in tagex.choices must hold one of them (text) or only them (text[]).
-- An inactive choice is refused on INSERT and on a CHANGE to that column, but an old row keeping it is fine.
create or replace function tagex.check_choices() returns trigger
language plpgsql set search_path = '' as $$
declare
  n jsonb := to_jsonb(new);
  o jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) end;
  c record;
  v text;
begin
  for c in
    select distinct column_name from tagex.choices
    where schema_name = tg_table_schema and table_name = tg_table_name
  loop
    if (n -> c.column_name) is null or jsonb_typeof(n -> c.column_name) = 'null' then continue; end if;
    if o is not null and (o -> c.column_name) = (n -> c.column_name) then continue; end if;
    for v in
      select x from jsonb_array_elements_text(
        case jsonb_typeof(n -> c.column_name) when 'array' then n -> c.column_name
             else jsonb_build_array(n -> c.column_name) end) as x
    loop
      if not exists (
        select 1 from tagex.choices ch
        where ch.schema_name = tg_table_schema and ch.table_name = tg_table_name
          and ch.column_name = c.column_name and ch.value = v
          and (ch.active or coalesce(current_setting('app.migrating', true), '') = 'on')
      ) then
        raise exception 'Value "%" is not an allowed choice for %.%.%', v, tg_table_schema, tg_table_name, c.column_name
          using errcode = 'check_violation';
      end if;
    end loop;
  end loop;
  return new;
end $$;

-- ── append-only tables ───────────────────────────────────────────────────────────────────────────
-- Grants already stop the app roles; this also stops the owner, except inside the copy tool.
create or replace function tagex.append_only() returns trigger
language plpgsql set search_path = '' as $$
begin
  if coalesce(current_setting('app.migrating', true), '') = 'on' then
    return coalesce(new, old);
  end if;
  raise exception '%.% is append-only: % is not allowed', tg_table_schema, tg_table_name, tg_op
    using errcode = 'insufficient_privilege';
end $$;

-- ── updated_at ───────────────────────────────────────────────────────────────────────────────────
create or replace function tagex.touch_updated_at() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- Nothing of ours is for PUBLIC: functions are executable by PUBLIC by default, so take that back.
revoke all on schema audit, tagex from public;
revoke execute on all functions in schema audit, tagex from public;
