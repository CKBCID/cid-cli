//! CKB deposit policy for this Process.
//!
//! Re-exports the Process-owned policy crate so Verify / assemble keep a stable
//! `crate::deposit` path. Protocol / CID impose no Intention or deposit floor.

pub use {{POLICY_CRATE}}::MIN_DEPOSIT_CAPACITY;
