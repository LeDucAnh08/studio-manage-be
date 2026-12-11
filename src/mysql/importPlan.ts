import { createHash } from 'node:crypto';
import { json, identifier, type SqlUnit } from './database';
import { preflight, sourceId, type MigrationChoices } from './preflight';
import type { SourceSnapshot } from './sourceSnapshot';

export type ImportRef = { $ref: string };
export interface ImportAlias {
  collection: string;
  sourceId: string;
  path: string;
  table: string;
}
export interface ImportRow {
  key: string;
  table: string;
  data: Record<string, any>;
  pk: string | null;
  aliases: ImportAlias[];
  referenceData?: boolean;
}
const aliasKey = (collection: string, id: string, table: string, path = '') =>
  JSON.stringify([collection, id, path, table]);
export class ImportPlan {
  readonly rows: ImportRow[] = [];
  readonly updates: { row: ImportRef; data: Record<string, any> }[] = [];
  readonly aliases = new Map<string, string>();
  readonly byKey = new Map<string, ImportRow>();
  add(
    collection: string,
    source: any,
    table: string,
    data: Record<string, any>,
    path = '',
    pk: string | null = 'id',
    referenceData = false,
    mapIdentity = true,
  ): ImportRef {
    const id = sourceId(source),
      key = aliasKey(collection, id, table, path);
    if (this.byKey.has(key)) throw new Error('Duplicate import row identity: ' + key);
    const row: ImportRow = { key, table, data, pk, referenceData, aliases: [] };
    this.rows.push(row);
    this.byKey.set(key, row);
    if (pk && id && mapIdentity) this.alias({ $ref: key }, collection, id, table, path);
    return { $ref: key };
  }
  alias(target: ImportRef, collection: string, id: string, table: string, path = '') {
    const key = aliasKey(collection, id, table, path),
      existing = this.aliases.get(key);
    if (existing && existing !== target.$ref) throw new Error('Ambiguous source identity: ' + key);
    this.aliases.set(key, target.$ref);
    const row = this.byKey.get(target.$ref);
    if (!row) throw new Error('Alias target missing');
    if (!row.aliases.some((a) => aliasKey(a.collection, a.sourceId, a.table, a.path) === key))
      row.aliases.push({ collection, sourceId: id, table, path });
  }
  ref(collection: string, value: any, table: string, path = ''): ImportRef | null {
    if (value === undefined || value === null) return null;
    return { $ref: aliasKey(collection, sourceId(value), table, path) };
  }
  target(reference: ImportRef): string {
    const key = this.aliases.get(reference.$ref) || reference.$ref;
    if (!this.byKey.has(key)) throw new Error('Unresolved source reference: ' + reference.$ref);
    return key;
  }
  ordered() {
    const pending = [...this.rows],
      done = new Set<string>(),
      result: ImportRow[] = [];
    while (pending.length) {
      let progressed = false;
      for (let index = 0; index < pending.length; ) {
        const row = pending[index];
        const refs = Object.values(row.data).filter(
          (v): v is ImportRef => !!v && typeof v === 'object' && typeof v.$ref === 'string',
        );
        if (refs.every((value) => done.has(this.target(value)))) {
          result.push(row);
          done.add(row.key);
          pending.splice(index, 1);
          progressed = true;
        } else index++;
      }
      if (!progressed)
        throw new Error('Import dependency cycle; defer cyclic pointer updates explicitly');
    }
    for (const update of this.updates) {
      this.target(update.row);
      for (const value of Object.values(update.data))
        if (value && typeof value === 'object' && value.$ref) this.target(value);
    }
    return result;
  }
}
export const sourceTime = (value: any) =>
  value === undefined || value === null ? null : new Date(value);
