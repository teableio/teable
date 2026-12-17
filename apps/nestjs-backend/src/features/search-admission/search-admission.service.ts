import { Inject, Injectable, Optional } from '@nestjs/common';

export const SEARCH_ADMISSION_POLICY = Symbol('SEARCH_ADMISSION_POLICY');

export interface ISearchAdmissionPolicy {
  assertSearchAllowed(tableId: string): Promise<void>;
}

@Injectable()
export class SearchAdmissionService {
  constructor(
    @Optional()
    @Inject(SEARCH_ADMISSION_POLICY)
    private readonly policy?: ISearchAdmissionPolicy
  ) {}

  /** Call only for effective searches after the host has authorized reading the table. */
  async assertSearchAllowed(tableId: string): Promise<void> {
    await this.policy?.assertSearchAllowed(tableId);
  }
}
