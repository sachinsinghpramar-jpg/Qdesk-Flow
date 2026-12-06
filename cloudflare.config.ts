import { bindings, defineConfig, exports, triggers } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

export default defineConfig({
  worker: {
    name: 'qdesk-flow',
    compatibilityDate: '2026-12-01',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint,
    observability: {
      enabled: true,
      logs: { enabled: true, headSamplingRate: 1 },
      traces: { enabled: true, headSamplingRate: 0.05 },
    },
    assets: {
      notFoundHandling: 'single-page-application',
      runWorkerFirst: ['/api/*'],
    },
    exports: {
      TradingHubDO: exports.durableObject({ storage: 'sqlite' }),
    },
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({ id: 'c71ffcbc-1dde-4e0e-a7d9-e727a801f9e7', name: 'qdesk-flow-db' }),
      TRADING_HUB: bindings.durableObject({
        worker: 'qdesk-flow',
        exportName: 'TradingHubDO',
      }),
      ANGEL_API_KEY: bindings.text(''),
      ANGEL_CLIENT_CODE: bindings.text(''),
      ANGEL_PIN: bindings.text(''),
      ANGEL_TOTP_SECRET: bindings.text(''),
    },
    triggers: [triggers.scheduled({ schedule: '*/5 3-10 * * 1-5' })],
  },
});
