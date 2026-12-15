extern crate alloc;

use crate::classify::{
    classify_live_intention_excluding, classify_packed_intention, filter_reason_to_process_error,
};
use crate::host::{self, HostCell};
use crate::ProcessError;
use alloc::vec::Vec;
use cid_intention_filter::{read_capped_from, FILTER_ACCEPTED, FILTER_STDIN_MAX};
use {{POLICY_CRATE}}::{fee_from_tx_molecule_len, ProcessLockArgs};
use cid_protocol::{CidArgs, TYPE_ID_CODE_HASH};
use ckb_cinnabar_verifier::ssri::{SsriArgs, SsriSource};
use ckb_ssri_std::indexer::{
    Order as IndexerOrder, Script as IndexerScript, ScriptType, SearchKey,
};
use ckb_std::ckb_types::packed::{
    Byte32, Bytes, CellInput, CellOutput, OutPoint, RawTransaction, Script, Transaction,
};
use ckb_std::ckb_types::prelude::*;
use serde::{Deserialize, Serialize};

/// Max Intentions the sequencer may feed this round (scaffold default).
const MAX_INTENTIONS: u32 = 4;
/// Intentions per `Process.handle` call (scaffold default).
const HANDLE_SIZE: u32 = 4;

const SHANNONS_PER_BYTE: u64 = 100_000_000;

/// Host submit path merges code `cell_deps` (CID + Process at minimum) after
/// assemble. Fee is sized against that larger tx while leaving `cell_deps`
/// empty here so the host-merge behaviour stays unchanged.
const HOST_MERGED_CELL_DEP_RESERVE: u64 = 2;
/// Packed molecule `CellDep` size (OutPoint 36 + dep_type 1).
const CELL_DEP_MOLECULE_SIZE: u64 = 37;

// Default lock code_hash for beneficiary outputs (placeholder for raw lock_args tests)
const DEFAULT_LOCK_CODE_HASH: [u8; 32] = [
    0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99,
    0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99,
];

/// Indexer scan order for `Process.batch` (molecule union: Asc = 0, Desc = 1).
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub enum Order {
    Asc,
    Desc,
}

/// `Process.batch` stdout — serde_molecule table.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BatchPlan {
    pub max_intentions: u32,
    pub order: Order,
    pub handle_size: u32,
}

/// One Intention cell as fed to `Process.handle` (packed OutPoint / CellOutput + data).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct IntentionCell {
    pub out_point: Vec<u8>,
    pub output: Vec<u8>,
    pub data: Vec<u8>,
}

/// `Process.handle` stdin — serde_molecule table.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HandleRequest {
    pub context: Vec<u8>,
    #[serde(with = "serde_molecule::dynvec_serde")]
    pub intentions: Vec<IntentionCell>,
}

/// Process-internal round context (opaque to the sequencer; serde_molecule table).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RoundContext {
    #[serde(with = "serde_molecule::dynvec_serde")]
    pub selected: Vec<IntentionCell>,
}

fn encode_context(ctx: &RoundContext) -> Result<Vec<u8>, ProcessError> {
    serde_molecule::to_vec(ctx, false).map_err(|_| ProcessError::ReadFailed)
}

fn decode_context(bytes: &[u8]) -> Result<RoundContext, ProcessError> {
    if bytes.is_empty() {
        return Ok(RoundContext::default());
    }
    serde_molecule::from_slice(bytes, false).map_err(|_| ProcessError::ReadFailed)
}

fn fee_sizing_molecule_len(tx_molecule_len: u64) -> u64 {
    tx_molecule_len.saturating_add(HOST_MERGED_CELL_DEP_RESERVE.saturating_mul(CELL_DEP_MOLECULE_SIZE))
}

/// SSRI handler for `Process.init_state`.
///
/// Stdin: `instance_salt` bytes (may be empty).
/// Stdout: **only** the initial Process state cell data.
///
/// Default returns empty data so Process authors can fill in an encoding later.
/// The salt is accepted (and ignored) so a later implementation can key off it
/// without changing the SSRI calling convention.
pub fn init_state_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let _instance_salt = read_stdin()?;
    Ok(Vec::new())
}

