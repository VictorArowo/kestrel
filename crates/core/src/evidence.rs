//! How much a return series proves: a Sharpe ratio with its uncertainty, what luck alone would
//! have produced after this many tries, and how confident we can be that it beat a benchmark.
//!
//! Everything statistical the verdict relies on comes through [`Evidence`] and [`assess`], so the
//! maths can be swapped for a shared statistics crate without touching anything else. What's here
//! is the standard textbook version: it assumes returns are independent from day to day.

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
    let (sharpe, se) = sharpe_with_error(returns, per_year);
    let mut e = Evidence {
        observations: returns.len(),
        sharpe,
        sharpe_se: se,
        ci95: [sharpe - Z95 * se, sharpe + Z95 * se],
        trials,
        luck_sharpe: luck_sharpe(trials, returns.len(), per_year),
        ..Default::default()
    };
    if let Some(b) = benchmark {
        let excess: Vec<f64> = returns.iter().zip(b).map(|(r, b)| r - b).collect();
        let (s, se) = sharpe_with_error(&excess, per_year);
        e.excess_sharpe = Some(s);
        e.excess_sharpe_se = Some(se);
        e.prob_beats_benchmark = Some(if se > 0.0 { normal_cdf(s / se) } else { 0.5 });
    }
    e
}

const Z95: f64 = 1.959_964;

/// Annualised Sharpe and its standard error, allowing for skew and fat tails (Mertens 2002):
/// `se² = (1 + SR²/2 - skew·SR + (kurtosis - 3)/4·SR²) / (n - 1)` on the daily Sharpe.
fn sharpe_with_error(returns: &[f64], per_year: f64) -> (f64, f64) {
    let n = returns.len() as f64;
    if n < 3.0 {
        return (0.0, 0.0);
    }
    let mean = returns.iter().sum::<f64>() / n;
    let moment = |k: i32| returns.iter().map(|r| (r - mean).powi(k)).sum::<f64>() / n;
    let var = moment(2);
    // Returns that never vary (never invested, or identical to the benchmark) prove nothing.
    if var <= 1e-18 {
        return (0.0, 0.0);
    }
    let sd = (var * n / (n - 1.0)).sqrt();
    let sr = mean / sd;
    let skew = moment(3) / var.powf(1.5);
    let kurtosis = moment(4) / var.powi(2);
    let v = (1.0 + sr * sr / 2.0 - skew * sr + (kurtosis - 3.0) / 4.0 * sr * sr).max(0.1);
    let scale = per_year.sqrt();
    (sr * scale, (v / (n - 1.0)).sqrt() * scale)
}

/// Expected maximum Sharpe of `trials` independent strategies whose true Sharpe is zero (Bailey
/// and López de Prado's deflation threshold). Variants of one idea are correlated, so this asks
/// for a little more than strictly necessary, which is the side to err on.
pub fn luck_sharpe(trials: usize, observations: usize, per_year: f64) -> f64 {
    if trials < 2 || observations < 3 {
        return 0.0;
    }
    const EULER: f64 = 0.577_215_664_901_532_9;
    let n = trials as f64;
    let se = (per_year / (observations as f64 - 1.0)).sqrt();
    let z = (1.0 - EULER) * normal_quantile(1.0 - 1.0 / n)
        + EULER * normal_quantile(1.0 - 1.0 / (n * std::f64::consts::E));
    se * z
}

/// Abramowitz and Stegun 7.1.26, good to 1e-7.
pub fn normal_cdf(x: f64) -> f64 {
    let z = x.abs() / std::f64::consts::SQRT_2;
    let t = 1.0 / (1.0 + 0.327_591_1 * z);
    let poly = t
        * (0.254_829_592
            + t * (-0.284_496_736
                + t * (1.421_413_741 + t * (-1.453_152_027 + t * 1.061_405_429))));
    let erf = 1.0 - poly * (-z * z).exp();
    if x >= 0.0 {
        0.5 + erf / 2.0
    } else {
        0.5 - erf / 2.0
    }
}

/// Inverse of [`normal_cdf`], by bisection: called a handful of times per result.
fn normal_quantile(p: f64) -> f64 {
    let (mut lo, mut hi) = (-9.0, 9.0);
    for _ in 0..80 {
        let mid = (lo + hi) / 2.0;
        if normal_cdf(mid) < p {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    (lo + hi) / 2.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_functions_match_tables() {
        assert!((normal_cdf(1.96) - 0.975).abs() < 1e-4);
        assert!((normal_cdf(-1.0) - 0.158_655).abs() < 1e-5);
        assert!((normal_quantile(0.95) - 1.644_85).abs() < 1e-3);
    }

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
