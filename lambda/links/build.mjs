// Bundles the function, with the Anthropic Bedrock SDK, into dist/index.mjs; zip that file to deploy it (see CLAUDE.md).
import { build } from 'esbuild'

await build({
  entryPoints: ['index.mjs'],
  outfile: 'dist/index.mjs',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  minify: true,
  // Some bundled dependencies are CommonJS and call require() for Node built-ins.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
})