/// SSRI handler for `Process.new_context`.
///
/// Stdin: empty.
/// Stdout: initial round context as raw bytes (Process-internal serde).
/// Does not use host queries (executor MockHost).
pub fn new_context_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    encode_context(&RoundContext::default())
}

/// SSRI handler for `Process.batch`.
///
/// Stdin: empty.
/// Stdout: serde_molecule `BatchPlan` table
/// (`max_intentions`, `order`, `handle_size`).
pub fn batch_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let plan = BatchPlan {
        max_intentions: MAX_INTENTIONS,
        order: Order::Asc,
        handle_size: HANDLE_SIZE,
    };
    serde_molecule::to_vec(&plan, false).map_err(|_| ProcessError::ReadFailed)
}

/// SSRI handler for `Process.handle` (replaces `Process.filter`).
///
/// Stdin: serde_molecule `HandleRequest` (`context` + Intention array).
/// Stdout: updated context as raw bytes.
///
/// Classifies each Intention for Process business compliance, appends accepted
/// cells to the round context, and leaves rejected ones out. Sequencer does not
/// interpret the selection — assemble decides what to spend. Empty stdin is an
/// error; an empty intention list still encodes as a non-empty molecule table.
pub fn handle_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let raw = read_stdin_capped(FILTER_STDIN_MAX)?;
    let req: HandleRequest =
        serde_molecule::from_slice(&raw, false).map_err(|_| ProcessError::ReadFailed)?;
    let mut ctx = decode_context(&req.context)?;
    for cell in &req.intentions {
        if classify_packed_intention(&cell.output, &cell.data) == FILTER_ACCEPTED {
            if (ctx.selected.len() as u32) >= MAX_INTENTIONS {
                break;
            }
            ctx.selected.push(cell.clone());
        }
    }
    encode_context(&ctx)
}

struct IntentionView {
    capacity: u64,
    lock_args: Vec<u8>,
    data: Vec<u8>,
    type_script: Option<Script>,
    out_point: OutPoint,
}

