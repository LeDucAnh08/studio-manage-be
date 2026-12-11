import { json } from './database';
import {
  catalogImport,
  sourceFields,
  sourceTime,
  calendarDate,
  type ImportPlan,
  type ImportRef,
} from './importPlan';
import { sourceId, type MigrationChoices } from './preflight';
import type { SourceSnapshot } from './sourceSnapshot';

const identity = (value: any, index: number) => sourceId(value._id) || String(index);
const same = (left: any, right: any) => JSON.stringify(left) === JSON.stringify(right);
export function orderImport(snapshot: SourceSnapshot, choices: MigrationChoices = {}) {
  const plan = catalogImport(snapshot, choices),
    all = (name: string) => snapshot.collections[name] || [];
  const ref = (collection: string, value: any, table: string) => plan.ref(collection, value, table);
  const root = (service: string, id: any) =>
    ref(
      service === 'yearbook'
        ? 'bookings'
        : service === 'concept'
          ? 'conceptorders'
          : 'rentalorders',
      id,
      'orders',
    );
  const workflowByBooking = new Map(
    all('bookingworkflows').map((row) => [sourceId(row.booking), row]),
  );
  const sourceOrders: [string, string][] = [
    ['bookings', 'yearbook'],
    ['conceptorders', 'concept'],
    ['rentalorders', 'rental'],
  ];
  for (const [collection, service] of sourceOrders)
    for (const row of all(collection)) {
      const workflow = service === 'yearbook' ? workflowByBooking.get(sourceId(row)) : undefined;
      const order = plan.add(collection, row, 'orders', {
        service_type: service,
        client_id: ref('users', row.client, 'users'),
        creation_key: row.clientRequestId ?? row.checkoutKey ?? row.creationKey ?? null,
        creation_fingerprint:
          row.requestFingerprint ?? row.fingerprint ?? row.creationFingerprint ?? null,
        contact_name: row.contactName ?? null,
        phone: row.phone ?? null,
        note: row.note ?? null,
        version: workflow?.version ?? row.version ?? 0,
        created_at: sourceTime(row.createdAt),
        updated_at: sourceTime(row.updatedAt),
      });
      if (service === 'yearbook') {
        const detail = plan.add(
          collection,
          row,
          'yearbook_orders',
          {
            order_id: order,
            service_type: service,
            package_id: ref('packages', row.package, 'yearbook_packages'),
            class_id: ref('classes', workflow?.customer, 'classYearbook'),
            package_snapshot: json(row.packageSnapshot),
            agreement_snapshot: json(row.packageAgreement),
            intake_students_snapshot: json(row.students || []),
            members_count: row.members,
            class_name: row.className ?? null,
            school: row.school ?? null,
            requested_start_at: sourceTime(row.startAt),
            requested_end_at: sourceTime(row.endAt),
            location: row.location,
            intake_status: row.status,
            lifecycle: workflow?.lifecycle ?? null,
            workflow_created_at: sourceTime(workflow?.createdAt),
            workflow_updated_at: sourceTime(workflow?.updatedAt),
            cancelled_at: sourceTime(row.cancelledAt),
            cancellation_reason: row.cancellationReason ?? null,
            review_note: row.reviewNote ?? null,
            reviewed_by: ref('users', row.reviewedBy, 'users'),
            reviewed_at: sourceTime(row.reviewedAt),
            member_entry_token_hash: workflow?.memberEntry?.tokenHash ?? null,
            member_entry_opened: workflow ? !!workflow.memberEntry?.opened : null,
            member_entry_opened_at: sourceTime(workflow?.memberEntry?.openedAt),
            member_entry_closed_at: sourceTime(workflow?.memberEntry?.closedAt),
            member_roster_history: workflow ? json(workflow.memberRosterHistory || []) : null,
            progress_status: workflow?.progress?.status ?? null,
            delivery_version: workflow?.progress?.deliveryVersion ?? null,
            delivery_url: workflow?.progress?.deliveryUrl ?? null,
            delivered_at: sourceTime(workflow?.progress?.deliveredAt),
            accepted_at: sourceTime(workflow?.progress?.acceptedAt),
            accepted_delivery_version: workflow?.progress?.acceptedDeliveryVersion ?? null,
            package_reservation_status: workflow?.packageReservation?.status ?? null,
            package_reservation_expires_at: sourceTime(workflow?.packageReservation?.expiresAt),
          },
          '',
          'order_id',
        );
        if (workflow) {
          plan.alias(order, 'bookingworkflows', sourceId(workflow), 'orders');
          plan.alias(detail, 'bookingworkflows', sourceId(workflow), 'yearbook_orders');
        }
      } else if (service === 'concept') {
        plan.add(
          collection,
          row,
          'concept_orders',
          {
            order_id: order,
            service_type: service,
            concept_id: ref('concepts', row.concept, 'concepts'),
            snapshot: json(row.snapshot),
            people: row.people,
            brief: row.brief ?? null,
            reference_links: json(row.references || []),
            start_at: sourceTime(row.startAt),
            end_at: sourceTime(row.endAt),
            original_start_at: sourceTime(row.originalStartAt),
            status: row.status,
            reservation_status: row.reservation?.status ?? null,
            reservation_expires_at: sourceTime(row.reservation?.expiresAt),
            wardrobe_status: row.wardrobe || 'pending',
            shot_at: sourceTime(row.shotAt),
            reschedule_count: row.rescheduleCount ?? 0,
            refund_due: row.refundDue ?? 0,
            retained: row.retained ?? 0,
          },
          '',
          'order_id',
        );
        for (const [position, person] of (row.wardrobeMeasurements || []).entries())
          plan.add(
            collection,
            row,
            'concept_participants',
            {
              order_id: order,
              position,
              size: person.size,
              height_cm: person.heightCm,
              weight_kg: person.weightKg,
            },
            'participants:' + position,
          );
      } else {
        plan.add(
          collection,
          row,
          'rental_orders',
          {
            order_id: order,
            service_type: service,
            pricing_mode: row.pricingMode ?? null,
            auto_checkout: !!row.autoCheckout,
            policy_version: row.policyVersion ?? null,
            payment_locked_at: sourceTime(row.paymentLockedAt),
            requested_receive_date: calendarDate(row.requestedReceiveDate),
            requested_return_date: calendarDate(row.requestedReturnDate),
            reservation_status: row.reservation?.status ?? null,
            reservation_expires_at: sourceTime(row.reservation?.expiresAt),
            reservation_issue: row.reservationIssue ?? null,
            status: row.status,
            checked_out_at: sourceTime(row.checkedOutAt),
            returned_at: sourceTime(row.returnedAt),
          },
          '',
          'order_id',
        );
        for (const [position, line] of (row.requestedLines || []).entries())
          plan.add(
            collection,
            row,
            'rental_requested_items',
            {
              order_id: order,
              costume_id: ref('costumes', line.costumeId, 'costumes'),
              name_snapshot: line.name,
              size: line.size,
              quantity: line.quantity,
              unit_price: line.unitPrice ?? null,
              position,
            },
            'requestedLines:' + position,
          );
      }
    }

  // Existing student identities merge into their linked order member only by
  // explicit source relation; equal names never imply equal people.
  const linkedStudents = new Map<string, { workflow: any; member: any }[]>();
  for (const workflow of all('bookingworkflows'))
    for (const member of workflow.members || [])
      if (member.student) {
        const id = sourceId(member.student),
          list = linkedStudents.get(id) || [];
        list.push({ workflow, member });
        linkedStudents.set(id, list);
      }
  for (const workflow of all('bookingworkflows')) {
    for (const [position, member] of (workflow.members || []).entries()) {
      const student = plan.add(
        'bookingworkflows',
        workflow,
        'studentYearbook',
        {
          order_id: root('yearbook', workflow.booking),
          class_id: ref('classes', workflow.customer, 'classYearbook'),
          request_id: member.requestId ?? null,
          request_fingerprint: member.requestFingerprint ?? null,
          position,
          name: member.name,
          gender: member.gender ?? null,
          contact: member.contact ?? null,
          height_cm: member.height ?? null,
          weight_kg: member.weight ?? null,
          pants_size: member.pantsSize ?? null,
          shirt_size: member.shirtSize ?? null,
          notes: member.notes ?? null,
          created_at: sourceTime(member.createdAt),
          updated_at: sourceTime(member.updatedAt),
        },
        'members:' + identity(member, position),
      );
      if (member._id) plan.alias(student, 'bookingworkflows', sourceId(member), 'studentYearbook');
      if (member.student) {
        const links = linkedStudents.get(sourceId(member.student))!;
        plan.alias(
          student,
          'students',
          sourceId(member.student),
          'studentYearbook',
          'order:' + sourceId(workflow.booking),
        );
        if (links.length === 1)
          plan.alias(student, 'students', sourceId(member.student), 'studentYearbook');
      }
    }
  }
  const positions = new Map<string, number>();
  for (const row of all('students'))
    if (!linkedStudents.has(sourceId(row))) {
      const classId = sourceId(row.customer),
        position = positions.get(classId) || 0;
      positions.set(classId, position + 1);
      plan.add('students', row, 'studentYearbook', {
        order_id: null,
        class_id: ref('classes', row.customer, 'classYearbook'),
        position,
        name: row.name,
        gender: row.gender ?? null,
        height_cm: row.height ?? null,
        weight_kg: row.weight ?? null,
        pants_size: row.pantsSize ?? null,
        shirt_size: row.shirtSize ?? null,
        notes: row.notes ?? null,
        created_at: sourceTime(row.createdAt),
        updated_at: sourceTime(row.updatedAt),
      });
    }

  for (const row of all('schedules')) {
    const service = row.conceptOrder ? 'concept' : 'yearbook',
      orderId = row.conceptOrder || row.workflowBooking;
    const day = calendarDate(row.shootDate),
      time = (value: any) =>
        day && typeof value === 'string' && /^\d{2}:\d{2}$/.test(value)
          ? new Date(`${day}T${value}:00+07:00`)
          : null;
    const schedule = plan.add('schedules', row, 'schedules', {
      order_id: orderId ? root(service, orderId) : null,
      class_id: ref('classes', row.customer, 'classYearbook'),
      yearbook_package_id: ref('packages', row.package, 'yearbook_packages'),
      shoot_date: day,
      start_at: time(row.startTime),
      end_at: time(row.endTime),
      legacy_start_time: row.startTime ?? null,
      legacy_end_time: row.endTime ?? null,
      location: row.location ?? null,
      booked_by: ref('users', row.bookedBy, 'users'),
      status: row.status,
      notes: row.notes ?? null,
      contract_url: row.contractUrl ?? null,
      drive_folder_url: row.driveFolderUrl ?? null,
      drive_folder_id: row.driveFolderId ?? null,
      concept_title: row.conceptTitle ?? null,
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
    const lead = sourceId(row.leadPhotographer),
      supports = [...new Set<string>((row.supportPhotographers || []).map(sourceId))].filter(
        (value) => value !== lead,
      );
    for (const [user, role] of [[lead, 'lead'], ...supports.map((value) => [value, 'support'])])
      if (user)
        plan.add(
          'schedules',
          row,
          'schedule_crew',
          { schedule_id: schedule, user_id: ref('users', user, 'users'), role },
          'crew:' + user,
          null,
        );
    for (const costume of row.costumes || [])
      plan.add(
        'schedules',
        row,
        'schedule_costumes',
        { schedule_id: schedule, costume_id: ref('costumes', costume, 'costumes') },
        'costume:' + sourceId(costume),
        null,
      );
    for (const [position, item] of (row.costumeReservations || []).entries())
      plan.add(
        'schedules',
        row,
        'costume_reservations',
        {
          order_id: orderId ? root(service, orderId) : null,
          schedule_id: schedule,
          costume_id: ref('costumes', item.costume, 'costumes'),
          size: item.size,
          quantity: item.quantity,
          receive_date: calendarDate(item.receiveDate),
          return_date: calendarDate(item.returnDate),
          phase: 'schedule',
          status: row.status === 'cancelled' ? 'released' : 'confirmed',
        },
        'costumeReservation:' + position,
      );
  }
  const crew = (
    collection: string,
    row: any,
    order: ImportRef | null,
    phase: string,
    values: any[],
    role: string,
    status?: string,
    start?: any,
    end?: any,
    expires?: any,
  ) => {
    for (const user of [...new Set<string>(values.filter(Boolean).map(sourceId))])
      plan.add(
        collection,
        row,
        'order_crew',
        {
          order_id: order,
          user_id: ref('users', user, 'users'),
          role,
          phase,
          status: status ?? null,
          start_at: sourceTime(start),
          end_at: sourceTime(end),
          expires_at: sourceTime(expires),
        },
        'crew:' + phase + ':' + role + ':' + user,
      );
  };
  const reservations = (
    collection: string,
    row: any,
    order: ImportRef | null,
    phase: string,
    items: any[],
    status: string,
    receive: any,
    returned: any,
    expires: any,
  ) => {
    for (const [position, item] of items.entries())
      plan.add(
        collection,
        row,
        'costume_reservations',
        {
          order_id: order,
          schedule_id: null,
          costume_id: ref('costumes', item.costumeId || item.costume, 'costumes'),
          size: item.size,
          quantity: item.quantity,
          receive_date: calendarDate(item.receiveDate || receive),
          return_date: calendarDate(item.returnDate || returned),
          phase,
          status,
          expires_at: sourceTime(expires),
          released_at: sourceTime(row.costumeHold?.releasedAt),
          release_reason: row.costumeHold?.releaseReason ?? null,
          name_snapshot: item.name ?? null,
          type_id_snapshot: item.typeId ? sourceId(item.typeId) : null,
          type_name_snapshot: item.typeName ?? null,
        },
        'reservation:' + phase + ':' + position,
      );
  };
  for (const row of all('bookings'))
    if (row.costumeHold && (row.costumeSelections || []).length)
      reservations(
        'bookings',
        row,
        root('yearbook', row._id),
        'intake',
        row.costumeSelections,
        row.costumeHold.status,
        row.costumeHold.receiveDate,
        row.costumeHold.returnDate,
        row.costumeHold.expiresAt,
      );
  for (const row of all('bookingworkflows')) {
    const order = root('yearbook', row.booking),
      schedule = all('schedules').find(
        (value) => sourceId(value) === sourceId(row.resources?.schedule),
      );
    const lead = row.assignedPhotographer ?? schedule?.leadPhotographer;
    const supports = row.assignedSupportPhotographers ?? schedule?.supportPhotographers ?? [];
    crew('bookingworkflows', row, order, 'assigned', [lead], 'lead');
    crew(
      'bookingworkflows',
      row,
      order,
      'assigned',
      supports.filter((value: any) => sourceId(value) !== sourceId(lead)),
      'support',
    );
    crew(
      'bookingworkflows',
      row,
      order,
      'resource',
      row.resources?.photographers || [],
      'photographer',
    );
    const proposed = row.quote?.proposedSchedule,
      day = calendarDate(proposed?.shootDate),
      at = (time: any) => (day && time ? new Date(`${day}T${time}:00+07:00`) : null);
    crew(
      'bookingworkflows',
      row,
      order,
      'package_hold',
      row.packageReservation?.photographers || [],
      'photographer',
      row.packageReservation?.status,
      at(proposed?.startTime),
      at(proposed?.endTime),
      row.packageReservation?.expiresAt,
    );
    if ((row.resources?.costumes || []).length) {
      const breakdown = (items: any[]) => {
        const quantities = new Map<string, number>();
        for (const item of items) {
          const key = JSON.stringify([
            sourceId(item.costumeId || item.costume),
            item.size,
            calendarDate(item.receiveDate),
            calendarDate(item.returnDate),
          ]);
          quantities.set(key, (quantities.get(key) || 0) + item.quantity);
        }
        return JSON.stringify([...quantities].sort(([a], [b]) => a.localeCompare(b)));
      };
      const transferred = !!schedule;
      if (
        transferred &&
        breakdown(row.resources.costumes) !== breakdown(schedule.costumeReservations || [])
      )
        throw new Error(
          'Workflow/schedule costume breakdown mismatch; explicit reconciliation required',
        );
      reservations(
        'bookingworkflows',
        row,
        order,
        'workflow',
        row.resources.costumes,
        transferred
          ? 'transferred'
          : ['cancelled', 'completed'].includes(row.lifecycle)
            ? 'released'
            : 'confirmed',
        null,
        null,
        null,
      );
    }
  }
  for (const row of all('conceptorders')) {
    const order = root('concept', row._id);
    crew(
      'conceptorders',
      row,
      order,
      'assigned',
      [row.photographer],
      'photographer',
      undefined,
      row.startAt,
      row.endAt,
    );
    crew('conceptorders', row, order, 'assigned', [row.editor], 'editor');
    if ((row.costumes || []).length)
      reservations(
        'conceptorders',
        row,
        order,
        'concept',
        row.costumes,
        row.reservation?.status || 'held',
        row.startAt,
        row.endAt,
        row.reservation?.expiresAt,
      );
  }
  for (const row of all('rentalorders')) {
    const order = root('rental', row._id);
    if (
      row.quote &&
      ['held', 'confirmed', 'expired', 'released'].includes(row.reservation?.status) &&
      row.quote.lines?.length
    )
      reservations(
        'rentalorders',
        row,
        order,
        'rental',
        row.quote.lines,
        row.reservation.status,
        row.quote.receiveDate,
        row.quote.returnDate,
        row.reservation.expiresAt,
      );
    for (const [position, item] of (row.returns || []).entries())
      plan.add(
        'rentalorders',
        row,
        'rental_returns',
        {
          order_id: order,
          costume_id: ref('costumes', item.costumeId, 'costumes'),
          size: item.size,
          good: item.good ?? 0,
          damaged: item.damaged ?? 0,
          lost: item.lost ?? 0,
        },
        'returns:' + position,
      );
    versions(
      plan,
      'rentalorders',
      row,
      'rental_settlements',
      row.settlementHistory || [],
      row.settlement?.total === undefined ? null : row.settlement,
      (settlement, current, path) => {
        const target = plan.add(
          'rentalorders',
          row,
          'rental_settlements',
          {
            order_id: order,
            version: settlement.version ?? null,
            is_current: current,
            total: settlement.total,
            note: settlement.note ?? null,
            proposed_at: sourceTime(settlement.proposedAt),
            accepted_at: sourceTime(settlement.acceptedAt),
          },
          path,
        );
        for (const [position, charge] of (settlement.charges || []).entries())
          plan.add(
            'rentalorders',
            row,
            'rental_settlement_charges',
            { settlement_id: target, position, label: charge.label, amount: charge.amount },
            path + ':charge:' + position,
          );
      },
    );
  }
  for (const [collection, service] of [...sourceOrders, ['bookingworkflows', 'yearbook']] as [
    string,
    string,
  ][]) {
    if (collection === 'bookings') continue;
    for (const row of all(collection)) {
      const order = root(service, collection === 'bookingworkflows' ? row.booking : row._id);
      versions(
        plan,
        collection,
        row,
        'quotes',
        row.quoteHistory || [],
        row.quote,
        (quote, current, path) => {
          const target = plan.add(
            collection,
            row,
            'quotes',
            {
              order_id: order,
              version: quote.version ?? null,
              is_current: current,
              currency: quote.currency || 'VND',
              pricing_mode: quote.pricingMode ?? null,
              rental_days: quote.rentalDays ?? null,
              turnaround_days: quote.turnaroundDays ?? null,
              fee: quote.fee ?? null,
              deposit_required: quote.depositRequired ?? quote.deposit ?? 0,
              deposit_kind: quote.depositKind ?? null,
              deposit_percent: quote.depositPercent ?? null,
              receive_date: calendarDate(quote.receiveDate),
              return_date: calendarDate(quote.returnDate),
              proposed_schedule: json(quote.proposedSchedule),
              delivery_terms: json(quote.delivery),
              editing_terms: json(quote.editingTerms),
              terms: json(quote.terms),
              payment_instructions: json(quote.paymentInstructions),
              proposed_by: ref('users', quote.proposedBy, 'users'),
              proposed_at: sourceTime(quote.proposedAt),
              accepted_by: ref('users', quote.acceptedBy, 'users'),
              accepted_at: sourceTime(quote.acceptedAt),
            },
            path,
          );
          for (const [position, line] of (quote.lines || []).entries())
            plan.add(
              collection,
              row,
              'quote_lines',
              {
                quote_id: target,
                position,
                label: line.label || line.name,
                costume_id: ref('costumes', line.costumeId, 'costumes'),
                size: line.size ?? null,
                quantity: line.quantity,
                unit_price: line.unitPrice,
              },
              path + ':line:' + position,
            );
        },
      );
      const current = collection === 'bookingworkflows' ? row.changeRequest : row.change;
      const history = row.changeHistory || [];
      for (const [index, change] of history.entries()) {
        if (current && change._id && sourceId(change) === sourceId(current)) {
          if (!same(change, current)) throw new Error('Conflicting current/history order change');
          continue;
        }
        addChange(
          plan,
          collection,
          row,
          order,
          change,
          false,
          'changes:' + identity(change, index),
        );
      }
      if (current?.kind) addChange(plan, collection, row, order, current, true, 'currentChange');
      addCommands(plan, collection, row, order, service);
    }
  }
  for (const [collection, service] of [...sourceOrders, ['bookingworkflows', 'yearbook']] as [
    string,
    string,
  ][]) {
    for (const row of all(collection)) {
      const order = root(service, collection === 'bookingworkflows' ? row.booking : row._id);
      for (const [position, event] of (row.events || []).entries())
        plan.add(
          collection,
          row,
          'order_events',
          {
            order_id: order,
            source:
              collection === 'bookingworkflows'
                ? 'workflow'
                : service === 'yearbook'
                  ? 'booking'
                  : service,
            action: event.action ?? null,
            message: event.message || '',
            audience: event.audience === 'accounting' ? 'admin' : (event.audience ?? null),
            legacy_audience: event.audience === 'accounting' ? 'accounting' : null,
            actor_id: ref('users', event.actor, 'users'),
            occurred_at: sourceTime(event.at),
          },
          'event:' + identity(event, position),
        );
    }
  }
  return plan;
}
function versions(
  plan: ImportPlan,
  collection: string,
  row: any,
  table: string,
  history: any[],
  current: any,
  write: (value: any, current: boolean, path: string) => void,
) {
  const seen = new Map<string, any>();
  for (const [index, value] of history.entries()) {
    if (current && value.version !== undefined && value.version === current.version) {
      if (!same(value, current)) throw new Error('Conflicting current/history ' + table);
      continue;
    }
    const key = value.version === undefined ? 'legacy:' + index : 'version:' + value.version;
    if (seen.has(key)) {
      if (!same(value, seen.get(key))) throw new Error('Conflicting historical ' + table);
      continue;
    }
    seen.set(key, value);
    write(value, false, table + ':' + key);
  }
  if (current) write(current, true, table + ':current');
}
function addChange(
  plan: ImportPlan,
  collection: string,
  row: any,
  order: ImportRef | null,
  change: any,
  current: boolean,
  path: string,
) {
  const target = plan.add(
    collection,
    row,
    'order_changes',
    {
      order_id: order,
      kind: change.kind,
      status: change.status,
      is_current: current,
      requested: json(change.requested),
      proposed: json(
        collection === 'rentalorders'
          ? { returnDate: change.returnDate, finalFee: change.finalFee }
          : change.proposed,
      ),
      price_delta: change.priceDelta ?? null,
      final_payable: change.finalPayable ?? null,
      refund_due: change.refundDue ?? null,
      previous_lifecycle: change.previousLifecycle ?? null,
      terms: json(change.terms),
      note: change.note ?? null,
      requested_by: plan.ref('users', change.requestedBy, 'users'),
      proposed_by: plan.ref('users', change.proposedBy, 'users'),
      accepted_by: plan.ref('users', change.acceptedBy, 'users'),
      requested_at: sourceTime(change.requestedAt || change.at),
      proposed_at: sourceTime(change.proposedAt),
      accepted_at: sourceTime(change.acceptedAt),
    },
    path,
  );
  if (change._id) plan.alias(target, collection, sourceId(change), 'order_changes');
}
function addCommands(
  plan: ImportPlan,
  collection: string,
  row: any,
  order: ImportRef | null,
  service: string,
) {
  const entries = collection === 'bookingworkflows' ? row.idempotency || [] : row.commands || [];
  for (const [index, entry] of entries.entries()) {
    const externalOrder = sourceId(collection === 'bookingworkflows' ? row.booking : row._id);
    const key =
      collection === 'rentalorders'
        ? `${externalOrder}:${sourceId(entry.actor)}:${entry.key}`
        : `${externalOrder}:${entry.key}`;
    plan.add(
      collection,
      row,
      'command_receipts',
      {
        scope: service === 'yearbook' ? 'workflow' : service,
        dedupe_key: key,
        fingerprint: entry.fingerprint,
        order_id: order,
        actor_id: plan.ref('users', entry.actor, 'users'),
        action: entry.action ?? null,
        created_at: sourceTime(entry.at),
      },
      'command:' + index,
    );
  }
}
