import { hasConnectedAccount } from "@we-the-rebel-alliance/plugin-contract/accounts";

type AccountStatusState = { readonly state: "ready" | "needs_sign_in" | "error" };

export interface SkillsSync {
  /** Trigger an asynchronous status refresh to keep quiet skills aligned with connected accounts. */
  sync(): void;
  /** Ignore any in-flight refreshes after plugin teardown. */
  dispose(): void;
}

/** Coordinates quiet-surface skill registration with live account connection changes. */
export function createSkillsSync(input: {
  readonly fetchStatuses: () => Promise<readonly AccountStatusState[] | undefined>;
  readonly setConnected: (connected: boolean) => void | Promise<void>;
}): SkillsSync {
  let generation = 0;
  let disposed = false;

  const sync = (): void => {
    if (disposed) return;
    const seq = ++generation;
    void input
      .fetchStatuses()
      .then(async (statuses) => {
        if (disposed || seq !== generation || statuses === undefined) return;
        await Promise.resolve(input.setConnected(hasConnectedAccount(statuses)));
      })
      .catch(() => undefined);
  };

  return {
    sync,
    dispose() {
      disposed = true;
      generation += 1;
    },
  };
}
