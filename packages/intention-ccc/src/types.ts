import type { Cell, CellDep, OutPointLike, Script } from "@ckb-ccc/core";

/**
 * CID lock script configuration (Type ID reference).
 * code_hash = hash of the CID code cell's TYPE_ID type script
 */
export interface CidLockConfig {
  codeHash: string;
  hashType: "type";
  args?: string;
}

/**
 * Cell dep configuration for the CID code cell.
 */
export interface CidLockDepConfig {
  outPoint: {
    txHash: string;
    index: number;
  };
  depType: "code" | "depGroup";
}

/**
 * Optional xUDT asset configuration for Intention cells.
 */
export interface XUdtAsset {
  typeScript: Script;
  amount: bigint;
}

/**
 * Complete CID SDK configuration.
 */
export interface CidConfig {
  /**
   * CID lock identity (Type ID reference).
   * Default testnet: 0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326
   */
  cidLock: CidLockConfig;
  /**
   * Cell dep for the CID code cell (required for tx building).
   */
  cidLockDep: CidLockDepConfig;
  /**
   * Current live Process State Cell. Optional for send, discovery and point
   * lookup. Timeout checks, fee estimates and timeout_burn reclaim require
   * {@link CidTimeoutConfig}.
   */
  processStateOutPoint?: OutPointLike;
}

/**
 * CID SDK configuration for timeout checks, fee estimates and reclaim.
 * Live CID reads `timeout_blocks` from this Process state CellDep.
 */
export interface CidTimeoutConfig extends CidConfig {
  processStateOutPoint: OutPointLike;
}

/**
 * Intention cell lifecycle status.
 */
export type IntentionStatus = "live" | "spent" | "pending" | "unknown";

/**
 * Settlement hop type (inferred from transaction structure).
 */
export type SettlementHop = "digest_ok" | "digest_incompatible" | "timeout_burn" | "unknown";

/**
 * Decoded Intention cell information.
 */
export interface IntentionCell {
  cell: Cell;
  outPoint: {
    txHash: string;
    index: number;
  };
  processTypeHash: string;
  userLock: {
    codeHash: string;
    hashType: number;
    args: Uint8Array;
  };
  payload: Uint8Array;
  capacity: bigint;
  xUdt?: {
    typeScript: Script;
    amount: bigint;
  };
  status: IntentionStatus;
  settlementHop?: SettlementHop;
  spentTxHash?: string;
}

/**
 * Result of an Intention send operation.
 */
export interface SendIntentionResult {
  txHash: string;
  intentionOutPoint: {
    txHash: string;
    index: number;
  };
}

/**
 * Result of a timeout reclaim operation.
 */
export interface TimeoutReclaimResult {
  txHash: string;
}
