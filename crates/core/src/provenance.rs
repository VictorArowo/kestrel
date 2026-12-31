//! What a result was made from: the engine build and the exact bars, so two runs can be compared
//! and a stored one reproduced.

use sha2::{Digest, Sha256};

use crate::eval::Market;

/// The crate version, plus the git commit when the build knew it, like `0.1.0+f9880f0a1b2c`.
pub fn engine_version() -> &'static str {
    const VERSION: &str = env!("CARGO_PKG_VERSION");
    match option_env!("KESTREL_BUILD_COMMIT") {
        Some(commit) => {
            static FULL: std::sync::OnceLock<String> = std::sync::OnceLock::new();
            FULL.get_or_init(|| format!("{VERSION}+{commit}"))
        }
        None => VERSION,
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex(&Sha256::digest(bytes))
}

/// SHA-256 over every bar of `symbols` dated up to `end`, warm-up included, in a fixed order.
/// Adjusted prices are rewritten by later splits and dividends, so the same request can hash
/// differently months apart, which is exactly what this is here to show.
pub fn data_hash(market: &Market, symbols: &[String], end: i64) -> String {
    let mut names: Vec<&String> = symbols.iter().collect();
    names.sort();
    names.dedup();
    let mut h = Sha256::new();
    for sym in names {
        h.update(sym.as_bytes());
        h.update([0]);
        for b in market.bars(sym).unwrap_or(&[]) {
            if b.t > end {
                break;
            }
            h.update(b.t.to_le_bytes());
            for v in [b.o, b.h, b.l, b.c, b.v] {
                h.update(v.to_bits().to_le_bytes());
            }
        }
        h.update([1]);
    }
    hex(&h.finalize())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
