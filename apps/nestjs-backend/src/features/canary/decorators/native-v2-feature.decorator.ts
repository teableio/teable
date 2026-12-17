import { SetMetadata } from '@nestjs/common';

// eslint-disable-next-line @typescript-eslint/naming-convention
export const EXPLICIT_V2_ATTRIBUTION_KEY = 'explicitV2Attribution';

/** Keep admission separate until the handler actually enters an engine. */
export const UseExplicitV2Attribution = () => SetMetadata(EXPLICIT_V2_ATTRIBUTION_KEY, true);