export function calendarDate(value: any): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  if (!Number.isFinite(+date)) throw new Error('Invalid source calendar date');
  return new Date(+date + 7 * 3600000).toISOString().slice(0, 10);
}
export function sourceFields(
  source: any,
  fields: Record<string, string>,
  defaults: Record<string, unknown> = {},
) {
  return Object.fromEntries(
    Object.entries(fields).map(([target, field]) => {
      let value = field.split('.').reduce((object, key) => object?.[key], source);
      if (value === undefined) value = defaults[target] ?? null;
      return [target, value];
    }),
  );
}
export function catalogImport(snapshot: SourceSnapshot, choices: MigrationChoices = {}) {
  const report = preflight(snapshot, choices);
  if (!report.ready) throw new Error('Source preflight has unresolved issues');
  const plan = new ImportPlan(),
    all = (name: string) => snapshot.collections[name] || [];
  const ref = (collection: string, value: any, table: string) => plan.ref(collection, value, table);
  for (const row of all('roles'))
    plan.add(
      'roles',
      row,
      'roles',
      {
        id: Number(sourceId(row)),
        name: row.name,
        description: row.description ?? null,
        created_at: sourceTime(row.createdAt),
        updated_at: sourceTime(row.updatedAt),
      },
      '',
      'id',
      true,
    );
  for (const row of all('users'))
    plan.add('users', row, 'users', {
      role_id: row.roles[0],
      username: row.username,
      name: row.name ?? null,
      password_hash: row.password,
      email: row.email ?? null,
      email_verified_at: sourceTime(row.emailVerifiedAt),
      verification_token_hash: row.emailVerification?.tokenHash ?? null,
      verification_expires_at: sourceTime(row.emailVerification?.expiresAt),
      verification_requested_at: sourceTime(row.emailVerification?.requestedAt),
      verification_window_at: sourceTime(row.emailVerification?.windowAt),
      verification_count: row.emailVerification?.count ?? null,
      notification_read_at: sourceTime(row.notificationReadAt),
      is_active: row.isActive !== false,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
  for (const row of all('classes'))
    plan.add('classes', row, 'classYearbook', {
      ...sourceFields(
        row,
        {
          class_name: 'className',
          school: 'school',
          contact_name: 'contactName',
          contact_phone: 'contactPhone',
          contact_address: 'contactAddress',
          total: 'total',
          total_male: 'totalMale',
          total_female: 'totalFemale',
          notes: 'notes',
        },
        { total: 0, total_male: 0, total_female: 0 },
      ),
      created_by: ref('users', row.createdBy, 'users'),
      access_token_hash: row.publicAccessToken
        ? createHash('sha256').update(row.publicAccessToken).digest('hex')
        : null,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
  for (const row of all('costumetypes'))
    plan.add('costumetypes', row, 'costume_types', {
      name: row.name,
      description: row.description ?? null,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
  for (const row of all('costumes')) {
    const costume = plan.add('costumes', row, 'costumes', {
      name: row.name,
      description: row.description ?? null,
      costume_type_id: ref('costumetypes', row.type, 'costume_types'),
      image_url: row.imageUrl ?? null,
      gender: row.gender || 'unisex',
      item_kind: row.itemKind || 'clothing',
      is_rental_item: !!row.isRentalItem,
      rental_price: row.rentalPrice ?? 0,
      rental_daily_price: row.rentalDailyPrice ?? null,
      rental_security_deposit: row.rentalSecurityDeposit ?? null,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
    for (const inventory of row.inventory || [])
      plan.add(
        'costumes',
        row,
        'costume_inventory',
        {
          costume_id: costume,
          size: inventory.size,
          condition: inventory.condition,
          quantity: inventory.quantity,
        },
        'inventory:' + inventory.size + ':' + inventory.condition,
      );
  }
  for (const row of all('packages')) {
    const detail = all('package_details').find(
      (value) => sourceId(value.package) === sourceId(row),
    );
    const detailKeys = [
      'audience',
      'deliverables',
      'shootScope',
      'pricingConditions',
      'benefits',
      'exclusions',
      'itinerary',
      'process',
      'extraCosts',
      'preparationNotes',
      'depositPolicy',
      'cancellationPolicy',
      'priceNotes',
      'gallery',
    ];
    const pkg = plan.add('packages', row, 'yearbook_packages', {
      ...sourceFields(
        row,
        {
          name: 'name',
          price_per_member: 'pricePerMember',
          deposit_percent: 'depositPercent',
          deposit_hold_hours: 'depositHoldHours',
          duration: 'duration',
          crew_ratio: 'crewRatio',
          editing_scope: 'editingScope',
          delivery_days: 'deliveryDays',
          students_per_crew: 'studentsPerCrew',
          description: 'description',
          is_popular: 'isPopular',
        },
        { deposit_percent: 30, deposit_hold_hours: 24, is_popular: false },
      ),
      details: detail
        ? json(
            Object.fromEntries(
              detailKeys
                .filter((key) => detail[key] !== undefined)
                .map((key) => [key, detail[key]]),
            ),
          )
        : null,
      details_version: row.detailsVersion ?? 0,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
    if (detail) {
      if ((detail.version || 0) !== (row.detailsVersion || 0))
        throw new Error('Package detail version mismatch');
      plan.alias(pkg, 'package_details', sourceId(detail), 'yearbook_packages');
    }
    for (const type of row.costumes || [])
      plan.add(
        'packages',
        row,
        'yearbook_package_costume_types',
        { package_id: pkg, costume_type_id: ref('costumetypes', type, 'costume_types') },
        'costumeType:' + sourceId(type),
        null,
      );
  }
  for (const row of all('concepts')) {
    const detail = all('concept_details').find(
      (value) => sourceId(value) === report.canonicalConceptPackages[sourceId(row)],
    )!;
    const contentKeys = ['introduction', 'studioSupport', 'delivery', 'showcase', 'decor'];
    const concept = plan.add('concepts', row, 'concepts', {
      ...sourceFields(row, {
        name: 'name',
        description: 'description',
        cover_url: 'coverUrl',
        story: 'story',
        style_summary: 'styleSummary',
        audience: 'audience',
        setting: 'setting',
        wardrobe_guidance: 'wardrobeGuidance',
        preparation: 'preparation',
      }),
      gallery: json(row.gallery || []),
      service_image_url: detail.imageUrl ?? null,
      content: json({
        ...Object.fromEntries(
          contentKeys.filter((key) => detail[key] !== undefined).map((key) => [key, detail[key]]),
        ),
        serviceName: detail.name,
      }),
      price: detail.price,
      duration_minutes: detail.durationMinutes,
      max_people: detail.maxPeople,
      retouch_quota: detail.retouchQuota,
      extra_photo_price: detail.extraPhotoPrice,
      costume_count: detail.costumeCount ?? 0,
      active: row.active !== false && detail.active !== false,
      version: detail.version ?? 0,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
    for (const old of all('concept_details').filter(
      (value) => sourceId(value.concept) === sourceId(row),
    ))
      plan.alias(concept, 'concept_details', sourceId(old), 'concepts');
    plan.alias(concept, 'concept_details', sourceId(detail), 'concepts', 'catalog_current');
    for (const type of detail.costumeTypes || [])
      plan.add(
        'concept_details',
        detail,
        'concept_costume_types',
        { concept_id: concept, costume_type_id: ref('costumetypes', type, 'costume_types') },
        'costumeType:' + sourceId(type),
        null,
      );
  }
  const contentFields = [
    'bio',
    'portraitUrl',
    'coverUrl',
    'title',
    'tagline',
    'story',
    'specialty',
    'style',
    'guidance',
    'philosophy',
    'approach',
    'audience',
    'milestones',
  ];
  for (const row of all('photographerprofiles')) {
    const profile = plan.add('photographerprofiles', row, 'photographer_profiles', {
      photographer_id: ref('users', row.photographer, 'users'),
      published: false,
      revision: row.revision ?? 0,
      published_revision: row.publishedRevision ?? 0,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
    for (const concept of row.concepts || [])
      plan.add(
        'photographerprofiles',
        row,
        'photographer_concepts',
        { profile_id: profile, concept_id: ref('concepts', concept, 'concepts') },
        'concept:' + sourceId(concept),
        null,
      );
    const addContent = (source: any, state: string, revision: number, path: string) => {
      const content = plan.add(
        'photographerprofiles',
        row,
        'photographer_profile_contents',
        {
          profile_id: profile,
          revision,
          state,
          content: json(
            Object.fromEntries(
              contentFields
                .filter((key) => source[key] !== undefined)
                .map((key) => [key, source[key]]),
            ),
          ),
          created_at: null,
          updated_at: sourceTime(row.updatedAt),
        },
        path,
      );
      for (const [position, image] of (source.portfolio || []).entries())
        plan.add(
          'photographerprofiles',
          row,
          'photographer_portfolio_images',
          {
            content_id: content,
            concept_id: ref('concepts', image.concept, 'concepts'),
            url: image.url,
            caption: image.caption ?? null,
            permitted: image.permitted === true,
            position,
          },
          path + ':image:' + position,
        );
      return content;
    };
    if (row.published) {
      const published = addContent(row, 'legacy_published', row.publishedRevision ?? 0, 'public');
      plan.updates.push({
        row: profile,
        data: {
          published: true,
          published_content_id: published,
          published_revision: row.publishedRevision ?? 0,
        },
      });
    }
    if (row.draft) {
      if (!row.published || row.revision !== row.publishedRevision)
        addContent(row.draft, 'draft', row.revision ?? 0, 'draft');
    } else if (!row.published) addContent(row, 'draft', row.revision ?? 0, 'draft');
  }
  for (const row of all('photographerunavailabilities'))
    plan.add('photographerunavailabilities', row, 'photographer_unavailability', {
      photographer_id: ref('users', row.photographer, 'users'),
      start_at: sourceTime(row.startAt),
      end_at: sourceTime(row.endAt),
      note: row.note ?? null,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
  for (const row of all('categories'))
    plan.add('categories', row, 'finance_categories', {
      name: row.name,
      type: row.type,
      is_default: !!row.isDefault,
      created_by: choices.orphanCategoryCreators?.has(sourceId(row))
        ? null
        : ref('users', row.createdBy, 'users'),
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
  return plan;
}

export async function loadImportPlan(unit: SqlUnit, plan: ImportPlan) {
  const ordered = plan.ordered();
  const existing = await unit.one<{ users: number; orders: number }>(
    'SELECT (SELECT COUNT(*) FROM users) AS users,(SELECT COUNT(*) FROM orders) AS orders',
  );
  if (Number(existing?.users) || Number(existing?.orders))
    throw new Error('Import target already contains business data; no automatic overwrite');
  const tables = await unit.rows<{ name: string }>(
    'SELECT TABLE_NAME AS name FROM information_schema.tables WHERE table_schema=DATABASE()',
  );
  const nonempty = await unit.rows<{ name: string; count: number }>(
    tables
      .map(({ name }) => {
        const reference =
          name === 'roles'
            ? ' WHERE id NOT IN (0,1,3,6)'
            : name === 'resource_locks'
              ? " WHERE name<>'studio-resources'"
              : name === 'seed_markers'
                ? " WHERE marker_key<>'codex:mysql:schema:002'"
                : '';
        return `SELECT '${name}' AS name,COUNT(*) AS count FROM ${identifier(name)}${reference}`;
      })
      .join(' UNION ALL '),
  );
  if (nonempty.some((row) => Number(row.count)))
    throw new Error('Import target contains non-baseline data; no automatic overwrite');
  const resolved = new Map<string, string>(),
    counts: Record<string, number> = {},
    mappings: unknown[][] = [];
  const materialize = (value: any): any =>
    value && typeof value === 'object' && typeof value.$ref === 'string'
      ? resolved.get(plan.target(value))
      : value;
  for (const row of ordered) {
    const data = Object.fromEntries(
      Object.entries(row.data).map(([key, value]) => [key, materialize(value)]),
    );
    let id: string | undefined;
    if (row.referenceData) {
      if (!['roles', 'resource_locks'].includes(row.table) || !row.pk)
        throw new Error('Unsupported reference update');
      id = String(data[row.pk]);
      const existing = await unit.one(
        `SELECT ${identifier(row.pk)} FROM ${identifier(row.table)} WHERE ${identifier(row.pk)}=?`,
        [id],
      );
      if (existing)
        await unit.update(
          row.table,
          row.pk,
          id,
          Object.fromEntries(Object.entries(data).filter(([key]) => key !== row.pk)),
        );
      else
        await unit.execute(
          `INSERT INTO ${identifier(row.table)} (${Object.keys(data).map(identifier).join(',')}) VALUES (${Object.keys(
            data,
          )
            .map(() => '?')
            .join(',')})`,
          Object.values(data),
        );
    } else if (row.pk === 'id') id = await unit.insert(row.table, data);
    else {
      await unit.execute(
        `INSERT INTO ${identifier(row.table)} (${Object.keys(data).map(identifier).join(',')}) VALUES (${Object.keys(
          data,
        )
          .map(() => '?')
          .join(',')})`,
        Object.values(data),
      );
      if (row.pk) id = String(data[row.pk]);
    }
    if (id !== undefined) {
      resolved.set(row.key, id);
      for (const alias of row.aliases)
        mappings.push([alias.collection, alias.sourceId, alias.path, alias.table, id]);
    } else resolved.set(row.key, '');
    counts[row.table] = (counts[row.table] || 0) + 1;
  }
  // The target was checked empty and the plan already rejects ambiguous aliases.
  // Batch these independent rows to avoid a network round trip per source alias.
  for (let index = 0; index < mappings.length; index += 100) {
    const batch = mappings.slice(index, index + 100);
    await unit.execute(
      'INSERT INTO legacy_id_map(source_collection,source_id,source_path,target_table,target_id) VALUES ' +
        batch.map(() => '(?,?,?,?,?)').join(','),
      batch.flat(),
    );
  }
  for (const update of plan.updates) {
    const row = plan.byKey.get(plan.target(update.row))!,
      id = resolved.get(row.key);
    if (!row.pk || id === undefined) throw new Error('Deferred pointer target has no identity');
    await unit.update(
      row.table,
      row.pk,
      id,
      Object.fromEntries(
        Object.entries(update.data).map(([key, value]) => [key, materialize(value)]),
      ),
    );
  }
  return { counts, mappingRows: [...plan.aliases.keys()].length };
}

/** Compare every mapped source field before opening writes, including JSON snapshots and hashes. */
export async function importedRowCount(
  unit: SqlUnit,
  table: string,
  managedMarkers: readonly string[] = [],
) {
  if (managedMarkers.some((key) => !/^codex:mysql:(schema:002|import:[a-f0-9]{64})$/.test(key)))
    throw new Error('Unknown migration bookkeeping marker');
  const exclude = table === 'seed_markers' && managedMarkers.length;
  const row = await unit.one(
    `SELECT COUNT(*) AS count FROM ${identifier(table)}${exclude ? ` WHERE marker_key NOT IN (${managedMarkers.map(() => '?').join(',')})` : ''}`,
    exclude ? [...managedMarkers] : [],
  );
  return Number(row!.count);
}
export async function verifyImportPlan(
  unit: SqlUnit,
  plan: ImportPlan,
  managedMarkers: readonly string[] = [],
) {
  const mappings = await unit.rows(
    'SELECT source_collection,source_id,source_path,target_table,CAST(target_id AS CHAR) AS target_id FROM legacy_id_map',
  );
  if (mappings.length !== plan.aliases.size)
    throw new Error('Legacy identity mapping count mismatch');
  const aliases = new Map(
    mappings.map((row) => [
      aliasKey(row.source_collection, row.source_id, row.target_table, row.source_path),
      String(row.target_id),
    ]),
  );
  const resolved = new Map<string, string>();
  for (const row of plan.ordered()) {
    let id = row.pk && row.data[row.pk] !== undefined ? row.data[row.pk] : undefined;
    if (id && typeof id === 'object' && id.$ref) id = resolved.get(plan.target(id));
    const mapped = row.aliases.map((alias) =>
      aliases.get(aliasKey(alias.collection, alias.sourceId, alias.table, alias.path)),
    );
    if (mapped.some((value) => value === undefined) || new Set(mapped).size > 1)
      throw new Error('Source aliases do not identify one target');
    if (mapped.length) id = mapped[0];
    if (row.pk && id === undefined) throw new Error('Mapped row identity is missing');
    resolved.set(row.key, id === undefined ? '' : String(id));
  }
  const materialize = (value: any) =>
    value && typeof value === 'object' && value.$ref ? resolved.get(plan.target(value)) : value;
  const updates = new Map(plan.updates.map((update) => [plan.target(update.row), update.data]));
  const types = await unit.rows(
    'SELECT TABLE_NAME AS table_name,COLUMN_NAME AS column_name,DATA_TYPE AS data_type FROM information_schema.columns WHERE table_schema=DATABASE()',
  );
  const groups = new Map<string, ImportRow[]>();
  for (const row of plan.rows) {
    const group = groups.get(row.table) || [];
    group.push(row);
    groups.set(row.table, group);
  }
  for (const [table, rows] of groups) {
    if (
      table === 'seed_markers' &&
      rows.some((row) => managedMarkers.includes(String(row.data.marker_key)))
    )
      throw new Error('Source marker conflicts with migration bookkeeping');
    if ((await importedRowCount(unit, table, managedMarkers)) !== rows.length)
      throw new Error('Reconciliation row count mismatch: ' + table);
    const values: any[] = [],
      clauses = rows.map((row) => {
        const data = { ...row.data, ...updates.get(row.key) };
        if (row.pk) data[row.pk] = resolved.get(row.key);
        return (
          '(' +
          Object.entries(data)
            .map(([column, source]) => {
              const value = materialize(source),
                type = types.find(
                  (item) =>
                    item.table_name.toLowerCase() === table.toLowerCase() &&
                    item.column_name === column,
                )?.data_type;
              if (!type)
                throw new Error('Import field is absent from schema: ' + table + '.' + column);
              if (value === null) return identifier(column) + ' IS NULL';
              values.push(value);
              return type === 'json'
                ? `${identifier(column)}<=>CAST(? AS JSON)`
                : /char|text|enum|set/.test(type)
                  ? `BINARY ${identifier(column)}<=>BINARY ?`
                  : `${identifier(column)}<=>?`;
            })
            .join(' AND ') +
          ')'
        );
      });
    const matched = await unit.one(
      `SELECT COUNT(*) AS count FROM ${identifier(table)} WHERE ${clauses.join(' OR ')}`,
      values,
    );
    if (Number(matched!.count) !== rows.length)
      throw new Error('Source field reconciliation mismatch: ' + table);
  }
  return { tables: groups.size, rows: plan.rows.length, mappings: mappings.length, verified: true };
}
