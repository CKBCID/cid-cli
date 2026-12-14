//! In-process CKB-VM SSRI host (stdin/stdout + vm_version = u64::MAX).
//!
//! Mirrors `cid-process-executor` `vm::call_ssri_method` enough to run
//! `Process.init_state` (and other argv-based SSRI methods that only use stdio).

use ckb_hash::blake2b_256;
use ckb_vm::cost_model::estimate_cycles;
use ckb_vm::registers::{A0, A1, A2, A7};
use ckb_vm::{
    Bytes, CoreMachine, DefaultCoreMachine, DefaultMachineBuilder, Error as VmError, Memory,
    Register, SparseMemory, SupportMachine, Syscalls, ISA_A, ISA_B, ISA_IMC, ISA_MOP,
};
use std::collections::HashSet;
use std::os::raw::{c_char, c_int, c_uchar};
use std::slice;
use std::sync::{Arc, Mutex};

pub const SSRI_VM_VERSION: u64 = u64::MAX;
const MAX_CYCLES: u64 = 70_000_000;
const MAX_HOST_BUFFER: usize = 1024 * 1024;

const SYS_READ: u64 = 63;
const SYS_WRITE: u64 = 64;
const SYS_EXIT: u64 = 93;
const SYS_CKB_VM_VERSION: u64 = 2041;
const SYS_DEBUG: u64 = 2177;
const SYS_CKB_WRITE: u64 = 2605;
const SYS_CKB_READ: u64 = 2606;
const SYS_CLOSE: u64 = 2608;
const SYS_PIPE: u64 = 2604;
const SYS_INHERITED_FDS: u64 = 2607;

struct SsriSyscalls {
    input: Arc<Mutex<Vec<u8>>>,
    output: Arc<Mutex<Vec<u8>>>,
    exit_code: Arc<Mutex<Option<i8>>>,
    next_fd: Arc<Mutex<u64>>,
    /// Write ends from `syscalls::pipe()` (`cinnabar_main!` SSRI return path).
    pipe_write_fds: Arc<Mutex<HashSet<u64>>>,
}

