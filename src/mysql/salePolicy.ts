import type { SqlActor } from './http';

export const isOperator = (user: Pick<SqlActor, 'roles'>) =>
  user.roles.some((role) => [0, 1, 7].includes(role));
export const saleYearbookActions = [
  'package.approve',
  'photographer.assign',
  'quote.propose',
  'resources.confirm',
  'resources.costumes',
  'change.propose',
  'change.decline',
  'member-link.open',
  'member-link.close',
] as const;
export const saleConceptActions = ['assign', 'wardrobe'] as const;
export const saleRentalActions = [
  'quote.propose',
  'reject',
  'resources.confirm',
  'handover',
  'return',
  'change.propose',
] as const;
