import { ccc } from "@ckb-ccc/core";

/**
 * Public JSON-RPC requestor when `client` is a CCC `ClientJsonRpc` (or a test
 * double exposing the same `requestor.request` surface). Used to read raw
 * `get_transaction` replies — CCC's transformer drops rejected/unknown txs with
 * a null body and `getTransaction` then falls back to a cached record.
 */
function getPublicJsonRpcRequestor(
  client: ccc.Client,
): { request: (method: string, params: unknown[]) => Promise<unknown> } | undefined {
  const requestor = (client as ccc.ClientJsonRpc).requestor;
  if (requestor && typeof requestor.request === "function") {
    return requestor;
  }
  return undefined;
}

export type CreatingTxResolution =
  | { outcome: "absent" }
  | { outcome: "non_collectable" }
  | {
      outcome: "present";
      status: "sent" | "pending" | "proposed" | "committed";
      response: ccc.ClientTransactionResponse;
      /**
       * Confirmation height when status is `"committed"`. Prefer the raw node's
       * `tx_status.block_number` after re-check so pack-header deps match the
       * current chain, not a stale cached height.
       */
      packHeight?: bigint;
      /**
       * Hash of the block that currently confirms the creating tx — only from
       * raw `tx_status.block_hash`. Never from CCC's cached transaction
       * `blockHash` (that can be an orphaned pre-reorg header). When unset,
       * reclaim loads the pack header via `getHeaderByNumberNoCache`.
       */
      packBlockHash?: ccc.Hex;
    };

/**
 * Confirmed creating-tx pack height. `packBlockHash` is set only from raw
 * `tx_status.block_hash` (never from CCC's cached transaction `blockHash`).
 */
export type CommittedCreatingConfirmation = {
  packHeight: bigint;
  packBlockHash?: ccc.Hex;
};

type RawTxStatusReply =
  | {
      transaction: unknown | null;
      tx_status?: {
        status?: string;
        block_number?: string | number | bigint;
        block_hash?: string;
      };
    }
  | null
  | undefined;

function packHeightFromRaw(raw: RawTxStatusReply): bigint | undefined {
  const bn = raw?.tx_status?.block_number;
  if (bn === undefined || bn === null) {
    return undefined;
  }
  return ccc.numFrom(bn);
}

function packBlockHashFromRaw(raw: RawTxStatusReply): ccc.Hex | undefined {
  const hash = raw?.tx_status?.block_hash;
  if (hash === undefined || hash === null || hash === "") {
    return undefined;
  }
  return ccc.hexFrom(hash);
}

function packHeightFromResponse(
  response: ccc.ClientTransactionResponse,
): bigint | undefined {
  if (response.blockNumber === undefined || response.blockNumber === null) {
    return undefined;
  }
  return ccc.numFrom(response.blockNumber);
}

/**
 * Re-check node status when CCC may be serving a stale cached record
 * (`sent` / `pending` / `proposed` / `committed`). Trusts the raw reply only —
 * no third `getTransactionNoCache` lookup.
 */
async function recheckCachedTxStatus(
  client: ccc.Client,
  txHash: string,
  cached: ccc.ClientTransactionResponse,
): Promise<CreatingTxResolution | null> {
  const requestor = getPublicJsonRpcRequestor(client);
  if (!requestor) {
    return null;
  }

  const raw = (await requestor.request("get_transaction", [
    ccc.hexFrom(txHash),
  ])) as RawTxStatusReply;

  if (raw == null) {
    // A fresh null reply is not confirmation. Only preserve CCC's local
    // just-sent state, which may not yet be visible at this RPC endpoint.
    return cached.status === "sent"
      ? { outcome: "present", status: "sent", response: cached }
      : { outcome: "non_collectable" };
  }

  const rawStatus = raw.tx_status?.status;
  if (rawStatus === "rejected" || rawStatus === "unknown") {
    return { outcome: "non_collectable" };
  }
  if (
    rawStatus === "pending" ||
    rawStatus === "proposed" ||
    rawStatus === "committed"
  ) {
    // Trust raw status; keep cached body (creating-tx outputs are immutable).
    // Neither confirmation field can safely fall back to a cached value:
    // the transaction may have been included in a different block after a reorg.
    if (rawStatus === "committed") {
      return {
        outcome: "present",
        status: rawStatus,
        response: cached,
        packHeight: packHeightFromRaw(raw),
        packBlockHash: packBlockHashFromRaw(raw),
      };
    }
    return {
      outcome: "present",
      status: rawStatus,
      response: cached,
    };
  }
  if (rawStatus === "sent") {
    return { outcome: "present", status: "sent", response: cached };
  }
  // Unrecognized raw status — treat as non-collectable
  return { outcome: "non_collectable" };
}

/**
 * Resolve the creating transaction for an Intention outpoint.
 *
 * When CCC reports `"sent"`, `"pending"`, `"proposed"`, or `"committed"`,
 * re-check via the public `client.requestor.request("get_transaction", …)` path
 * so a later node reply of
 * `{ transaction: null, tx_status.status: "rejected"|"unknown" }` is not hidden
 * by the cached record. Clients without a requestor keep using `getTransaction` only.
 */
export async function resolveCreatingTransaction(
  client: ccc.Client,
  txHash: string,
): Promise<CreatingTxResolution> {
  const response = await client.getTransaction(txHash);

  if (
    response &&
    (response.status === "sent" ||
      response.status === "pending" ||
      response.status === "proposed" ||
      response.status === "committed")
  ) {
    const rechecked = await recheckCachedTxStatus(client, txHash, response);
    if (rechecked) {
      return rechecked;
    }
    // No requestor: keep the client-provided status
  }

  if (!response) {
    return { outcome: "absent" };
  }
  if (
    response.status === "sent" ||
    response.status === "pending" ||
    response.status === "proposed" ||
    response.status === "committed"
  ) {
    return {
      outcome: "present",
      status: response.status,
      response,
      packHeight:
        response.status === "committed"
          ? packHeightFromResponse(response)
          : undefined,
      // No raw block_hash available (no requestor) — leave unset so
      // reclaim uses getHeaderByNumberNoCache instead of a stale cached hash.
    };
  }
  // CCC "rejected" / "unknown" / other (including rejected with a retained body)
  return { outcome: "non_collectable" };
}

/**
 * Confirmation of a creating transaction that is still `"committed"` after the
 * same raw re-check used by `getIntention`. Returns `null` when the tx is not
 * committed or when no confirmation height is available. RPC errors propagate.
 */
export async function getCommittedCreatingConfirmation(
  client: ccc.Client,
  txHash: string,
): Promise<CommittedCreatingConfirmation | null> {
  const resolved = await resolveCreatingTransaction(client, txHash);
  if (resolved.outcome !== "present" || resolved.status !== "committed") {
    return null;
  }
  if (resolved.packHeight === undefined) {
    return null;
  }
  return {
    packHeight: resolved.packHeight,
    packBlockHash: resolved.packBlockHash,
  };
}

/**
 * Pack height of a creating transaction that is still `"committed"` after the
 * same raw re-check used by `getIntention`. Returns `null` when the tx is not
 * committed or when no confirmation height is available. RPC errors propagate.
 */
export async function getCommittedCreatingPackHeight(
  client: ccc.Client,
  txHash: string,
): Promise<bigint | null> {
  const confirmation = await getCommittedCreatingConfirmation(client, txHash);
  return confirmation?.packHeight ?? null;
}
