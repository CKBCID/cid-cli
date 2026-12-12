import { ccc } from "@ckb-ccc/core";

/**
 * CCC `completeInputsByCapacity` / `completeInputsByUdt` / `completeFeeBy`
 * collect via `signer.findCells`, which yields the client cache first and does
 * not check liveness. Skip spent cells so collection cannot add them.
 * RPC errors from `getCellLive` propagate.
 *
 * Uses `Reflect.get(target, prop, target)` so getters (including those that
 * read private fields on a Signer subclass) keep `this` bound to the real
 * signer, not the Proxy.
 */
export function signerSkippingSpentCells(signer: ccc.Signer): ccc.Signer {
  const client = signer.client;
  return new Proxy(signer, {
    get(target, prop, _receiver) {
      if (prop === "findCells") {
        return async function* (
          ...args: Parameters<ccc.Signer["findCells"]>
        ): AsyncGenerator<ccc.Cell> {
          for await (const cell of target.findCells(...args)) {
            const live = await client.getCellLive(cell.outPoint, true);
            if (!live) {
              continue;
            }
            yield live.cellOutput?.lock ? live : cell;
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      if (typeof value === "function") {
        return (value as (...a: unknown[]) => unknown).bind(target);
      }
      return value;
    },
  });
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
