import { ccc } from "@ckb-ccc/core";

function propertyDescriptor(
  obj: object,
  name: string | symbol,
): PropertyDescriptor | undefined {
  let cur: object | null = obj;
  while (cur) {
    const desc = Object.getOwnPropertyDescriptor(cur, name);
    if (desc) {
      return desc;
    }
    cur = Object.getPrototypeOf(cur);
  }
  return undefined;
}

/**
 * Collect method / getter names from the signer instance and its prototype chain
 * (excluding Object.prototype).
 */
function signerMemberNames(signer: object): Set<string | symbol> {
  const names = new Set<string | symbol>();
  let cur: object | null = signer;
  while (cur && cur !== Object.prototype) {
    for (const key of Reflect.ownKeys(cur)) {
      if (key === "constructor") {
        continue;
      }
      names.add(key);
    }
    cur = Object.getPrototypeOf(cur);
  }
  return names;
}

/**
 * CCC `completeInputsByCapacity` / `completeInputsByUdt` / `completeFeeBy`
 * collect via `signer.findCells`, which yields the client cache first and does
 * not check liveness. Skip spent cells so collection cannot add them.
 * RPC errors from `getCellLive` propagate.
 *
 * Returns a plain delegating object (not a Proxy) so:
 * - Non-writable / non-configurable own methods on the real signer never trip
 *   Proxy invariant TypeErrors
 * - Getters that read private fields keep `this` bound to the original signer
 * - Signing / sending stays on the original signer (callers use it separately)
 *
 * Delegated members (and the client used for liveness checks) are resolved from
 * the signer at access / check time, so replacing a method after the adapter is
 * created is visible to fee completion.
 */
export function signerSkippingSpentCells(signer: ccc.Signer): ccc.Signer {
  const funding: Record<string | symbol, unknown> = {};

  Object.defineProperty(funding, "findCells", {
    enumerable: true,
    configurable: true,
    value: async function* (
      ...args: Parameters<ccc.Signer["findCells"]>
    ): AsyncGenerator<ccc.Cell> {
      // Resolve findCells and client at call time (not adapter creation time)
      const findCells = signer.findCells;
      if (typeof findCells !== "function") {
        return;
      }
      for await (const cell of findCells.apply(signer, args) as AsyncIterable<ccc.Cell>) {
        const live = await signer.client.getCellLive(cell.outPoint, true);
        if (!live) {
          continue;
        }
        yield live.cellOutput?.lock ? live : cell;
      }
    },
  });

  Object.defineProperty(funding, "client", {
    enumerable: true,
    configurable: true,
    get() {
      return signer.client;
    },
  });

  for (const name of signerMemberNames(signer)) {
    if (name === "findCells" || name === "client") {
      continue;
    }
    Object.defineProperty(funding, name, {
      enumerable: true,
      configurable: true,
      get() {
        const desc = propertyDescriptor(signer, name);
        if (!desc) {
          return undefined;
        }
        if (typeof desc.value === "function") {
          return (desc.value as (...a: unknown[]) => unknown).bind(signer);
        }
        if (desc.get) {
          const value = desc.get.call(signer);
          // Getters may return unbound methods; bind so CCC calls keep the
          // original signer as `this` (private fields / receiver checks).
          if (typeof value === "function") {
            return (value as (...a: unknown[]) => unknown).bind(signer);
          }
          return value;
        }
        return desc.value;
      },
      set(v: unknown) {
        const desc = propertyDescriptor(signer, name);
        if (desc?.set) {
          desc.set.call(signer, v);
          return;
        }
        if (desc && desc.writable !== false) {
          (signer as unknown as Record<string | symbol, unknown>)[name] = v;
        }
      },
    });
  }

  return funding as unknown as ccc.Signer;
}

/**
 * Confirm every transaction input is still live after collection. RPC errors
 * from `getCellLive` propagate.
 */
export async function requireAllInputsLive(
  tx: ccc.Transaction,
  client: ccc.Client,
  context: string,
): Promise<void> {
  for (const input of tx.inputs) {
    const live = await client.getCellLive(input.previousOutput, true);
    if (!live) {
      throw new Error(
        `${context} input is not live: ${input.previousOutput.txHash}#${Number(input.previousOutput.index)}. ` +
          "CCC may have selected a spent cell from the client cache.",
      );
    }
  }
}
