export function createModelConnectionState() {
  let verified = new Set<string>();
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  return {
    has: (key: string) => verified.has(key),
    begin(key: string) {
      const active = verified;
      return () => {
        // A response from before a credential change cannot verify the new credential.
        if (verified !== active || verified.has(key)) return;
        verified.add(key);
        notify();
      };
    },
    clear() { verified = new Set(); notify(); },
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
  };
}
