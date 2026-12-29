import { inject, injectable } from '@teable/v2-di';
import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import { domainError, type DomainError } from '../../domain/shared/DomainError';
import { AndSpec } from '../../domain/shared/specification/AndSpec';
import { materializeRecordSpec } from '../../domain/table/records/RecordSpecMaterializer';
import type {
  ICellValueSpec,
  ICellValueSpecVisitor,
} from '../../domain/table/records/specs/values/ICellValueSpecVisitor';
import { SetAttachmentValueSpec } from '../../domain/table/records/specs/values/SetAttachmentValueSpec';
import type { SetButtonValueSpec } from '../../domain/table/records/specs/values/SetButtonValueSpec';
import { SetLinkValueByTitleSpec } from '../../domain/table/records/specs/values/SetLinkValueByTitleSpec';
import type { SetLinkValueSpec } from '../../domain/table/records/specs/values/SetLinkValueSpec';
import type { SetRowOrderValueSpec } from '../../domain/table/records/specs/values/SetRowOrderValueSpec';
import { SetUserValueByIdentifierSpec } from '../../domain/table/records/specs/values/SetUserValueByIdentifierSpec';
import { SetUserValueSpec } from '../../domain/table/records/specs/values/SetUserValueSpec';
import type { TableRecord } from '../../domain/table/records/TableRecord';
import type { TableId } from '../../domain/table/TableId';
import type { IExecutionContext } from '../../ports/ExecutionContext';
import { v2CoreTokens } from '../../ports/tokens';
import { AttachmentValueResolverService } from './AttachmentValueResolverService';
import { LinkTitleResolverService } from './LinkTitleResolverService';
import type { ICellValueSpecResolver } from './SpecResolver';
import { UserValueResolverService } from './UserValueResolverService';

class SpecResolutionCollector implements ICellValueSpecVisitor {
  private readonly collected = new Map<ICellValueSpecResolver, ICellValueSpec[]>();

  constructor(private readonly resolvers: ReadonlyArray<ICellValueSpecResolver>) {}

  addSpec(spec: ICellValueSpec): void {
    const resolver = this.resolvers.find((candidate) => candidate.supports(spec));
    if (!resolver) return;
    const list = this.collected.get(resolver) ?? [];
    list.push(spec);
    this.collected.set(resolver, list);
  }

  collectedSpecs(): ReadonlyMap<ICellValueSpecResolver, ReadonlyArray<ICellValueSpec>> {
    return this.collected;
  }

  hasSpecs(): boolean {
    return this.collected.size > 0;
  }

  visitSetSingleLineTextValue(): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetLongTextValue(): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetNumberValue(): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetRatingValue(): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetSingleSelectValue(): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetMultipleSelectValue(): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetCheckboxValue(): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetDateValue(): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetLinkValue(_spec: SetLinkValueSpec): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetRowOrderValue(_spec: SetRowOrderValueSpec): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetAttachmentValue(spec: SetAttachmentValueSpec): Result<void, DomainError> {
    this.addSpec(spec);
    return ok(undefined);
  }
  visitSetButtonValue(_spec: SetButtonValueSpec): Result<void, DomainError> {
    return ok(undefined);
  }
  visitSetUserValue(spec: SetUserValueSpec): Result<void, DomainError> {
    this.addSpec(spec);
    return ok(undefined);
  }
  visitSetUserValueByIdentifier(spec: SetUserValueByIdentifierSpec): Result<void, DomainError> {
    this.addSpec(spec);
    return ok(undefined);
  }
  visitSetLinkValueByTitle(spec: SetLinkValueByTitleSpec): Result<void, DomainError> {
    this.addSpec(spec);
    return ok(undefined);
  }
  visitClearFieldValue(): Result<void, DomainError> {
    return ok(undefined);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  visit(_spec: any): Result<void, DomainError> {
    return ok(undefined);
  }

  and(): Result<void, DomainError> {
    return ok(undefined);
  }

  or(): Result<void, DomainError> {
    return ok(undefined);
  }

  not(): Result<void, DomainError> {
    return ok(undefined);
  }
}

@injectable()
export class RecordMutationSpecResolverService {
  private readonly resolvers: ReadonlyArray<ICellValueSpecResolver>;

