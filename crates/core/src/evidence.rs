//! How much a return series proves: a Sharpe ratio with its uncertainty, what luck alone would
//! have produced after this many tries, and how confident we can be that it beat a benchmark.
//!
//! Everything statistical the verdict relies on comes through [`Evidence`] and [`assess`]. The
//! maths is `tape-stats`, shared with [tape](https://github.com/VictorArowo/tape), whose
//! `docs/statistics.md` gives the formulas, their sources and their limits. This module turns its
//! per-day answers into yearly ones and decides what to say when there's nothing to measure.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Evidence {
    /// Daily returns behind these numbers.
    pub observations: usize,
    /// Annualised, zero risk-free rate.
    pub sharpe: f64,
    /// Standard error of `sharpe`, also annualised.
    pub sharpe_se: f64,
    /// 95% confidence interval for `sharpe`.
    pub ci95: [f64; 2],
    /// How many variants had been tried when this was measured, this one included.
    pub trials: usize,
    /// The best Sharpe you should expect from `trials` strategies with no skill at all.
    pub luck_sharpe: f64,
    /// Sharpe of the daily return above the benchmark's.
    pub excess_sharpe: Option<f64>,
    pub excess_sharpe_se: Option<f64>,
    /// One-sided confidence that the average daily return beats the benchmark's. This says how
    /// surprising the result would be without an edge; it isn't the probability of an edge.
    pub prob_beats_benchmark: Option<f64>,
}

/// `benchmark` lines up with `returns` day by day. `per_year` is how many returns make a year.
pub fn assess(
    returns: &[f64],
    benchmark: Option<&[f64]>,
    per_year: f64,
    trials: usize,
) -> Evidence {
    let trials = trials.max(1);
    let own = Measured::of(returns, per_year);
    let mut e = Evidence {
        observations: returns.len(),
        sharpe: own.sharpe,
        sharpe_se: own.error,
        ci95: own.ci95,
        trials,
        luck_sharpe: luck_sharpe(trials, returns.len(), per_year),
        ..Default::default()
    };
    if let Some(b) = benchmark {
        let excess: Vec<f64> = returns.iter().zip(b).map(|(r, b)| r - b).collect();
        let lead = Measured::of(&excess, per_year);
        e.excess_sharpe = Some(lead.sharpe);
        e.excess_sharpe_se = Some(lead.error);
        e.prob_beats_benchmark = Some(lead.above_zero);
    }
    e
}

/// Yearly figures for one series.
struct Measured {
    sharpe: f64,
    error: f64,
    ci95: [f64; 2],
    /// One-sided confidence that the true Sharpe is above zero.
    above_zero: f64,
}

impl Measured {
    fn of(returns: &[f64], per_year: f64) -> Self {
        let yearly = |daily: f64| tape_stats::annualize_sharpe(daily, per_year);
        let measure = || {
            let daily = tape_stats::sharpe(returns)?;
            let interval = tape_stats::sharpe_interval(returns, 0.95)?;
            Some(Measured {
                sharpe: yearly(daily),
                error: yearly(tape_stats::sharpe_std_error(returns)?),
                ci95: [yearly(interval.low), yearly(interval.high)],
                above_zero: tape_stats::probabilistic_sharpe(daily, returns, 0.0)?,
            })
        };
        // Returns that never vary (never invested, or identical to the benchmark) prove nothing.
        measure().unwrap_or(Measured {
            sharpe: 0.0,
            error: 0.0,
            ci95: [0.0, 0.0],
            above_zero: 0.5,
        })
    }
}

/// Expected maximum Sharpe of `trials` independent strategies whose true Sharpe is zero (Bailey
/// and López de Prado's deflation threshold). Variants of one idea are correlated, so this asks
/// for a little more than strictly necessary, which is the side to err on.
pub fn luck_sharpe(trials: usize, observations: usize, per_year: f64) -> f64 {
    if trials < 2 || observations < 3 {
        return 0.0;
    }
    let variance = tape_stats::null_sharpe_variance(observations);
    tape_stats::annualize_sharpe(tape_stats::expected_max_sharpe(trials, variance), per_year)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_year_of_daily_returns_leaves_a_sharpe_error_near_one() {
        let r: Vec<f64> = (0..252)
            .map(|i| 0.0005 + 0.01 * (i as f64 * 1.7).sin())
            .collect();
        let e = assess(&r, None, 252.0, 1);
        assert!((0.9..1.1).contains(&e.sharpe_se), "{e:?}");
        assert!(e.ci95[0] < e.sharpe && e.sharpe < e.ci95[1]);
    }

    #[test]
    fn luck_grows_with_trials_and_shrinks_with_data() {
        assert_eq!(luck_sharpe(1, 2520, 252.0), 0.0);
        let hundred = luck_sharpe(100, 2520, 252.0);
        // About 2.5 standard errors of 1/sqrt(10 years).
        assert!((hundred - 2.53 * 0.316).abs() < 0.02, "{hundred}");
        assert!(luck_sharpe(400, 2520, 252.0) > hundred);
        assert!(luck_sharpe(100, 252, 252.0) > hundred);
    }

    #[test]
    fn matching_the_benchmark_is_a_coin_toss() {
        let r: Vec<f64> = (0..500).map(|i| 0.01 * (i as f64).sin()).collect();
        let e = assess(&r, Some(&r), 252.0, 1);
        assert_eq!(e.prob_beats_benchmark, Some(0.5));
    }
}
