import { createHash } from 'node:crypto';
import type { SourceSnapshot } from './sourceSnapshot';

export type MigrationIssue = { collection: string; sourceId: string; path: string; code: string };
export const sourceId = (value: any): string =>
  value?._id !== undefined && value?._id !== null
    ? String(value._id)
    : value === undefined || value === null
      ? ''
      : String(value);
const chosenPackages: Record<string, string> = {
  'Chân dung cá nhân': 'Chân dung Tự nhiên',
  'Gia đình': 'Khoảnh khắc sum vầy',
  'Cặp đôi': 'Hẹn hò tại studio',
  'Áo dài': 'Áo dài Thanh lịch',
};
const catalogPrices: Record<string, number> = {
  'Chân dung cá nhân': 900000,
  'Gia đình': 2190000,
  'Cặp đôi': 1690000,
  'Áo dài': 1290000,
};
const allowedCollections = new Set([
  'accountrequests',
  'albums',
  'backgroundjobruntime',
  'backgroundoperations',
  'bookingalbumselections',
  'bookings',
  'bookingworkflows',
  'categories',
  'classes',
  'concept_details',
  'conceptcatalogcommands',
  'conceptorders',
  'concepts',
  'conceptsettings',
  'costumes',
  'costumetypes',
  'emailoutboxes',
  'feedbacks',
  'package_details',
  'packages',
  'photographerprofiles',
  'photographerunavailabilities',
  'photos',
  'rentalorders',
  'resourcelocks',
  'roles',
  'schedules',
  'students',
  'transactions',
  'projectmetadata',
  'users',
]);
export interface MigrationChoices {
  orphanCategoryCreators?: ReadonlySet<string>;
}
export function preflight(snapshot: SourceSnapshot, choices: MigrationChoices = {}) {
  const collections = snapshot.collections,
    issues: MigrationIssue[] = [];
  const add = (collection: string, row: any, path: string, code: string) =>
    issues.push({ collection, sourceId: sourceId(row), path, code });
  const all = (name: string) => collections[name] || [];
  const archivedCreatorReferences: {
    categoryId: string;
    originalUserId: string;
    resolution: 'created_by_null';
  }[] = [];
  const sets = new Map(
    Object.entries(collections).map(([name, rows]) => [name, new Set(rows.map(sourceId))]),
  );
  const reference = (collection: string, row: any, path: string, target: string, value: any) => {
    if (value !== undefined && value !== null && !sets.get(target)?.has(sourceId(value)))
      add(collection, row, path, 'missing_' + target + '_reference');
  };
  for (const [name, rows] of Object.entries(collections))
    if (rows.length && !allowedCollections.has(name))
      add(name, {}, '', 'unmapped_nonempty_collection');
  const usernames = new Set<string>();
  for (const category of all('categories')) {
    if (category.createdBy && !sets.get('users')?.has(sourceId(category.createdBy))) {
      if (choices.orphanCategoryCreators?.has(sourceId(category)))
        archivedCreatorReferences.push({
          categoryId: sourceId(category),
          originalUserId: sourceId(category.createdBy),
          resolution: 'created_by_null',
        });
      else add('categories', category, 'createdBy', 'orphan_category_creator_needs_review');
    }
  }
  for (const user of all('users')) {
    if (
      !Array.isArray(user.roles) ||
      user.roles.length !== 1 ||
      ![0, 1, 3, 6].includes(user.roles[0])
    )
      add('users', user, 'roles', 'singular_active_role_required');
    if (typeof user.username !== 'string' || usernames.has(user.username))
      add('users', user, 'username', 'missing_or_duplicate_username');
    else usernames.add(user.username);
    if (typeof user.password !== 'string' || !/^\$2[aby]\$\d\d\$/.test(user.password))
      add('users', user, 'password', 'bcrypt_hash_required');
    if (!user.createdAt || !user.updatedAt)
      add('users', user, 'timestamps', 'required_timestamp_missing');
  }
  const canonical: Record<string, string> = {};
  for (const concept of all('concepts')) {
    const details = all('concept_details').filter(
      (row) => sourceId(row.concept) === sourceId(concept),
    );
    const selected = details.filter(
      (row) =>
        row.name === chosenPackages[concept.name] &&
        row.price === catalogPrices[concept.name] &&
        row.active === true,
    );
    if (selected.length !== 1) {
      add('concepts', concept, 'service', 'canonical_service_needs_review');
      continue;
    }
    canonical[sourceId(concept)] = sourceId(selected[0]);
  }
  for (const detail of all('concept_details'))
    reference('concept_details', detail, 'concept', 'concepts', detail.concept);
  for (const costume of all('costumes')) {
    reference('costumes', costume, 'type', 'costumetypes', costume.type);
    const keys = new Set<string>();
    for (const [index, item] of (costume.inventory || []).entries()) {
      const key = item.size + '/' + item.condition;
      if (keys.has(key)) add('costumes', costume, `inventory.${index}`, 'duplicate_inventory_key');
      keys.add(key);
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 0)
        add('costumes', costume, `inventory.${index}.quantity`, 'invalid_inventory_quantity');
    }
  }
  for (const pkg of all('packages'))
    for (const value of pkg.costumes || [])
      reference('packages', pkg, 'costumes', 'costumetypes', value);
  const detailsPerPackage = new Map<string, number>();
  for (const detail of all('package_details')) {
    reference('package_details', detail, 'package', 'packages', detail.package);
    const key = sourceId(detail.package);
    detailsPerPackage.set(key, (detailsPerPackage.get(key) || 0) + 1);
  }
  for (const [key, count] of detailsPerPackage)
    if (count !== 1)
      issues.push({
        collection: 'packages',
        sourceId: key,
        path: 'details',
        code: 'multiple_package_details',
      });
  const workflows = new Set<string>();
  for (const workflow of all('bookingworkflows')) {
    reference('bookingworkflows', workflow, 'booking', 'bookings', workflow.booking);
    reference('bookingworkflows', workflow, 'customer', 'classes', workflow.customer);
    if (workflows.has(sourceId(workflow.booking)))
      add('bookingworkflows', workflow, 'booking', 'multiple_workflows');
    workflows.add(sourceId(workflow.booking));
    for (const [index, member] of (workflow.members || []).entries())
      if (member.student) {
        reference(
          'bookingworkflows',
          workflow,
          `members.${index}.student`,
          'students',
          member.student,
        );
        const student = all('students').find((row) => sourceId(row) === sourceId(member.student));
        if (student && sourceId(student.customer) !== sourceId(workflow.customer))
          add(
            'bookingworkflows',
            workflow,
            `members.${index}.student`,
            'member_student_wrong_class',
          );
      }
  }
  for (const [name, service] of [
    ['bookings', 'yearbook'],
    ['conceptorders', 'concept'],
    ['rentalorders', 'rental'],
  ] as const) {
    for (const order of all(name)) {
      reference(name, order, 'client', 'users', order.client);
      if (!order.client) add(name, order, 'client', 'required_client_missing');
      if (!order.createdAt || !order.updatedAt)
        add(name, order, 'timestamps', 'required_timestamp_missing');
      if (service === 'yearbook') reference(name, order, 'package', 'packages', order.package);
      if (service === 'concept') {
        reference(name, order, 'concept', 'concepts', order.concept);
        reference(name, order, 'package', 'concept_details', order.package);
        reference(name, order, 'photographer', 'users', order.photographer);
      }
      if (service === 'rental')
        for (const [index, line] of (order.requestedLines || []).entries())
          reference(name, order, `requestedLines.${index}.costumeId`, 'costumes', line.costumeId);
    }
  }
  const paymentReferences = new Map<string, string>();
  for (const name of ['bookingworkflows', 'conceptorders', 'rentalorders'])
    for (const order of all(name)) {
      const requests = [
        ...(order.paymentRequests || []),
        ...(order.depositPayment ? [order.depositPayment] : []),
      ];
      for (const request of requests) {
        const value = request.reference;
        if (!value) continue;
        const previous = paymentReferences.get(value),
          identity = name + ':' + sourceId(order);
        if (previous && previous !== identity)
          add(name, order, 'paymentRequests.reference', 'cross_order_payment_reference_collision');
        paymentReferences.set(value, identity);
      }
      for (const payment of order.payments || [])
        if (!Number.isSafeInteger(payment.amount) || payment.amount <= 0)
          add(name, order, 'payments.amount', 'invalid_payment_amount');
      if (order.quote?.version !== undefined) {
        for (const old of order.quoteHistory || [])
          if (
            old.version === order.quote.version &&
            JSON.stringify(old) !== JSON.stringify(order.quote)
          )
            add(name, order, 'quoteHistory', 'current_quote_history_conflict');
      }
    }
  const albumIds = new Set(all('albums').map(sourceId));
  for (const album of all('albums')) {
    if (!['yearbook', 'concept'].includes(album.service))
      add('albums', album, 'service', 'invalid_album_service');
    reference(
      'albums',
      album,
      'order',
      album.service === 'yearbook' ? 'bookings' : 'conceptorders',
      album.service === 'yearbook' ? album.booking : album.order,
    );
  }
  for (const photo of all('photos')) {
    if (!albumIds.has(sourceId(photo.album)))
      add('photos', photo, 'album', 'missing_album_reference');
    if (
      !['yearbook_drive', 'concept_drive', 'yearbook_upload', 'concept_upload'].includes(photo.kind)
    )
      add('photos', photo, 'kind', 'unsupported_photo_kind');
    if (
      photo.deliveryVersion !== undefined &&
      (!Number.isInteger(photo.deliveryVersion) || photo.deliveryVersion < -1)
    )
      add('photos', photo, 'deliveryVersion', 'invalid_photo_version');
  }
  const contentKeys = [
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
    'portfolio',
  ];
  for (const profile of all('photographerprofiles')) {
    reference('photographerprofiles', profile, 'photographer', 'users', profile.photographer);
    if (profile.published && profile.draft && profile.revision === profile.publishedRevision) {
      const normalized = (value: any) =>
        JSON.stringify(
          Object.fromEntries(
            contentKeys.map((key) => [
              key,
              value[key] ??
                (['approach', 'audience', 'milestones', 'portfolio'].includes(key) ? [] : ''),
            ]),
          ),
        );
      if (normalized(profile) !== normalized(profile.draft))
        add('photographerprofiles', profile, 'revision', 'public_draft_revision_collision');
    }
  }
  return {
    format: 'studio-mysql-preflight/v1',
    snapshotCapturedAt: snapshot.capturedAt,
    counts: Object.fromEntries(
      Object.entries(collections).map(([name, rows]) => [name, rows.length]),
    ),
    canonicalConceptPackages: canonical,
    archivedCreatorReferences,
    issues,
    ready: issues.length === 0,
    choiceFingerprint: createHash('sha256').update(JSON.stringify(canonical)).digest('hex'),
  };
}
