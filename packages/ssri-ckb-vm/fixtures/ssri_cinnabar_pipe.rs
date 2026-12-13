//! Mimics `cinnabar_main!`: `pipe()` then `write(pipe.1, ssri_bytes)` via
//! ckb-std syscalls (SYS_PIPE 2604, SYS_CKB_WRITE 2605), not Linux fd 1.

#![no_std]
#![no_main]

use core::arch::asm;
use core::panic::PanicInfo;

const SYS_EXIT: u64 = 93;
const SYS_PIPE: u64 = 2604;
const SYS_CKB_WRITE: u64 = 2605;
const PAYLOAD: &[u8] = b"non-empty-init-state";

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    loop {}
}

unsafe fn ecall(a7: u64, a0: u64, a1: u64, a2: u64) -> u64 {
    let ret: u64;
    asm!(
        "ecall",
        inout("a0") a0 => ret,
        in("a1") a1,
        in("a2") a2,
        in("a7") a7,
        options(nostack)
    );
    ret
}

#[no_mangle]
pub extern "C" fn _start() -> ! {
    let mut fds = [0u64; 2];
    let pipe_rc = unsafe { ecall(SYS_PIPE, fds.as_mut_ptr() as u64, 0, 0) };
    if pipe_rc != 0 {
        unsafe {
            let _ = ecall(SYS_EXIT, 1, 0, 0);
        }
        loop {}
    }
    let write_fd = fds[1];
    let mut len = PAYLOAD.len() as u64;
    let write_rc = unsafe {
        ecall(
            SYS_CKB_WRITE,
            write_fd,
            PAYLOAD.as_ptr() as u64,
            &mut len as *mut u64 as u64,
        )
    };
    unsafe {
        let _ = ecall(SYS_EXIT, if write_rc == 0 { 0 } else { 2 }, 0, 0);
    }
    loop {}
}