impl SsriSyscalls {
    fn new(input: Vec<u8>) -> Self {
        Self {
            input: Arc::new(Mutex::new(input)),
            output: Arc::new(Mutex::new(Vec::new())),
            exit_code: Arc::new(Mutex::new(None)),
            // 0/1/2 are stdin/stdout/stderr; ckb-std pipes start above those.
            next_fd: Arc::new(Mutex::new(3)),
            pipe_write_fds: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    fn is_output_fd(&self, fd: u64) -> bool {
        fd == 1 || self.pipe_write_fds.lock().unwrap().contains(&fd)
    }
}

fn append_capped(buf: &mut Vec<u8>, data: &[u8]) -> Result<(), VmError> {
    if buf.len().saturating_add(data.len()) > MAX_HOST_BUFFER {
        return Err(VmError::External("host buffer cap exceeded".into()));
    }
    buf.extend_from_slice(data);
    Ok(())
}

impl<Mac: SupportMachine> Syscalls<Mac> for SsriSyscalls {
    fn initialize(&mut self, _machine: &mut Mac) -> Result<(), VmError> {
        Ok(())
    }

    fn ecall(&mut self, machine: &mut Mac) -> Result<bool, VmError> {
        let syscall_num = machine.registers()[A7].to_u64();
        match syscall_num {
            SYS_READ => {
                let fd = machine.registers()[A0].to_u64();
                let buf_addr = machine.registers()[A1].to_u64();
                let len = machine.registers()[A2].to_u64() as usize;
                if fd == 0 {
                    let mut input = self.input.lock().unwrap();
                    let to_read = std::cmp::min(len, input.len());
                    if to_read > 0 {
                        let data: Vec<u8> = input.drain(..to_read).collect();
                        machine.memory_mut().store_bytes(buf_addr, &data)?;
                    }
                    machine.set_register(A0, Mac::REG::from_u64(to_read as u64));
                } else {
                    machine.set_register(A0, Mac::REG::from_u64(0));
                }
                Ok(true)
            }
            SYS_WRITE => {
                let fd = machine.registers()[A0].to_u64();
                let buf_addr = machine.registers()[A1].to_u64();
                let len = machine.registers()[A2].to_u64();
                if self.is_output_fd(fd) {
                    let buf = machine.memory_mut().load_bytes(buf_addr, len)?;
                    append_capped(&mut self.output.lock().unwrap(), &buf)?;
                }
                machine.set_register(A0, Mac::REG::from_u64(len));
                Ok(true)
            }
            SYS_CKB_WRITE => {
                let fd = machine.registers()[A0].to_u64();
                let buf_ptr = machine.registers()[A1].to_u64();
                let len_ptr = machine.registers()[A2].to_u64();
                let len_bytes = machine.memory_mut().load_bytes(len_ptr, 8)?;
                let len = u64::from_le_bytes(len_bytes.as_ref().try_into().unwrap());
                let data = machine.memory_mut().load_bytes(buf_ptr, len)?;
                if self.is_output_fd(fd) {
                    append_capped(&mut self.output.lock().unwrap(), &data)?;
                }
                machine
                    .memory_mut()
                    .store_bytes(len_ptr, &len.to_le_bytes())?;
                machine.set_register(A0, Mac::REG::from_u64(0));
                Ok(true)
            }
            SYS_CKB_READ => {
                let fd = machine.registers()[A0].to_u64();
                let buf_ptr = machine.registers()[A1].to_u64();
                let len_ptr = machine.registers()[A2].to_u64();
                let len_bytes = machine.memory_mut().load_bytes(len_ptr, 8)?;
                let len = u64::from_le_bytes(len_bytes.as_ref().try_into().unwrap()) as usize;
                let bytes_read = if fd == 0 {
                    let mut input = self.input.lock().unwrap();
                    let to_read = std::cmp::min(len, input.len());
                    if to_read > 0 {
                        let data: Vec<u8> = input.drain(..to_read).collect();
                        machine.memory_mut().store_bytes(buf_ptr, &data)?;
                    }
                    to_read
                } else {
                    0
                };
                machine
                    .memory_mut()
                    .store_bytes(len_ptr, &(bytes_read as u64).to_le_bytes())?;
                machine.set_register(A0, Mac::REG::from_u64(0));
                Ok(true)
            }
            SYS_PIPE => {
                // ckb-std `syscalls::pipe()`: A0 points at `[u64; 2]` (read_fd, write_fd).
                // `cinnabar_main!` then `write(pipe.1, ssri_bytes)`.
                let fds_ptr = machine.registers()[A0].to_u64();
                let mut next = self.next_fd.lock().unwrap();
                let read_fd = *next;
                let write_fd = *next + 1;
                *next += 2;
                drop(next);
                self.pipe_write_fds.lock().unwrap().insert(write_fd);
                let mut pair = [0u8; 16];
                pair[..8].copy_from_slice(&read_fd.to_le_bytes());
                pair[8..].copy_from_slice(&write_fd.to_le_bytes());
                machine.memory_mut().store_bytes(fds_ptr, &pair)?;
                machine.set_register(A0, Mac::REG::from_u64(0));
                Ok(true)
            }
            SYS_CLOSE | SYS_DEBUG | SYS_INHERITED_FDS => {
                machine.set_register(A0, Mac::REG::from_u64(0));
                Ok(true)
            }
            SYS_EXIT => {
                let code = machine.registers()[A0].to_i8();
                *self.exit_code.lock().unwrap() = Some(code);
                Err(VmError::InvalidEcall(SYS_EXIT))
            }
            SYS_CKB_VM_VERSION => {
                machine.set_register(A0, Mac::REG::from_u64(SSRI_VM_VERSION));
                Ok(true)
            }
            n if (2041..=3000).contains(&n) => {
                machine.set_register(A0, Mac::REG::from_u64(1));
                Ok(true)
            }
            _ => Ok(false),
        }
    }
}

fn ssri_method_argv0(method_path: &str) -> String {
    let hash = blake2b_256(method_path.as_bytes());
    hex::encode(&hash[0..8])
}

fn call_ssri_method(binary: &[u8], method_path: &str, input: &[u8]) -> Result<Vec<u8>, String> {
    let syscalls = SsriSyscalls::new(input.to_vec());
    let output_handle = syscalls.output.clone();
    let exit_handle = syscalls.exit_code.clone();

    let isa = ISA_IMC | ISA_A | ISA_B | ISA_MOP;
    let core_machine =
        DefaultCoreMachine::<u64, SparseMemory<u64>>::new(isa, SSRI_VM_VERSION as u32, MAX_CYCLES);
    let mut machine = DefaultMachineBuilder::new(core_machine)
        .instruction_cycle_func(Box::new(estimate_cycles))
        .syscall(Box::new(syscalls))
        .build();

    let code = Bytes::from(binary.to_vec());
    let method_id_hex = ssri_method_argv0(method_path);
    let args = vec![Bytes::from(method_id_hex.into_bytes())];
    machine
        .load_program(&code, args.into_iter().map(Ok))
        .map_err(|e| format!("failed to load program: {e:?}"))?;

    let result = machine.run();
    let final_code = if let Some(code) = *exit_handle.lock().unwrap() {
        code
    } else {
        machine.registers()[A0].to_i8()
    };

    match result {
        Err(VmError::CyclesExceeded) => Err("cycles exceeded".into()),
        Ok(_) | Err(VmError::InvalidEcall(SYS_EXIT)) => {
            if final_code != 0 {
                return Err(format!("exit code {final_code}"));
            }
            Ok(output_handle.lock().unwrap().clone())
        }
        Err(e) => Err(format!("VM error: {e:?}")),
    }
}

/// C ABI: returns 0 on success. `out_len` is capacity in / actual length out.
#[no_mangle]
pub unsafe extern "C" fn cid_ssri_call(
    elf: *const c_uchar,
    elf_len: usize,
    method: *const c_char,
    stdin: *const c_uchar,
    stdin_len: usize,
    out: *mut c_uchar,
    out_len: *mut usize,
    err: *mut c_char,
    err_len: usize,
) -> c_int {
    if elf.is_null() || method.is_null() || out_len.is_null() {
        return -1;
    }
    let elf = slice::from_raw_parts(elf, elf_len);
    let method = match std::ffi::CStr::from_ptr(method).to_str() {
        Ok(s) => s,
        Err(_) => return write_err(err, err_len, "method is not utf-8"),
    };
    let input = if stdin.is_null() {
        &[][..]
    } else {
        slice::from_raw_parts(stdin, stdin_len)
    };
    match call_ssri_method(elf, method, input) {
        Ok(bytes) => {
            let cap = *out_len;
            *out_len = bytes.len();
            if bytes.len() > cap {
                return write_err(err, err_len, "output buffer too small");
            }
            if !out.is_null() && !bytes.is_empty() {
                std::ptr::copy_nonoverlapping(bytes.as_ptr(), out, bytes.len());
            }
            0
        }
        Err(message) => write_err(err, err_len, &message),
    }
}

unsafe fn write_err(err: *mut c_char, err_len: usize, message: &str) -> c_int {
    if !err.is_null() && err_len > 0 {
        let bytes = message.as_bytes();
        let n = std::cmp::min(bytes.len(), err_len - 1);
        std::ptr::copy_nonoverlapping(bytes.as_ptr() as *const c_char, err, n);
        *err.add(n) = 0;
    }
    -1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv0_is_16_hex_chars() {
        let hash = blake2b_256(b"Process.init_state");
        assert_eq!(hex::encode(&hash[0..8]).len(), 16);
    }

    #[test]
    fn echo_elf_stdout_is_stdin() {
        let elf = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/fixtures/ssri_echo.elf"
        ))
        .expect("fixture ELF");
        let out = call_ssri_method(&elf, "Process.init_state", b"salt-bytes").expect("vm");
        assert_eq!(out, b"salt-bytes");
    }

    #[test]
    fn cinnabar_pipe_return_is_captured() {
        let elf = std::fs::read(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/fixtures/ssri_cinnabar_pipe.elf"
        ))
        .expect("cinnabar pipe fixture ELF");
        let out = call_ssri_method(&elf, "Process.init_state", b"ignored-salt").expect("vm");
        assert_eq!(out, b"non-empty-init-state");
    }
}