  constructor(
    @inject(v2CoreTokens.linkTitleResolverService)
    linkTitleResolver: LinkTitleResolverService,
    @inject(v2CoreTokens.attachmentValueResolverService)
    attachmentValueResolver: AttachmentValueResolverService,
    @inject(v2CoreTokens.userValueResolverService)
    private readonly userValueResolver: UserValueResolverService
  ) {
    this.resolvers = [linkTitleResolver, attachmentValueResolver, userValueResolver];
  }

  resolveSharedPasteRows(
    context: IExecutionContext,
    tableId: TableId,
    rows: ReadonlyArray<ReadonlyMap<string, unknown>>
  ): Promise<Result<ReadonlyArray<ReadonlyMap<string, unknown>>, DomainError>> {
    return this.userValueResolver.resolveSharedPasteRows(context, tableId, rows);
  }

  needsResolution(spec: ICellValueSpec): Result<boolean, DomainError> {
    const collector = new SpecResolutionCollector(this.resolvers);
    const acceptResult = spec.accept(collector);
    if (acceptResult.isErr()) return err(acceptResult.error);
    return ok(collector.hasSpecs());
  }

  async resolveAndReplace(
    context: IExecutionContext,
    tableId: TableId,
    spec: ICellValueSpec,
    options?:
      | { phase: 'non-users' }
      | { phase: 'users'; storedFields: Readonly<Record<string, unknown>> }
  ): Promise<Result<ICellValueSpec, DomainError>> {
    const collector = new SpecResolutionCollector(this.resolvers);
    const acceptResult = spec.accept(collector);
    if (acceptResult.isErr()) return err(acceptResult.error);

    const collectedSpecs = collector.collectedSpecs();
    if (collectedSpecs.size === 0) {
      return ok(spec);
    }

    const replacements = new Map<string, ICellValueSpec>();
    const storedFields = options?.phase === 'users' ? options.storedFields : undefined;
    for (const [resolver, specs] of collectedSpecs) {
      if (options && (options.phase === 'users') !== (resolver === this.userValueResolver)) {
        continue;
      }
      const result = await resolver.resolveSpecs(
        context,
        tableId,
        specs,
        storedFields && ((index) => getStoredValue(specs[index]!, storedFields))
      );
      if (result.isErr()) {
        return err(result.error);
      }
      if (result.value.length !== specs.length) {
        return err(
          domainError.unexpected({
            message: 'Resolved specs length mismatch',
            code: 'unexpected.resolver_result_length_mismatch',
          })
        );
      }
      for (let i = 0; i < specs.length; i++) {
        const fieldKey = getFieldKey(specs[i]!);
        if (fieldKey) {
          replacements.set(fieldKey, result.value[i]!);
        }
      }
    }

    return ok(replacements.size > 0 ? replaceSpecs(spec, replacements) : spec);
  }

  async resolveAndReplaceMany(
    context: IExecutionContext,
    tableId: TableId,
    specs: ReadonlyArray<ICellValueSpec | null>,
    storedFieldsAt?: (index: number) => Readonly<Record<string, unknown>> | undefined
  ): Promise<Result<ReadonlyArray<ICellValueSpec | null>, DomainError>> {
    const collectedSpecs = new Map<
      ICellValueSpecResolver,
      { specs: ICellValueSpec[]; owners: number[] }
    >();

    for (let index = 0; index < specs.length; index++) {
      const spec = specs[index];
      if (spec === null) continue;
      const collector = new SpecResolutionCollector(this.resolvers);
      const acceptResult = spec.accept(collector);
      if (acceptResult.isErr()) return err(acceptResult.error);

      for (const [resolver, subSpecs] of collector.collectedSpecs()) {
        const entry = collectedSpecs.get(resolver) ?? { specs: [], owners: [] };
        for (const subSpec of subSpecs) {
          entry.specs.push(subSpec);
          entry.owners.push(index);
        }
        collectedSpecs.set(resolver, entry);
      }
    }

    if (collectedSpecs.size === 0) {
      return ok(specs);
    }

    const perSpecReplacements = specs.map(() => new Map<string, ICellValueSpec>());
    for (const [resolver, batch] of collectedSpecs) {
      const result = await resolver.resolveSpecs(
        context,
        tableId,
        batch.specs,
        storedFieldsAt &&
          ((index) => getStoredValue(batch.specs[index]!, storedFieldsAt(batch.owners[index]!)))
      );
      if (result.isErr()) {
        return err(result.error);
      }
      if (result.value.length !== batch.specs.length) {
        return err(
          domainError.unexpected({
            message: 'Resolved specs length mismatch',
            code: 'unexpected.resolver_result_length_mismatch',
          })
        );
      }
      for (let i = 0; i < batch.specs.length; i++) {
        const fieldKey = getFieldKey(batch.specs[i]!);
        if (!fieldKey) continue;
        const owner = batch.owners[i]!;
        perSpecReplacements[owner]!.set(fieldKey, result.value[i]!);
      }
    }

    const resolvedSpecs: (ICellValueSpec | null)[] = [];
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i];
      if (spec === null) {
        resolvedSpecs.push(null);
        continue;
      }
      const replacements = perSpecReplacements[i]!;
      resolvedSpecs.push(replacements.size > 0 ? replaceSpecs(spec, replacements) : spec);
    }

