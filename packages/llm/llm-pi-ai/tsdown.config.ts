import { defineConfig } from 'tsdown'

const entry = (path: string) => ({
  entry: [path],
  outDir: 'lib',
  format: ['esm'] as const,
  platform: 'node' as const,
  target: 'es2024' as const,
  outputOptions: { codeSplitting: false },
  fixedExtension: false,
  dts: false,
  clean: false,
})

/** Build self-contained Loader entries so the package needs no private chunks. */
export default defineConfig([
  entry('lib/types/index.js'),
  entry('lib/types/provider-row.js'),
  entry('lib/types/profiles.js'),
])
