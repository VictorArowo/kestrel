//! Kestrel's engine: the strategy format, indicators, and a backtester whose rule evaluation is
//! shared with paper trading.

pub mod backtest;
pub mod bar;
pub mod claims;
pub mod decide;
pub mod english;
pub mod eval;
pub mod evidence;
pub mod indicators;
pub mod metrics;
pub mod optimize;
pub mod provenance;
pub mod research;
pub mod rng;
pub mod strategy;
pub mod validate;
pub mod verdict;

pub use backtest::{BacktestConfig, BacktestResult};
pub use bar::Bar;
pub use eval::Market;
pub use strategy::Strategy;
