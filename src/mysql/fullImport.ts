import { albumImport } from './albumImport';
import { addMoneyImport } from './moneyImport';
import { addTechnicalImport } from './technicalImport';
import type { SourceSnapshot } from './sourceSnapshot';
import type { MigrationChoices } from './preflight';

export function fullImport(
  snapshot: SourceSnapshot,
  choices: MigrationChoices,
  targetNamespace: string,
) {
  const plan = albumImport(snapshot, choices);
  addMoneyImport(plan, snapshot);
  addTechnicalImport(plan, snapshot, targetNamespace);
  plan.ordered();
  return plan;
}
