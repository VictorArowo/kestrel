//! Made-up markets for the integration tests.
#![allow(dead_code)]

use kestrel_core::bar::{Bar, DAY};
use kestrel_core::rng::Rng;
use kestrel_core::strategy::parse;
use kestrel_core::{BacktestConfig, Market, Strategy};
use serde_json::Value;

/// Monday 1 January 2024.
pub const T0: i64 = 1_704_067_200;

pub fn strategy(v: Value) -> Strategy {
    parse(v).unwrap()
}

/// Every day, like crypto.
pub fn every_day(n: i64) -> Vec<i64> {
    (0..n).map(|i| T0 + i * DAY).collect()
}

/// Monday to Friday, like stocks.
pub fn weekdays(n: i64) -> Vec<i64> {
    (0..n).filter(|i| i % 7 < 5).map(|i| T0 + i * DAY).collect()
}

/// Bars that open, trade and close at one price.
pub fn flat(days: &[i64], price: impl Fn(usize) -> f64) -> Vec<Bar> {
    days.iter()
        .enumerate()
        .map(|(i, &t)| {
            let c = price(i);
            Bar {
                t,
                o: c,
                h: c,
                l: c,
                c,
                v: 1.0,
            }
        })
        .collect()
}

/// A random walk. Each bar opens at the last close, plus a little overnight noise.
pub fn walk(days: &[i64], seed: u64, drift: f64, vol: f64) -> Vec<Bar> {
    let mut rng = Rng::new(seed);
    let mut p = 100.0;
    days.iter()
        .map(|&t| {
            let o = p * (vol * 0.3 * rng.normal()).exp();
            p = o * (drift - vol * vol / 2.0 + vol * rng.normal()).exp();
            Bar {
                t,
                o,
                h: o.max(p),
                l: o.min(p),
                c: p,
                v: 1000.0,
            }
        })
        .collect()
}

pub fn market(series: Vec<(&str, Vec<Bar>)>) -> Market {
    Market::new(
        series
            .into_iter()
            .map(|(s, b)| (s.to_string(), b))
            .collect(),
    )
}

pub fn free(start: i64, end: i64, benchmark: &str) -> BacktestConfig {
    BacktestConfig {
        slippage_bps: 0.0,
        crypto_fee_bps: 0.0,
        benchmark: Some(benchmark.into()),
        ..BacktestConfig::new(start, end)
    }
}
