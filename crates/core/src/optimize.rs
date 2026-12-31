//! Parameter search by rolling walk-forward. Each fold picks parameters on the window before it
//! and is scored on the stretch after, which the choice never saw. The stitched stretches are the
//! honest estimate of what tuning this idea is worth; no single combination's score is.

use std::collections::HashSet;

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::backtest::{self, BacktestConfig, Benchmark, Point};
use crate::bar::{DAY, is_crypto};
use crate::eval::Market;
use crate::evidence::{self, Evidence};
use crate::metrics::{self, Metrics};
use crate::strategy::{self, Strategy};
use crate::validate;

pub const MAX_COMBINATIONS: usize = 500;
/// The rolling training window, as a share of the period. The rest is split into test folds.
const TRAIN_SHARE: f64 = 0.5;
const MIN_FOLD_DAYS: i64 = 60;

#[derive(Debug, Clone, Deserialize)]
pub struct Param {
    /// Either a JSON pointer (`/rules/0/when/lt/1`) or the path style validation reports
    /// (`rules[0].when.lt[1]`).
    pub path: String,
    pub values: Vec<Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OptimizeSpec {
    pub params: Vec<Param>,
    #[serde(default)]
    pub objective: Objective,
    #[serde(default = "default_folds")]
    pub folds: usize,
}

fn default_folds() -> usize {
    5
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Objective {
    #[default]
    Sharpe,
    Return,
    Calmar,
}

impl Objective {
    fn score(self, m: &Metrics) -> f64 {
        match self {
            Objective::Sharpe => m.sharpe,
            Objective::Return => m.total_return_pct,
            Objective::Calmar => m.calmar,
        }
    }
}

/// One set of parameters over the whole period. These are in-sample numbers: useful for seeing
/// the shape of the surface, not for judging the strategy.
#[derive(Debug, Clone, Serialize)]
pub struct Cell {
    pub values: Vec<Value>,
    /// None when the combination isn't a valid strategy or never held anything.
    pub score: Option<f64>,
    pub sharpe: Option<f64>,
    pub return_pct: Option<f64>,
    pub max_drawdown_pct: Option<f64>,
    pub trades: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Fold {
    pub train: (i64, i64),
    pub test: (i64, i64),
    /// The parameters that did best on the training window.
    pub values: Vec<Value>,
    pub train_score: f64,
    pub test_return_pct: f64,
    pub test_sharpe: f64,
    pub equal_weight_return_pct: f64,
    pub benchmark_return_pct: Option<f64>,
    pub beat_equal_weight: bool,
}

/// The test folds joined end to end: what you'd have earned retuning on schedule.
#[derive(Debug, Clone, Serialize)]
pub struct OutOfSample {
    pub start: i64,
    pub end: i64,
    pub equity: Vec<Point>,
    pub metrics: Metrics,
    pub benchmark: Option<Benchmark>,
    pub equal_weight: Benchmark,
    pub evidence: Evidence,
    pub folds: usize,
    pub folds_beating_equal_weight: usize,
}

#[derive(Debug, Clone, Serialize)]
pub struct Stability {
    /// Share of the combinations that traded whose score beats equal weight's, 0 to 100.
    pub beats_equal_weight_pct: f64,
    pub best_score: f64,
    pub median_score: f64,
    /// Average score of the suggested combination and its neighbours on the grid.
    pub neighbourhood_score: f64,
    /// How many different combinations the folds picked. Every fold picking its own is a sign
    /// there's nothing stable to find.
    pub distinct_choices: usize,
}

/// The combination in the middle of the best-scoring region rather than the best single score,
/// which is usually a lucky spike.
#[derive(Debug, Clone, Serialize)]
pub struct Suggested {
    pub values: Vec<Value>,
    pub strategy: Strategy,
    pub strategy_hash: String,
    pub metrics: Metrics,
}

#[derive(Debug, Clone, Serialize)]
pub struct OptimizeResult {
    pub objective: Objective,
    pub period: (i64, i64),
    pub combinations: usize,
    pub invalid: usize,
    pub never_traded: usize,
    /// The strategy as given, over the whole period.
    pub baseline: Metrics,
    pub folds: Vec<Fold>,
    pub out_of_sample: OutOfSample,
    pub params: Vec<ParamAxis>,
    /// Every combination, the first parameter varying fastest.
    pub surface: Vec<Cell>,
    pub stability: Stability,
    pub suggested: Suggested,
    /// Every distinct strategy that was evaluated, for the trial count.
    pub strategy_hashes: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ParamAxis {
    pub path: String,
    pub values: Vec<Value>,
}

/// The longest warm-up any combination could need, so enough history is loaded for all of them.
pub fn widest_lookback(s: &Strategy, spec: &OptimizeSpec) -> usize {
    let Ok(base) = serde_json::to_value(s) else {
        return s.lookback();
    };
    let largest = |p: &Param| axis(p).values.pop();
    let lookback = |params: &[Param]| {
        let mut doc = base.clone();
        for p in params {
            if let (Some(slot), Some(v)) = (doc.pointer_mut(&to_pointer(&p.path)), largest(p)) {
                *slot = v;
            }
        }
        strategy::parse(doc)
            .ok()
            // A value too big to be valid is reported as such later, not loaded for.
            .filter(|s| !validate::has_errors(&validate::validate(s)))
            .map_or(0, |s| s.lookback())
    };
    spec.params
        .iter()
        .map(|p| lookback(std::slice::from_ref(p)))
        .chain([lookback(&spec.params), s.lookback()])
        .max()
        .unwrap_or(0)
}

struct Run {
    strategy: Strategy,
    hash: String,
    equity: Vec<Point>,
    exposed: Vec<bool>,
    metrics: Metrics,
    active: bool,
}

pub fn optimize(
    s: &Strategy,
    market: &Market,
    cfg: &BacktestConfig,
    spec: &OptimizeSpec,
) -> Result<OptimizeResult, String> {
    if spec.params.is_empty() {
        return Err("give at least one parameter to vary".into());
    }
    let base = serde_json::to_value(s).map_err(|e| e.to_string())?;
    let pointers: Vec<String> = spec.params.iter().map(|p| to_pointer(&p.path)).collect();
    for (p, ptr) in spec.params.iter().zip(&pointers) {
        if base.pointer(ptr).is_none() {
            return Err(format!(
                "{} doesn't point at anything in the strategy",
                p.path
            ));
        }
        if p.values.is_empty() {
            return Err(format!("{} has no values to try", p.path));
        }
    }
    let axes: Vec<ParamAxis> = spec.params.iter().map(axis).collect();
    let sizes: Vec<usize> = axes.iter().map(|a| a.values.len()).collect();
    let combinations: usize = sizes.iter().product();
    if combinations > MAX_COMBINATIONS {
        return Err(format!(
            "{combinations} combinations is too many; keep it under {MAX_COMBINATIONS}"
        ));
    }

    let run = |strategy: Strategy| -> Option<Run> {
        let sim = backtest::simulate(&strategy, market, cfg).ok()?;
        Some(Run {
            hash: strategy.hash(),
            metrics: sim.metrics(),
            active: sim.exposed.iter().any(|e| *e),
            strategy,
            equity: sim.equity,
            exposed: sim.exposed,
        })
    };
    let baseline = run(s.clone()).ok_or("the strategy doesn't run on this period")?;
    let timeline: Vec<i64> = baseline.equity.iter().map(|p| p.t).collect();
    let windows = folds(cfg.start.max(timeline[0]), cfg.end, spec.folds)?;

    let grid: Vec<Vec<Value>> = (0..combinations)
        .map(|i| {
            let at = position(i, &sizes);
            axes.iter()
                .zip(at)
                .map(|(a, k)| a.values[k].clone())
                .collect()
        })
        .collect();
    let runs: Vec<Option<Run>> = grid
        .par_iter()
        .map(|values| {
            let mut doc = base.clone();
            for (ptr, v) in pointers.iter().zip(values) {
                *doc.pointer_mut(ptr)? = v.clone();
            }
            let strategy = strategy::parse(doc).ok()?;
            if validate::has_errors(&validate::validate(&strategy)) {
                return None;
            }
            run(strategy).filter(|r| r.equity.len() == timeline.len())
        })
        .collect();

    // Everything below reads slices of these full-period runs. That's still causal: a run's
    // returns up to any date depend only on bars up to that date.
    let equal_weight = backtest::equal_weight(s, market, cfg, &timeline);
    let benchmark =
        backtest::buy_and_hold(market, &cfg.benchmark_for(s), &timeline, cfg.initial_cash);

    let score = |r: &Run, from: i64, to: i64| -> f64 {
        let (a, b) = range(&timeline, from, to);
        // Sitting in cash scores zero, which would beat every honest loss.
        if !r.exposed[a..b].iter().any(|e| *e) {
            return f64::NEG_INFINITY;
        }
        let v = spec.objective.score(&slice_metrics(&r.equity, a, b));
        if v.is_finite() { v } else { f64::NEG_INFINITY }
    };

    let switch_cost = 2.0 * (cfg.slippage_bps + fee_bps(s, cfg)) / 10_000.0;
    let mut out: Vec<Fold> = Vec::new();
    let mut choices: Vec<usize> = Vec::new();
    let mut stitched = vec![Point {
        t: timeline[range(&timeline, windows[0].1.0, cfg.end)
            .0
            .saturating_sub(1)],
        v: cfg.initial_cash,
    }];
    for (train, test) in windows {
        let best = runs
            .iter()
            .enumerate()
            .filter_map(|(i, r)| Some((i, score(r.as_ref()?, train.0, train.1))))
            .filter(|(_, v)| v.is_finite())
            // The first of equals wins, so the result doesn't depend on thread timing.
            .fold(None, |best: Option<(usize, f64)>, (i, v)| match best {
                Some((_, b)) if b >= v => best,
                _ => Some((i, v)),
            });
        let Some((i, train_score)) = best else {
            return Err("no combination ever trades in the training window; widen the grid".into());
        };
        let chosen = runs[i].as_ref().unwrap();
        let (a, b) = range(&timeline, test.0, test.1);
        if a >= b {
            continue;
        }
        let mut v = stitched.last().unwrap().v;
        // Changing parameters means trading out of one set of positions into another.
        if choices.last() != Some(&i) {
            v *= 1.0 - switch_cost;
        }
        for (k, &t) in timeline.iter().enumerate().take(b).skip(a) {
            if k > 0 {
                v *= chosen.equity[k].v / chosen.equity[k - 1].v;
            }
            stitched.push(Point { t, v });
        }
        let test_metrics = slice_metrics(&chosen.equity, a, b);
        let own = slice_metrics(&equal_weight.equity, a, b).total_return_pct;
        out.push(Fold {
            train,
            test,
            values: grid[i].clone(),
            train_score,
            test_return_pct: test_metrics.total_return_pct,
            test_sharpe: test_metrics.sharpe,
            equal_weight_return_pct: own,
            benchmark_return_pct: benchmark
                .as_ref()
                .map(|b_| slice_metrics(&b_.equity, a, b).total_return_pct),
            beat_equal_weight: test_metrics.total_return_pct > own,
        });
        choices.push(i);
    }

    let (from, to) = (out[0].test.0, out.last().unwrap().test.1);
    let (a, b) = range(&timeline, from, to);
    let rebase = |curve: &Benchmark| {
        let equity: Vec<Point> = curve.equity[a.saturating_sub(1)..b].to_vec();
        Benchmark {
            symbol: curve.symbol.clone(),
            metrics: metrics::compute(&equity, &[], 1.0),
            equity,
        }
    };
    let own = rebase(&equal_weight);
    let hashes: HashSet<String> = runs.iter().flatten().map(|r| r.hash.clone()).collect();
    let mut strategy_hashes: Vec<String> = hashes.into_iter().collect();
    strategy_hashes.sort();
    let folds_beating = out.iter().filter(|f| f.beat_equal_weight).count();
    let out_of_sample = OutOfSample {
        start: from,
        end: stitched.last().unwrap().t,
        metrics: metrics::compute(&stitched, &[], 1.0),
        evidence: evidence::assess(
            &backtest::daily_returns(&stitched),
            Some(&backtest::daily_returns(&own.equity)),
            metrics::per_year(&stitched),
            // The folds chose for themselves, so the stitched curve is a single trial.
            1,
        ),
        equity: stitched,
        benchmark: benchmark.as_ref().map(rebase),
        equal_weight: own,
        folds: out.len(),
        folds_beating_equal_weight: folds_beating,
    };

    // The surface over the whole period, and the sturdiest place on it.
    let scores: Vec<Option<f64>> = runs
        .iter()
        .map(|r| {
            r.as_ref()
                .filter(|r| r.active)
                .map(|r| spec.objective.score(&r.metrics))
                .filter(|v| v.is_finite())
        })
        .collect();
    let around = |i: usize| -> Option<f64> {
        scores[i]?;
        let near = neighbours(i, &sizes);
        let sum: f64 = near.iter().map(|j| scores[*j].unwrap_or(0.0)).sum();
        Some(sum / near.len() as f64)
    };
    let (middle, neighbourhood_score) = (0..combinations)
        .filter_map(|i| Some((i, around(i)?)))
        .fold(None, |best: Option<(usize, f64)>, (i, v)| match best {
            Some((_, b)) if b >= v => best,
            _ => Some((i, v)),
        })
        .ok_or("no combination ever trades; widen the grid")?;
    let mut sorted: Vec<f64> = scores.iter().flatten().copied().collect();
    sorted.sort_by(f64::total_cmp);
    let par = spec.objective.score(&equal_weight.metrics);
    let picked = runs[middle].as_ref().unwrap();

    Ok(OptimizeResult {
        objective: spec.objective,
        period: (timeline[0], *timeline.last().unwrap()),
        combinations,
        invalid: runs.iter().filter(|r| r.is_none()).count(),
        never_traded: runs.iter().flatten().filter(|r| !r.active).count(),
        baseline: baseline.metrics,
        stability: Stability {
            beats_equal_weight_pct: sorted.iter().filter(|v| **v > par).count() as f64
                / sorted.len() as f64
                * 100.0,
            best_score: *sorted.last().unwrap(),
            median_score: sorted[sorted.len() / 2],
            neighbourhood_score,
            distinct_choices: choices.iter().collect::<HashSet<_>>().len(),
        },
        suggested: Suggested {
            values: grid[middle].clone(),
            strategy: picked.strategy.clone(),
            strategy_hash: picked.hash.clone(),
            metrics: picked.metrics.clone(),
        },
        folds: out,
        out_of_sample,
        surface: grid
            .into_iter()
            .zip(&runs)
            .zip(&scores)
            .map(|((values, r), score)| {
                let m = r.as_ref().filter(|r| r.active).map(|r| &r.metrics);
                Cell {
                    values,
                    score: *score,
                    sharpe: m.map(|m| m.sharpe),
                    return_pct: m.map(|m| m.total_return_pct),
                    max_drawdown_pct: m.map(|m| m.max_drawdown_pct),
                    trades: m.map_or(0, |m| m.trades),
                }
            })
            .collect(),
        params: axes,
        strategy_hashes,
    })
}

/// Values in ascending order without repeats, so neighbours on the grid are neighbours in value.
fn axis(p: &Param) -> ParamAxis {
    let mut values = p.values.clone();
    values.sort_by(|a, b| match (a.as_f64(), b.as_f64()) {
        (Some(x), Some(y)) => x.total_cmp(&y),
        _ => std::cmp::Ordering::Equal,
    });
    values.dedup();
    ParamAxis {
        path: p.path.clone(),
        values,
    }
}

type Window = (i64, i64);

/// Rolling windows: train on half the period, test on the next slice, step forward by that slice.
fn folds(start: i64, end: i64, count: usize) -> Result<Vec<(Window, Window)>, String> {
    let days = (end - start) / DAY;
    let train = (days as f64 * TRAIN_SHARE) as i64;
    let rest = days - train;
    let count = (count.clamp(2, 12) as i64).min(rest / MIN_FOLD_DAYS);
    if count < 2 {
        return Err("walk-forward tuning needs at least eight months of data".into());
    }
    Ok((0..count)
        .map(|i| {
            let from = start + (train + rest * i / count) * DAY;
            let to = if i + 1 == count {
                end
            } else {
                start + (train + rest * (i + 1) / count - 1) * DAY
            };
            ((from - train * DAY, from - DAY), (from, to))
        })
        .collect())
}

/// Index range of the bars dated `from..=to`.
fn range(timeline: &[i64], from: i64, to: i64) -> (usize, usize) {
    (
        timeline.partition_point(|t| *t < from),
        timeline.partition_point(|t| *t <= to),
    )
}

/// Metrics for bars `a..b`, measured from the close before them.
pub(crate) fn slice_metrics(equity: &[Point], a: usize, b: usize) -> Metrics {
    metrics::compute(&equity[a.saturating_sub(1)..b], &[], 1.0)
}

fn fee_bps(s: &Strategy, cfg: &BacktestConfig) -> f64 {
    if s.universe.symbols.iter().any(|x| is_crypto(x)) {
        cfg.crypto_fee_bps
    } else {
        cfg.stock_fee_bps
    }
}

/// Grid coordinates of combination `i`.
fn position(mut i: usize, sizes: &[usize]) -> Vec<usize> {
    sizes
        .iter()
        .map(|n| {
            let k = i % n;
            i /= n;
            k
        })
        .collect()
}

/// `i` and the combinations one step away along each axis.
fn neighbours(i: usize, sizes: &[usize]) -> Vec<usize> {
    let mut out = vec![i];
    let mut stride = 1;
    for (k, n) in position(i, sizes).into_iter().zip(sizes) {
        if k > 0 {
            out.push(i - stride);
        }
        if k + 1 < *n {
            out.push(i + stride);
        }
        stride *= n;
    }
    out
}

/// `rules[0].when.all[1].lt[0].rsi.period` → `/rules/0/when/all/1/lt/0/rsi/period`.
pub fn to_pointer(path: &str) -> String {
    if path.starts_with('/') {
        return path.to_string();
    }
    let mut out = String::new();
    for part in path.split('.') {
        let mut rest = part;
        if let Some(i) = rest.find('[') {
            out.push('/');
            out.push_str(&rest[..i]);
            rest = &rest[i..];
        } else {
            out.push('/');
            out.push_str(rest);
            continue;
        }
        for idx in rest.split('[').filter(|s| !s.is_empty()) {
            out.push('/');
            out.push_str(idx.trim_end_matches(']'));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_roll_forward_without_overlapping_their_training() {
        let f = folds(0, 1000 * DAY, 5).unwrap();
        assert_eq!(f.len(), 5);
        assert_eq!(f[4].1.1, 1000 * DAY);
        for (i, (train, test)) in f.iter().enumerate() {
            assert!(train.1 < test.0);
            assert_eq!((train.1 - train.0) / DAY, 499);
            if i > 0 {
                assert_eq!(test.0, f[i - 1].1.1 + DAY);
            }
        }
    }

    #[test]
    fn neighbours_step_along_each_axis() {
        // A 3 by 2 grid, first parameter fastest: 0 1 2 / 3 4 5.
        assert_eq!(neighbours(0, &[3, 2]), vec![0, 1, 3]);
        assert_eq!(neighbours(4, &[3, 2]), vec![4, 3, 5, 1]);
    }

    #[test]
    fn converts_paths_to_pointers() {
        assert_eq!(
            to_pointer("rules[0].when.all[1].lt[0].rsi.period"),
            "/rules/0/when/all/1/lt/0/rsi/period"
        );
        assert_eq!(to_pointer("risk.stop_loss_pct"), "/risk/stop_loss_pct");
        assert_eq!(to_pointer("/rules/0"), "/rules/0");
    }
}
