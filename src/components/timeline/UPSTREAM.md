# Timeline UI source mapping

Source: DeepSeek Harness checkout at `D:/Programs/deepseek-harness`, commit `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`.

Copyright (c) 2026 DeepSeek. The MIT license is preserved in `LICENSE` in this directory.

These files were copied directly from `packages/experimental/timeline/src/client/` and adapted in place:

- `Progress.tsx`: precision cap, weighted segments, keyboard segment selection and delayed task-title hints.
- `TaskTree.tsx`: hierarchy/disclosures, tree paging/selection, weighted overview, elapsed/remaining display and tree actions.
- `TaskActions.tsx`: inherited priority selection and acknowledged pause/resume request controls; no optimistic task-state mutation.
- `Details.tsx`, `DetailHeader.tsx`, `TaskHistory.tsx`: task/report navigation and folded revision history.
- `Annotations.tsx`, `ReportDetails.tsx`: persistent discussion identity, delivery notices, discussion history, linked rollup reports.
- `Schedule.tsx`, `TimeScale.ts`: shared reverse time ruler, level columns, zoom, keyboard navigation, history pinning and live-follow behavior.
- `TreeTransfer.tsx`: bounded checkpoint-file preview, explicit import/copy/continue and deletion review.
- `navigation.ts`, `status.ts`: detail targets and semantic status colors.
- `locales.ts`: English/Chinese dictionaries from upstream `locales.ts`; application-specific notices override plugin-specific settings/help wording.
- `src/styles/timeline.css`: upstream `client/timeline.css` copied, followed by isolated host-control, opaque-surface and responsive rules.

Adaptations: DSH injection/runtime/store imports become EAiCoding session APIs, local viewing state and existing Markdown rendering. `index.tsx` adapts the original `Panel.tsx` detail-stack/focus restoration and `TaskDock.tsx` acknowledged-tree progress pattern. `store.ts` and `actions.ts` retain the needed original view/draft/request shapes without the DSH service transport. `primitives.tsx` is a host adapter using existing React, Radix Dialog and Phosphor dependencies; it supplies opaque menu/tooltip/modal surfaces and keyboard/focus handling. Native `title` attributes are suppressed in favor of scoped hints and accessible labels. The host targets ES2022, so `findLast`/`toReversed` become copied reverse/find operations. `TimeScale.ts` replaces the single `d3-time` tick-generation call with local minute/hour/day-aligned ticks; wall-clock mapping and upstream spacing filters remain intact. No new UI dependency was added.

`TaskEditor.tsx` adds host-native tree creation and task editing through the shared atomic patch API; it rejects saving an outdated task snapshot. `ReportSettings.tsx` adapts the upstream settings/cadence concepts to per-session enabled/interval/rollup factors and report generation. The default remains reports disabled, as supplied by the shared Timeline core. Model data and accepted settings are persisted in `ChatSession.timeline` by that core. Local viewing choices and unsent editor state are ephemeral and are reset on session changes.

The core algorithms and checkpoint validation live in `src/services/timeline/` and have their own source mapping. UI mutations call those APIs; discussion/control dispatch receives a host `onContinue(text)` callback after metadata has been saved. Dispatch acceptance is distinct from an applied pause/resume outcome.
