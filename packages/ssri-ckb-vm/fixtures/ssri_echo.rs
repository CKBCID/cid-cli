#![no_std]
#![no_main]

use core::arch::asm;
use core::panic::PanicInfo;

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
    let mut buf = [0u8; 256];
    let n = unsafe { ecall(63, 0, buf.as_mut_ptr() as u64, buf.len() as u64) };
    unsafe {
        ecall(64, 1, buf.as_ptr() as u64, n);
        let _ = ecall(93, 0, 0, 0);
    }
    loop {}
}
