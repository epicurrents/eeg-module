import { defineConfig } from 'vitest/config'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ALIASES } from './vite.shared.mjs'

/** Root of the installed core package, whose source a test can reach through `#core-source/`. */
const CORE_ROOT = dirname(createRequire(import.meta.url).resolve('@epicurrents/core/package.json'))

export default defineConfig({
    resolve: {
        alias: [
            // Core's own source, for a test that checks this package's data against the logic that reads it, such as
            // the montage templates against their expansion. Only a module without runtime dependencies on core is
            // imported this way, so the mocks below still stand for the rest of it.
            {
                find: /^#core-source\//,
                replacement: `${CORE_ROOT}/src/`,
            },
            // The core package and the logger are replaced by mocks, so a unit test neither builds
            // core nor reaches its runtime singletons.
            {
                find: '@epicurrents/core',
                replacement: fileURLToPath(new URL('tests/mocks/epicurrents-core', import.meta.url)),
            },
            {
                find: 'scoped-event-log',
                replacement: fileURLToPath(new URL('tests/mocks/scoped-event-log.ts', import.meta.url)),
            },
            ...ALIASES,
        ],
    },
    test: {
        environment: 'jsdom',
        globals: true,
        include: ['tests/**/*.test.ts'],
        coverage: {
            provider: 'v8',
            reportsDirectory: 'tests/coverage',
            // The core mocks are test scaffolding, not this package's code; counted as source they
            // report a coverage figure that does not describe what the package ships.
            exclude: ['tests/**'],
        },
    },
})
