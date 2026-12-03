import { json } from './database';
import { sourceTime, type ImportPlan } from './importPlan';
import type { SourceSnapshot } from './sourceSnapshot';

export function addTechnicalImport(
  plan: ImportPlan,
  snapshot: SourceSnapshot,
  targetNamespace: string,
) {
  if (!/^studio:mysql:[a-f0-9]{64}$/.test(targetNamespace))
    throw new Error('Explicit target MySQL job namespace required');
  const all = (name: string) => snapshot.collections[name] || [],
    ref = (collection: string, value: any, table: string) => plan.ref(collection, value, table);
  for (const row of all('emailoutboxes'))
    plan.add('emailoutboxes', row, 'email_outbox', {
      dedupe_key: row.dedupeKey,
      kind: row.kind,
      user_id: ref('users', row.user, 'users'),
      order_id: row.booking
        ? ref('bookings', row.booking, 'orders')
        : row.conceptOrder
          ? ref('conceptorders', row.conceptOrder, 'orders')
          : null,
      payment_reference: row.paymentReference ?? null,
      recipient: row.to,
      mode: row.mode,
      payload: json(row.payload),
      status: row.status,
      attempts: row.attempts ?? 0,
      delivery_uncertain: !!row.deliveryUncertain,
      next_attempt_at: sourceTime(row.nextAttemptAt),
      lease_token: row.leaseToken ?? null,
      locked_until: sourceTime(row.lockedUntil),
      first_attempt_at: sourceTime(row.firstAttemptAt),
      provider_id: row.providerId ?? null,
      last_error: row.lastError ?? null,
      sent_at: sourceTime(row.sentAt),
      test_message: json(row.testMessage),
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
  for (const row of all('backgroundoperations')) {
    if (!['yearbook', 'concept'].includes(row.service))
      throw new Error('Unsupported background operation service');
    plan.add('backgroundoperations', row, 'background_operations', {
      order_id: ref(row.service === 'yearbook' ? 'bookings' : 'conceptorders', row.order, 'orders'),
      actor_id: ref('users', row.actor, 'users'),
      command_key: row.key,
      fingerprint: row.fingerprint,
      command: row.command,
      payload: json(row.payload),
      namespace: targetNamespace,
      status: row.status,
      attempts: row.attempts ?? 0,
      active: !!row.active,
      next_attempt_at: sourceTime(row.nextAttemptAt),
      lease_token: row.leaseToken ?? null,
      locked_until: sourceTime(row.lockedUntil),
      message: row.message ?? null,
      completed_at: sourceTime(row.completedAt),
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
  }
  const runtimes = all('backgroundjobruntime');
  if (runtimes.length > 1)
    throw new Error('Multiple source runtime barriers need explicit reconciliation');
  if (runtimes.length) {
    const row = runtimes[0];
    plan.add(
      'backgroundjobruntime',
      row,
      'job_runtime',
      {
        id: 'background-jobs',
        mode: row.mode,
        namespace: targetNamespace,
        worker_heartbeat_at: null,
        worker_id: null,
        worker_pid: null,
        stop_worker_id: null,
        worker_stopped_at: null,
        updated_at: sourceTime(row.updatedAt),
      },
      '',
      null,
    );
  }
  const locks = all('resourcelocks');
  if (locks.length > 1)
    throw new Error('Multiple resource lock identities need explicit reconciliation');
  if (locks.length)
    plan.add(
      'resourcelocks',
      locks[0],
      'resource_locks',
      {
        name: 'studio-resources',
        version: locks[0].version ?? 0,
        updated_at: sourceTime(locks[0].updatedAt || locks[0].createdAt),
      },
      '',
      'name',
      true,
      false,
    );
  for (const row of all('projectmetadata'))
    plan.add(
      'projectmetadata',
      row,
      'seed_markers',
      {
        marker_key: String(row._id),
        payload: json(row),
        completed_at: sourceTime(row.completedAt),
      },
      '',
      null,
    );
}
