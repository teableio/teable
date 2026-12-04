import { v2TsdownBaseConfig } from '@teable/v2-tsdown-config';
import { defineConfig } from 'tsdown';

export default defineConfig({
  ...v2TsdownBaseConfig,
  // @teable/cli embeds v2-domain declarations into the standalone runtime at build time.
  dts: {
    sourcemap: true,
  },
  entry: {
    index: 'src/index.ts',
    'core/index': 'src/core/index.ts',
    errors: 'src/core/errors.ts',
    remote: 'src/remote.ts',
  },
});