/// SSRI handler for `Process.assemble`.
///
/// Stdin: raw context bytes.
/// Stdout: empty = none (skip this round); otherwise packed molecule `Transaction`.
///
/// Resolves the live Process state via host `get_cells` (TYPE_ID prefix search
/// matched to Intention `process_type_hash`). Intention inputs are loaded live;
/// a failed lookup aborts — handle-time bytes are not reused.
pub fn assemble_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let raw = read_stdin()?;
    let ctx = decode_context(&raw)?;
    if ctx.selected.is_empty() {
        return Ok(Vec::new());
    }

    // Tip probe so backends exercise header/tip host queries during assemble.
    let _ = host::block_hash(0);

    let count = ctx.selected.len() as u32;
    if !(1..=MAX_INTENTIONS).contains(&count) {
        return Err(ProcessError::IncompatibleBatch);
    }

    let mut process_type_hash: Option<[u8; 32]> = None;
    let mut intention_ops = Vec::with_capacity(ctx.selected.len());
    for cell in &ctx.selected {
        let op = OutPoint::from_slice(&cell.out_point).map_err(|_| ProcessError::ReadFailed)?;
        intention_ops.push(op);
        let output = CellOutput::from_slice(&cell.output).map_err(|_| ProcessError::ReadFailed)?;
        let cid = CidArgs::decode(&output.lock().args().raw_data())
            .map_err(|_| ProcessError::IncompatibleBatch)?;
        if let Some(expected) = process_type_hash {
            if cid.process_type_hash != expected {
                return Err(ProcessError::IncompatibleBatch);
            }
        } else {
            process_type_hash = Some(cid.process_type_hash);
        }
    }
    let process_type_hash = process_type_hash.ok_or(ProcessError::IncompatibleBatch)?;
    let (process_op, process_cell) = find_process_state(process_type_hash)?;

    let expected_cid = ProcessLockArgs::decode(&process_cell.output.lock().args().raw_data())
        .map_err(|_| ProcessError::ProcessLockArgsInvalid)?;
    let process_lock_code: [u8; 32] = process_cell.output.lock().code_hash().unpack();

    let mut intentions = Vec::with_capacity(intention_ops.len());
    for op in &intention_ops {
        // Live only — do not fall back to handle-time bytes (may already be spent).
        let item = host::get_cell_by_out_point(op)?;
        let lock = item.output.lock();
        let live_cid = CidArgs::decode(&lock.args().raw_data())
            .map_err(|_| ProcessError::IncompatibleBatch)?;
        if live_cid.process_type_hash != process_type_hash {
            return Err(ProcessError::IncompatibleBatch);
        }
        let code_hash: [u8; 32] = lock.code_hash().unpack();
        let hash_type: u8 = lock.hash_type().into();
        if !expected_cid.matches_intention_lock(&code_hash, hash_type) {
            return Err(ProcessError::CidLockMismatch);
        }
        let capacity: u64 = item.output.capacity().unpack();
        let type_script = item.output.type_().to_opt();
        let reason = classify_live_intention_excluding(
            &lock,
            capacity,
            type_script.as_ref(),
            &item.data,
            Some(&process_lock_code),
        );
        if reason != FILTER_ACCEPTED {
            return Err(
                filter_reason_to_process_error(reason).unwrap_or(ProcessError::IncompatibleBatch)
            );
        }
        intentions.push(IntentionView {
            capacity,
            lock_args: lock.args().raw_data().to_vec(),
            data: item.data.clone(),
            type_script,
            out_point: op.clone(),
        });
    }

    let mut inputs = Vec::with_capacity(1 + intentions.len());
    inputs.push(
        CellInput::new_builder()
            .previous_output(process_op)
            .build(),
    );
    for intention in &intentions {
        inputs.push(
            CellInput::new_builder()
                .previous_output(intention.out_point.clone())
                .build(),
        );
    }
    let input_count = inputs.len();
    let empty_witnesses = || -> Vec<Bytes> { (0..input_count).map(|_| Bytes::default()).collect() };

    let mut outputs = Vec::with_capacity(1 + intentions.len());
    let mut outputs_data = Vec::with_capacity(1 + intentions.len());
    outputs.push(process_cell.output.clone());
    outputs_data.push(process_cell.data.clone());
    push_beneficiaries(&mut outputs, &mut outputs_data, &intentions);

    // Leave cell_deps empty; host merges submit deps. Fee reserves that growth.
    let sized = Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .inputs(inputs.pack())
                .outputs(outputs.pack())
                .outputs_data(outputs_data.into_iter().map(Bytes::from).pack())
                .build(),
        )
        .witnesses(empty_witnesses().pack())
        .build();

    let fee = fee_from_tx_molecule_len(fee_sizing_molecule_len(sized.as_slice().len() as u64));
    let process_cap: u64 = process_cell.output.capacity().unpack();
    let occupied = occupied_capacity_shannons(&process_cell.output, process_cell.data.len());
    let recreate_cap = process_cap
        .checked_sub(fee)
        .ok_or(ProcessError::CapacityInsufficient)?;
    if recreate_cap < occupied {
        return Err(ProcessError::CapacityInsufficient);
    }

    let recreate = process_cell
        .output
        .clone()
        .as_builder()
        .capacity(recreate_cap)
        .build();

    let mut outputs = Vec::with_capacity(1 + intentions.len());
    let mut outputs_data = Vec::with_capacity(1 + intentions.len());
    outputs.push(recreate);
    outputs_data.push(process_cell.data.clone());
    push_beneficiaries(&mut outputs, &mut outputs_data, &intentions);

    let tx = Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .inputs(inputs.pack())
                .outputs(outputs.pack())
                .outputs_data(outputs_data.into_iter().map(Bytes::from).pack())
                .build(),
        )
        .witnesses(empty_witnesses().pack())
        .build();
    Ok(tx.as_slice().to_vec())
}

