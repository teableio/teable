export type ComputedFieldCost = {
  fieldId: string;
  /** Direct formula inputs. Two entries are sufficient to identify fan-in. */
  sourceFieldIds?: string[];
  computed: number;
  changed: number | null;
  requeued: number | null;
  elapsedMs: number;
  fullScan: boolean;
};

export type ComputedStepCost = {
  tableId: string;
  level: number;
  cost: ComputedFieldCost[];
};
