/* Adapted from DeepSeek Harness da0d984, experimental/timeline (MIT © 2026 DeepSeek). See UPSTREAM.md. */
/** Semantic colors for each displayed task status. */
export const statusTones = {
  pending: 'neutral',
  active: 'info',
  paused: 'neutral',
  blocked: 'warning',
  done: 'success',
  retired: 'quiet',
} as const