/// Locate the live Process state cell whose TYPE_ID script hash equals
/// `process_type_hash`. Matches indexer page metadata before loading live data.
fn find_process_state(process_type_hash: [u8; 32]) -> Result<(OutPoint, HostCell), ProcessError> {
    let search_key = SearchKey {
        script: IndexerScript {
            code_hash: TYPE_ID_CODE_HASH,
            hash_type: 1, // ScriptHashType::Type
            args: Vec::new(),
        },
        script_type: ScriptType::Type,
        script_search_mode: None, // prefix default
        filter: None,
        with_data: Some(false),
        group_by_transaction: None,
    };
    let mut cursor: Vec<u8> = Vec::new();
    loop {
        let page = host::get_cells_by_search_key(&search_key, IndexerOrder::Asc, 16, &cursor)?;
        if page.objects.is_empty() {
            break;
        }
        for cell in &page.objects {
            let Some(ref typ) = cell.output.type_ else {
                continue;
            };
            let hash = indexer_script_hash(typ)?;
            if hash != process_type_hash {
                continue;
            }
            let op = OutPoint::new_builder()
                .tx_hash(
                    Byte32::from_slice(&cell.out_point.tx_hash)
                        .map_err(|_| ProcessError::HostQueryFailed)?,
                )
                .index(cell.out_point.index)
                .build();
            let live = host::get_cell_by_out_point(&op)?;
            return Ok((op, live));
        }
        if page.last_cursor.is_empty() || page.last_cursor == cursor {
            break;
        }
        cursor = page.last_cursor;
    }
    Err(ProcessError::ReadFailed)
}

fn indexer_script_hash(script: &IndexerScript) -> Result<[u8; 32], ProcessError> {
    let code_hash =
        Byte32::from_slice(&script.code_hash).map_err(|_| ProcessError::HostQueryFailed)?;
    let packed = Script::new_builder()
        .code_hash(code_hash)
        .hash_type(script.hash_type)
        .args(Bytes::from(script.args.clone()))
        .build();
    Ok(packed.calc_script_hash().unpack())
}

fn push_beneficiaries(
    outputs: &mut Vec<CellOutput>,
    outputs_data: &mut Vec<Vec<u8>>,
    intentions: &[IntentionView],
) {
    for intention in intentions {
        let lock = beneficiary_lock(intention.lock_args.clone());
        let mut output = CellOutput::new_builder()
            .capacity(intention.capacity)
            .lock(lock);
        if let Some(ref typ) = intention.type_script {
            output = output.type_(Some(typ.clone()).pack());
        }
        outputs.push(output.build());
        outputs_data.push(intention.data.clone());
    }
}

fn occupied_capacity_shannons(output: &CellOutput, data_len: usize) -> u64 {
    let lock = output.lock();
    let mut bytes = 8 + 32 + 1 + lock.args().raw_data().len() + data_len;
    if let Some(type_script) = output.type_().to_opt() {
        bytes += 32 + 1 + type_script.args().raw_data().len();
    }
    bytes as u64 * SHANNONS_PER_BYTE
}

fn read_stdin() -> Result<Vec<u8>, ProcessError> {
    read_stdin_capped(FILTER_STDIN_MAX)
}

fn read_stdin_capped(max: usize) -> Result<Vec<u8>, ProcessError> {
    // Accept exactly `max` bytes; reject only payloads larger than `max`.
    read_capped_from(max, |dst| {
        ckb_std::syscalls::read(0, dst).map_err(|_| cid_intention_filter::CappedReadError::Read)
    })
    .map_err(|_| ProcessError::ReadFailed)
}

fn beneficiary_lock(lock_args: Vec<u8>) -> Script {
    if let Ok(cid) = CidArgs::decode(&lock_args) {
        if let Ok(script) = cid.entry.payload.to_script() {
            if let Ok(code_hash) = Byte32::from_slice(&script.code_hash) {
                return Script::new_builder()
                    .code_hash(code_hash)
                    .hash_type(script.hash_type)
                    .args(Bytes::from(script.args))
                    .build();
            }
        }
    }

    Script::new_builder()
        .code_hash(Byte32::from_slice(&DEFAULT_LOCK_CODE_HASH).unwrap())
        .hash_type(0u8)
        .args(Bytes::from(lock_args))
        .build()
}
