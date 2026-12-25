/**
 * @ckb-cid/intention-ccc
 *
 * CCC-based SDK for CID Intention sending and receiving.
 * Independently usable in browser and Node.js environments.
 *
 * @packageDocumentation
 */

// Export types
export type {
  CidLockConfig,
  CidLockDepConfig,
  XUdtAsset,
  CidConfig,
  CidTimeoutConfig,
  IntentionStatus,
  SettlementHop,
  IntentionCell,
  SendIntentionResult,
  TimeoutReclaimResult,
} from "./types.js";

// Export utilities and constants
export {
  DEFAULT_TESTNET_CID_LOCK,
  toCccHex,
  toCkbScript,
  fromCkbScript,
  occupiedCapacity,
  XUDT_CODE_HASH,
  XUDT_TESTNET_TYPE_HASH,
  isStandardXUdt,
  xUdtCellSatisfiesScript,
  decodeXUdtAmount,
  encodeXUdtAmount,
  encodeXUdtAmountRaw,
  assertXUdtAmount,
  XUDT_AMOUNT_MIN,
  XUDT_AMOUNT_MAX,
  MAX_REFUND_FEE,
} from "./utils.js";

// Export send functions
export {
  buildCompletedIntentionTx,
  sendIntention,
  estimateIntentionCost,
} from "./send.js";

// Export query functions
export {
  findIntentionsByProcess,
  findIntentionsByUser,
  getIntention,
  decodeIntentionCell,
  isCidIntentionLock,
  isValidOutputIndex,
  isTimeoutReached,
} from "./query.js";

// Export timeout functions
export {
  buildTimeoutReclaimTx,
  reclaimTimeout,
  estimateTimeoutReclaimFee,
  canReclaimTimeout,
} from "./timeout.js";

// Export timeout types
export type { TimeoutReclaimOptions } from "./timeout.js";

// Re-export commonly used CCC types for convenience
export type { Signer, Client, Script, Cell } from "@ckb-ccc/core";
export { ccc } from "@ckb-ccc/core";
