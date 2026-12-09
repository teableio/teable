import { metrics } from '@opentelemetry/api';

const meter = metrics.getMeter('teable-observability');

/** Outcomes only; tenant identifiers stay in logs, never in metric labels. */
export const provisionReconciliation = meter.createCounter('v1.provision.reconciliation', {
  description: 'Scheduled v1 provisioning reconciliation outcomes',
});
