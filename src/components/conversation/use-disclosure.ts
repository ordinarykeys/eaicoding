/** Adapted from DSH ui-chat/chat/use-disclosure.ts, MIT, Copyright (c) 2026 DeepSeek.
 * Upstream da0d9842537f4ce472691d53ad9467eaa5a0b0a8. Local defaults follow the live generation. */
import { useCallback, useState } from 'react';

/** Unchanged generations retain manual state; a new generation applies its own default. */
export function useDisclosure(version: string | number = 0, defaultExpanded = false) {
  const [state, setState] = useState<{ version: string | number; expanded: boolean } | null>(null);
  const expanded = state?.version === version ? state.expanded : defaultExpanded;
  const setExpanded = useCallback((open: boolean) => { setState({ version, expanded: open }); }, [version]);
  const toggle = useCallback(() => {
    setState(previous => ({ version, expanded: !(previous?.version === version ? previous.expanded : defaultExpanded) }));
  }, [defaultExpanded, version]);
  return { expanded, setExpanded, toggle };
}