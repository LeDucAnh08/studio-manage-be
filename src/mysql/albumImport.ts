import { json } from './database';
import { ImportPlan, ImportRef, sourceTime } from './importPlan';
import { orderImport } from './orderImport';
import { sourceId, MigrationChoices } from './preflight';
import { SourceSnapshot } from './sourceSnapshot';
import { parseDriveFolder } from './albumTransport';

/** Extends the storage migration; all provider/file I/O remains outside this plan. */
export function albumImport(snapshot: SourceSnapshot, choices: MigrationChoices = {}) {
  const plan = orderImport(snapshot, choices);
  addAlbumImport(plan, snapshot);
  return plan;
}
export function addAlbumImport(plan: ImportPlan, snapshot: SourceSnapshot) {
  const all = (name: string) => snapshot.collections[name] || [];
  const ref = (collection: string, value: any, table: string, path = '') =>
    plan.ref(collection, value, table, path);
  const orderRef = (service: string, value: any) =>
    ref(service === 'yearbook' ? 'bookings' : 'conceptorders', value, 'orders');
  const albums = new Map(all('albums').map((row) => [sourceId(row), row]));
  const photos = new Map(all('photos').map((row) => [sourceId(row), row]));
  const workflows = new Map(all('bookingworkflows').map((row) => [sourceId(row.booking), row]));
  const deliveryTargets = new Map<string, ImportRef>();
  const deliveryItems = new Set<string>();
  const key = (order: ImportRef, version: number) => order.$ref + ':delivery:' + version;
  const addDelivery = (
    collection: string,
    row: any,
    order: ImportRef,
    entry: any,
    path: string,
    concept = false,
  ) => {
    const version = entry.version;
    if (!Number.isSafeInteger(version) || version < 1)
      throw new Error('Invalid source delivery version');
    const targetKey = key(order, version);
    if (deliveryTargets.has(targetKey)) throw new Error('Duplicate source delivery version');
    const at = concept ? entry.at : entry.deliveredAt;
    if (!at) throw new Error('Source delivery has no immutable publication time');
    const target = plan.add(
      collection,
      row,
      'deliveries',
      {
        order_id: order,
        version,
        delivery_url: entry.deliveryUrl ?? null,
        delivered_by: ref('users', concept ? entry.actor : entry.deliveredBy, 'users'),
        delivered_at: sourceTime(at),
        accepted_at: sourceTime(entry.acceptedAt),
        source: entry.source ?? null,
      },
      path,
    );
    deliveryTargets.set(targetKey, target);
    return target;
  };
  const addItem = (
    collection: string,
    row: any,
    order: ImportRef,
    version: number,
    photoId: any,
    position: number,
    path: string,
  ) => {
    const id = sourceId(photoId),
      photo = photos.get(id),
      delivery = deliveryTargets.get(key(order, version));
    if (!delivery || !photo)
      throw new Error('Delivery references a missing source photo or version');
    const album = albums.get(sourceId(photo.album));
    if (!album || orderRef(album.service, album.booking || album.order)?.$ref !== order.$ref)
      throw new Error('Delivery photo crosses service/order boundary');
    const upload = ['yearbook_upload', 'concept_upload'].includes(photo.kind);
    if (!upload && photo.deliveryVersion !== version)
      throw new Error('Drive delivery photo belongs to a different immutable version');
    if (upload && !(photo.publishedVersions || []).includes(version))
      throw new Error('Uploaded delivery photo is missing its published version');
    const itemKey = key(order, version) + ':' + id;
    if (deliveryItems.has(itemKey)) throw new Error('Duplicate source delivery photo');
    deliveryItems.add(itemKey);
    plan.add(
      collection,
      row,
      'delivery_items',
      {
        delivery_id: delivery,
        album_photo_id: upload ? null : ref('photos', photoId, 'album_photos'),
        uploaded_file_id: upload ? ref('photos', photoId, 'uploaded_delivery_files') : null,
        position,
      },
      path,
    );
  };
  for (const row of all('albums')) {
    const service = row.service;
    if (!['yearbook', 'concept'].includes(service))
      throw new Error('Unsupported source album service');
    const order = orderRef(service, row.booking || row.order)!;
    const share = service === 'concept' ? row.share || {} : row;
    const target = plan.add('albums', row, 'albums', {
      order_id: order,
      service_type: service,
      title: row.title,
      public_id: share.publicId ?? null,
      token_hash: share.tokenHash ?? null,
      shared: service === 'yearbook' ? row.shared === true : !!(share.publicId && share.tokenHash),
      share_expires_at: sourceTime(share.expiresAt),
      status: row.status,
      version: row.version ?? 0,
      selection_limit: row.limit ?? 0,
      selection_round: row.selectionRound ?? null,
      extra_amount: row.extraAmount ?? null,
      delivery_version: row.deliveryVersion ?? null,
      cover_drive_id: row.coverId ?? null,
      skipped: json(row.skipped),
      selection_history: json(row.selectionHistory),
      finalized_at: sourceTime(row.finalizedAt),
      allow_download: row.allowDownload ?? null,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
    for (const [position, source] of (row.folders || []).entries()) {
      const f = typeof source === 'string' ? parseDriveFolder(source) : source;
      plan.add(
        'albums',
        row,
        'album_folders',
        {
          album_id: target,
          drive_folder_id: f.id,
          resource_key: f.resourceKey ?? null,
          name: f.name ?? null,
          position,
        },
        'folder:' + position,
      );
    }
    const entries = service === 'yearbook' ? row.requests || [] : row.commands || [];
    const externalOrder = sourceId(row.booking || row.order);
    for (const [position, entry] of entries.entries())
      plan.add(
        'albums',
        row,
        'command_receipts',
        {
          scope: service + '_album',
          order_id: order,
          actor_id: null,
          dedupe_key: `${externalOrder}:${entry.key}`,
          fingerprint: entry.fingerprint,
          action: entry.action ?? null,
          created_at: sourceTime(entry.at),
        },
        'command:' + position,
      );
  }
  for (const row of all('photos')) {
    const album = albums.get(sourceId(row.album));
    if (!album) throw new Error('Source photo album is missing');
    const expected = album.service + '_';
    if (!row.kind?.startsWith(expected))
      throw new Error('Source photo crosses album service boundary');
    if (row.kind === expected + 'drive')
      plan.add('photos', row, 'album_photos', {
        album_id: ref('albums', row.album, 'albums'),
        version: row.deliveryVersion,
        drive_id: row.drive.id,
        drive_metadata: json(row.drive),
        position: row.order ?? 0,
        available: row.available !== false,
        selected: row.selected === true,
        note: row.note ?? null,
        created_at: sourceTime(row.createdAt),
        updated_at: sourceTime(row.updatedAt),
      });
    else if (row.kind === expected + 'upload') {
      if (sourceId(row.booking || row.order) !== sourceId(album.booking || album.order))
        throw new Error('Uploaded photo crosses order boundary');
      plan.add('photos', row, 'uploaded_delivery_files', {
        order_id: orderRef(album.service, row.booking || row.order),
        original_photo_id: ref('photos', row.originalPhotoId, 'album_photos'),
        uploaded_by: ref('users', row.uploadedBy, 'users'),
        upload_key: row.uploadKey,
        sha256: row.sha256,
        name: row.name,
        width: row.width,
        height: row.height,
        bytes: row.bytes,
        deleted_at: sourceTime(row.deletedAt),
        created_at: sourceTime(row.createdAt),
        updated_at: sourceTime(row.updatedAt),
      });
    } else throw new Error('Unsupported source photo kind');
  }
  // Rounds retain their captured file names/notes/checksums, never current Drive metadata.
  for (const album of all('albums')) {
    const target = ref('albums', album, 'albums');
    const histories =
      album.service === 'concept' ? album.selections || [] : album.selectionHistory || [];
    const rounds = new Set<number>();
    for (const [index, round] of histories.entries()) {
      if (!Number.isSafeInteger(round.round) || rounds.has(round.round))
        throw new Error('Duplicate or invalid album selection round');
      rounds.add(round.round);
      const snapshot = plan.add(
        'albums',
        album,
        'album_selection_rounds',
        {
          album_id: target,
          round_no: round.round,
          extra_amount: round.extra ?? null,
          finalized_at: sourceTime(round.at),
          snapshot: json(round),
        },
        'selectionRound:' + round.round,
      );
      const selections =
        album.service === 'concept'
          ? round.photos || []
          : all('bookingalbumselections').filter(
              (s) => sourceId(s.album) === sourceId(album) && s.round === round.round,
            );
      if (
        album.service === 'yearbook' &&
        round.count !== undefined &&
        selections.length !== round.count
      )
        throw new Error('Historical album selection count differs from captured selections');
      for (const [position, p] of selections.entries()) {
        const current = p.photoId
          ? photos.get(sourceId(p.photoId))
          : all('photos').find(
              (v) =>
                v.kind === 'yearbook_drive' &&
                sourceId(v.album) === sourceId(album) &&
                v.deliveryVersion === 0 &&
                v.drive.id === p.driveId,
            );
        if (
          p.photoId &&
          (!current || sourceId(current.album) !== sourceId(album) || current.deliveryVersion !== 0)
        )
          throw new Error('Album selection references an invalid source original');
        const selection = plan.add(
          'albums',
          album,
          'album_selections',
          {
            round_id: snapshot,
            photo_id: current ? ref('photos', current, 'album_photos') : null,
            drive_id_snapshot: p.driveId,
            name_snapshot: p.name,
            note: p.note ?? null,
            checksum_snapshot: p.checksum ?? null,
            position,
          },
          'selectionRound:' + round.round + ':photo:' + position,
        );
        if (album.service === 'yearbook' && p._id)
          plan.alias(selection, 'bookingalbumselections', sourceId(p), 'album_selections');
      }
    }
    for (const p of all('bookingalbumselections').filter(
      (p) => sourceId(p.album) === sourceId(album),
    ))
      if (!rounds.has(p.round))
        throw new Error('Source selection is missing its immutable round metadata');
  }
  for (const workflow of all('bookingworkflows')) {
    const order = orderRef('yearbook', workflow.booking)!;
    const history = workflow.deliveryHistory || [];
    for (const [index, entry] of history.entries()) {
      addDelivery('bookingworkflows', workflow, order, entry, 'delivery:' + entry.version);
      let position = 0;
      for (const id of entry.photos || [])
        addItem(
          'bookingworkflows',
          workflow,
          order,
          entry.version,
          id,
          position++,
          'delivery:' + entry.version + ':photo:' + sourceId(id),
        );
      for (const id of entry.drivePhotos || [])
        addItem(
          'bookingworkflows',
          workflow,
          order,
          entry.version,
          id,
          position++,
          'delivery:' + entry.version + ':drive:' + sourceId(id),
        );
    }
    if (
      workflow.progress?.deliveryVersion > 0 &&
      !deliveryTargets.has(key(order, workflow.progress.deliveryVersion))
    )
      throw new Error('Workflow progress has no matching immutable delivery history');
    for (const [index, r] of (workflow.progress?.revisionRequests || []).entries()) {
      const target = plan.add(
        'bookingworkflows',
        workflow,
        'revision_requests',
        {
          order_id: order,
          delivery_version: r.deliveryVersion ?? null,
          kind: 'yearbook',
          round_no: null,
          note: r.note,
          status: r.resolvedAt ? 'resolved' : 'requested',
          amount: null,
          terms: null,
          payment_request_id: null,
          requested_by: ref('users', r.requestedBy, 'users'),
          requested_at: sourceTime(r.at),
          resolved_at: sourceTime(r.resolvedAt),
          accepted_at: null,
        },
        'revision:' + index,
      );
      if (r._id) plan.alias(target, 'bookingworkflows', sourceId(r), 'revision_requests');
    }
  }
  for (const album of all('albums').filter((a) => a.service === 'concept')) {
    const order = orderRef('concept', album.order)!;
    for (const entry of album.deliveries || []) {
      addDelivery('albums', album, order, entry, 'delivery:' + entry.version, true);
      let position = 0;
      const drive = all('photos')
        .filter(
          (p) =>
            sourceId(p.album) === sourceId(album) &&
            p.kind === 'concept_drive' &&
            p.deliveryVersion === entry.version,
        )
        .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      const local = all('photos')
        .filter(
          (p) =>
            sourceId(p.album) === sourceId(album) &&
            p.kind === 'concept_upload' &&
            (p.publishedVersions || []).includes(entry.version),
        )
        .sort(
          (a, b) =>
            +new Date(a.createdAt) - +new Date(b.createdAt) ||
            sourceId(a).localeCompare(sourceId(b)),
        );
      for (const p of [...drive, ...local])
        addItem(
          'albums',
          album,
          order,
          entry.version,
          p._id,
          position++,
          'delivery:' + entry.version + ':photo:' + sourceId(p),
        );
    }
    for (const [kind, revisions] of [
      ['free', album.feedbackRounds || []],
      ['paid', album.paidRequests || []],
    ] as [string, any[]][])
      for (const [index, r] of revisions.entries()) {
        const request = plan.add(
          'albums',
          album,
          'revision_requests',
          {
            order_id: order,
            delivery_version: r.version ?? null,
            kind,
            round_no: r.round ?? null,
            note: null,
            status: r.status ?? null,
            amount: r.amount ?? null,
            terms: r.terms ?? null,
            payment_request_id: null,
            requested_by: null,
            requested_at: sourceTime(r.at),
            resolved_at: sourceTime(r.resolvedAt),
            accepted_at: sourceTime(r.acceptedAt),
          },
          'revision:' + kind + ':' + index,
        );
        if (r.id) plan.alias(request, 'albums', String(r.id), 'revision_requests');
        if (r.reference) {
          const sourceOrder = all('conceptorders').find(
            (o) => sourceId(o) === sourceId(album.order),
          );
          const matching = (sourceOrder?.paymentRequests || []).filter(
            (p: any) => p.reference === r.reference,
          );
          if (matching.length !== 1)
            throw new Error('Paid revision payment reference is missing or ambiguous');
          const payment = ref(
            'conceptorders',
            sourceOrder,
            'payment_requests',
            'paymentRequestReference:' + r.reference,
          );
          plan.updates.push({ row: request, data: { payment_request_id: payment } });
        }
        const seen = new Set<string>();
        for (const [position, item] of (r.items || []).entries()) {
          const id = sourceId(item.photoId),
            general = !id || id === 'general',
            photo = general ? undefined : photos.get(id);
          if (!general && (!photo || sourceId(photo.album) !== sourceId(album)))
            throw new Error('Revision photo crosses source album boundary');
          const local = photo?.kind === 'concept_upload';
          if (
            !general &&
            (local
              ? !(photo!.publishedVersions || []).includes(r.version)
              : photo!.deliveryVersion !== r.version)
          )
            throw new Error('Revision photo belongs to a different immutable delivery');
          const identity = general ? 'general' : id;
          if (seen.has(identity)) throw new Error('Duplicate source revision item');
          seen.add(identity);
          plan.add(
            'albums',
            album,
            'revision_items',
            {
              revision_id: request,
              album_photo_id: general || local ? null : ref('photos', item.photoId, 'album_photos'),
              uploaded_file_id: local
                ? ref('photos', item.photoId, 'uploaded_delivery_files')
                : null,
              is_general: general,
              note: item.note,
              resolved: item.resolved === true,
              position,
            },
            'revision:' + kind + ':' + index + ':item:' + position,
          );
        }
      }
  }
  for (const row of all('photos').filter((p) =>
    ['yearbook_upload', 'concept_upload'].includes(p.kind),
  )) {
    const album = albums.get(sourceId(row.album))!,
      order = orderRef(album.service, album.booking || album.order)!;
    for (const version of row.publishedVersions || [])
      if (!deliveryItems.has(key(order, version) + ':' + sourceId(row)))
        throw new Error('Published upload is missing from immutable delivery snapshot');
  }
  const feedbackById = new Map(all('feedbacks').map((row) => [sourceId(row), row]));
  const importedFeedback = new Set<string>();
  for (const row of all('feedbacks')) {
    const workflow = row.workflowBooking ? workflows.get(sourceId(row.workflowBooking)) : undefined;
    const target = plan.add('feedbacks', row, 'feedback', {
      order_id: row.workflowBooking ? orderRef('yearbook', row.workflowBooking) : null,
      class_id: ref('classes', row.customer, 'classYearbook'),
      phone: row.phone ?? null,
      crew_rating: row.crewFeedback?.rating ?? null,
      crew_description: row.crewFeedback?.description ?? null,
      album_rating: row.albumFeedback?.rating ?? null,
      album_description: row.albumFeedback?.description ?? null,
      rating: row.rating ?? null,
      comment: row.comment ?? null,
      content: row.content ?? null,
      suggestion: row.suggestion ?? null,
      is_read: row.isRead === true,
      submitted_at: sourceTime(workflow?.feedback?.at),
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
    importedFeedback.add(sourceId(row));
    if (workflow?.feedback?.record && sourceId(workflow.feedback.record) === sourceId(row))
      plan.alias(target, 'bookingworkflows', sourceId(workflow), 'feedback', 'feedback');
  }
  for (const workflow of all('bookingworkflows')) {
    const f = workflow.feedback;
    if (!f?.rating) continue;
    if (f.record && feedbackById.has(sourceId(f.record))) {
      const record = feedbackById.get(sourceId(f.record))!;
      if (
        record.rating !== f.rating ||
        (record.comment ?? '') !== (f.comment ?? '') ||
        sourceId(record.workflowBooking) !== sourceId(workflow.booking)
      )
        throw new Error('Workflow/record feedback snapshots conflict');
      continue;
    }
    if (f.record) throw new Error('Workflow references missing feedback record');
    plan.add(
      'bookingworkflows',
      workflow,
      'feedback',
      {
        order_id: orderRef('yearbook', workflow.booking),
        class_id: ref('classes', workflow.customer, 'classYearbook'),
        rating: f.rating,
        comment: f.comment ?? null,
        is_read: false,
        submitted_at: sourceTime(f.at),
        created_at: null,
        updated_at: null,
      },
      'feedback',
    );
  }
}
