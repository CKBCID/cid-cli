export interface JsonRpcResponse<T> {
  jsonrpc: string;
  id: number;
  result?: T;
  error?: { code: number; message: string; data?: unknown };
}

export class CkbRpc {
  constructor(readonly url: string) {}

  async call<T>(method: string, params: unknown[] = []): Promise<T> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method,
        params,
      }),
    });
    if (!res.ok) {
      throw new Error(`RPC HTTP ${res.status} from ${this.url}`);
    }
    const body = (await res.json()) as JsonRpcResponse<T>;
    if (body.error) {
      throw new Error(`RPC ${method}: ${body.error.message}`);
    }
    return body.result as T;
  }

  getTipBlockNumber(): Promise<string> {
    return this.call("get_tip_block_number");
  }

  getBlockchainInfo(): Promise<{ chain: string }> {
    return this.call("get_blockchain_info");
  }

  getTransaction(txHash: string): Promise<{
    transaction: { hash: string; outputs: unknown[]; outputs_data: string[] } | null;
    tx_status: { status: string; block_number?: string };
  } | null> {
    return this.call("get_transaction", [txHash]);
  }

  getLiveCell(
    outPoint: { tx_hash: string; index: string },
    withData = false,
  ): Promise<{ status: string; cell?: unknown }> {
    return this.call("get_live_cell", [outPoint, withData]);
  }

  getCells(
    searchKey: unknown,
    order: "asc" | "desc" = "asc",
    limit = "0x64",
    after?: string,
  ): Promise<{
    objects: Array<{
      out_point: { tx_hash: string; index: string };
      output: {
        capacity: string;
        lock: { code_hash: string; hash_type: string; args: string };
        type?: { code_hash: string; hash_type: string; args: string } | null;
      };
      output_data: string;
    }>;
    last_cursor?: string;
  }> {
    // Prefer indexer module method name used by ckb-indexer / light client bridges.
    const params: unknown[] = [searchKey, order, limit];
    if (after !== undefined) {
      params.push(after);
    }
    return this.call("get_cells", params);
  }

  sendTransaction(tx: unknown, outputsValidator: "passthrough" | "default" = "passthrough"): Promise<string> {
    return this.call("send_transaction", [tx, outputsValidator]);
  }

  getBlockHash(blockNumber: string): Promise<string> {
    return this.call("get_block_hash", [blockNumber]);
  }
}

export function toHexUint(n: number | bigint): string {
  return `0x${BigInt(n).toString(16)}`;
}
