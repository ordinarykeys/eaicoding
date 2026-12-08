// Adapted from @deepseek-ai/dsh-timeline, commit da0d9842537f4ce472691d53ad9467eaa5a0b0a8.
// Copyright (c) 2026 DeepSeek. MIT; see LICENSE and UPSTREAM.md.
/** Default limits and writing guidance shared by the Host and client. */
export default {
  'taskPrompt': "Use short, outcome-based titles. Break deliverables into checkable child actions. State the result or blocker in note. Use details for evidence, limits, and the effect on the goal. Explain unfamiliar names and what meaningful measurements show. Include counts only when they answer the user's question.",
  'summaryPrompt': "Focus on what changed and why it matters to the user's goal. Lead with a concrete result or finding. Add useful evidence, consequences, and remaining gaps when the record supports them.",
}
