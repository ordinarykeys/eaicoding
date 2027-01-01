# DSH assistant renderer port

Source: `D:/Programs/deepseek-harness`, commit `da0d9842537f4ce472691d53ad9467eaa5a0b0a8`.
Package: `@deepseek-ai/dsh-client-ui-chat` version `0.2.3-alpha.4`.
Upstream source tree: https://github.com/deepseek-ai/deepseek-harness/tree/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/client/ui-chat
License: MIT, Copyright (c) 2026 DeepSeek. The full license is retained in the repository's third-party notices.

Directly reused and adapted from `packages/client/ui-chat/src/client/`:

- `conversation-nodes/process-groups.ts`: ordered pending/flush grouping, reasoning and reply split, first-member group identities.
- `chat/ChatGroupSeat.tsx`: stable group/member parents, independent group disclosure, icon/chevron header, minimum live-title lifetime, capped historical body and edge fades.
- `chat/ChatGroupSeat.module.css`: copied stylesheet with only namespaced selectors and removed CSS-module global wrappers.
- `chat/ReasoningRow.tsx`: independent collapsed reasoning rows, first-line settled preview and completed-paragraph streaming preview.
- `chat/ReasoningRow.module.css` and `chat/AssistantMarkdown.module.css`: secondary reasoning typography and indentation, process gaps, assistant body size and leading.
- `chat/use-disclosure.ts`: generation-bound independent disclosure state, adapted to allow a default for the running process group.
- `reasoning-text.ts`: signature-only reasoning filtering, copied with formatting changes.
- `conversation-nodes/process-activity.ts` and `chat/step-process.ts`: distinct tool category counts, stable ranking, top-three category titles, host tool aliases/localized labels.

Host adaptation:

- EAiCoding `ChatMessage.agentTrace.steps` supplies ordered assistant/tool nodes. Current message content/reasoning supplies one live tail. Final replay fields do not create another answer or reasoning row.
- `renderTool` and `renderMarkdown` replace Cordis slots; host tools, links, documents, selection, artifact actions and footer remain owned by the host.
- Running process groups are visible and can be closed manually; completion folds them. This follows upstream `DEFAULT_COLLAPSE_TIMING = 'completion'`. All replies stay visible, matching `DEFAULT_FOLDED_REPLIES = 'all'`.
- Reasoning uses upstream's independent collapsed default. Its Markdown mounts on first expansion, then remains mounted while hidden so reopening retains the same DOM.
- Process member parents and response keys survive live-to-persisted step publication. Hidden process bodies remain mounted; no per-step token/usage rows are rendered.
- Whole-turn viewport motion, Cordis stores, configurable work-detail modes, recursive tool dispatch and file mentions are host responsibilities; this port exposes no Cordis runtime dependency.