    return ok(resolvedSpecs);
  }

  async resolveCreatedRecords(
    context: IExecutionContext,
    tableId: TableId,
    input: {
      records: ReadonlyArray<TableRecord>;
      mutateSpecs: ReadonlyArray<ICellValueSpec | null>;
    }
  ): Promise<
    Result<
      {
        records: ReadonlyArray<TableRecord>;
        mutateSpecs: ReadonlyArray<ICellValueSpec | null>;
      },
      DomainError
    >
  > {
    if (input.records.length !== input.mutateSpecs.length) {
      return err(
        domainError.unexpected({
          message: 'Created records and mutation specs length mismatch',
          code: 'unexpected.created_record_specs_length_mismatch',
        })
      );
    }

    const resolvedSpecsResult = await this.resolveAndReplaceMany(
      context,
      tableId,
      input.mutateSpecs
    );
    if (resolvedSpecsResult.isErr()) {
      return err(resolvedSpecsResult.error);
    }

    let materializedRecords: TableRecord[] | undefined;
    for (let index = 0; index < input.records.length; index += 1) {
      const resolvedSpec = resolvedSpecsResult.value[index];
      if (!resolvedSpec || resolvedSpec === input.mutateSpecs[index]) {
        continue;
      }
      const record = input.records[index]!;
      const recordResult = materializeRecordSpec({
        id: record.id(),
        tableId: record.tableId(),
        spec: resolvedSpec,
        baseFields: record.fields().entries(),
      });
      if (recordResult.isErr()) {
        return err(recordResult.error);
      }
      materializedRecords ??= [...input.records];
      materializedRecords[index] = recordResult.value;
    }

    return ok({
      records: materializedRecords ?? input.records,
      mutateSpecs: resolvedSpecsResult.value,
    });
  }
}

const replaceSpecs = (
  spec: ICellValueSpec,
  replacements: Map<string, ICellValueSpec>
): ICellValueSpec => {
  if (spec instanceof AndSpec) {
    const left = replaceSpecs(spec.leftSpec() as ICellValueSpec, replacements);
    const right = replaceSpecs(spec.rightSpec() as ICellValueSpec, replacements);
    return new AndSpec(left, right);
  }

  if (
    spec instanceof SetUserValueSpec ||
    spec instanceof SetUserValueByIdentifierSpec ||
    spec instanceof SetAttachmentValueSpec
  ) {
    return replacements.get(spec.fieldId.toString()) ?? spec;
  }

  if (spec instanceof SetLinkValueByTitleSpec) {
    return replacements.get(spec.fieldId.toString()) ?? spec;
  }

  return spec;
};

const getStoredValue = (
  spec: ICellValueSpec,
  storedFields: Readonly<Record<string, unknown>> | undefined
): unknown => {
  const fieldKey = getFieldKey(spec);
  return fieldKey === null ? undefined : storedFields?.[fieldKey];
};

const getFieldKey = (spec: ICellValueSpec): string | null => {
  if (
    spec instanceof SetUserValueSpec ||
    spec instanceof SetUserValueByIdentifierSpec ||
    spec instanceof SetAttachmentValueSpec ||
    spec instanceof SetLinkValueByTitleSpec
  ) {
    return spec.fieldId.toString();
  }
  return null;
};
