//! `kestrel claims`: tests published strategies on what happened after they were published.

use std::path::Path;

use anyhow::{Context, Result, ensure};
use chrono::NaiveDate;
use kestrel_core::backtest::{self, BacktestConfig};
use kestrel_core::claims::{self, Claim, ClaimResult, Outcome};
use kestrel_core::{Market, english, provenance, validate};
use kestrel_data::{DataClient, date_of, day_start};
use serde_json::json;

use crate::market;

/// The Treasury bill fund that idle cash is assumed to sit in.
pub(crate) const CASH: &str = "BIL";

pub async fn run(
    data: &DataClient,
    file: &Path,
    end: NaiveDate,
    check: bool,
    out: Option<&Path>,
) -> Result<()> {
    let text =
        std::fs::read_to_string(file).with_context(|| format!("reading {}", file.display()))?;
    let claims: Vec<Claim> = serde_json::from_str(&text)?;
    let mut results = Vec::new();
    for c in &claims {
        let issues = validate::validate(&c.strategy);
        ensure!(!validate::has_errors(&issues), "{}: {issues:?}", c.id);
        let start: NaiveDate = c
            .start
            .parse()
            .with_context(|| format!("{}: bad start", c.id))?;
        let market = load(data, c, start, end).await?;
        if check {
            describe(c, &market, start)?;
            continue;
        }
        let test = |slippage: f64, crypto_fee: f64| -> Result<ClaimResult> {
            let mut cfg = BacktestConfig::new(day_start(start), day_start(end));
            cfg.benchmark = Some(c.benchmark.clone());
            cfg.slippage_bps = slippage;
            cfg.crypto_fee_bps = crypto_fee;
            backtest::run(&c.strategy, &market, &cfg)
                .and_then(|r| {
                    let held = r.benchmark.as_ref().ok_or("no benchmark data")?;
                    Ok(claims::judge(&r, held, &market, CASH, 1)?.0)
                })
                .map_err(|e| anyhow::anyhow!("{}: {e}", c.id))
        };
        let defaults = BacktestConfig::new(0, 0);
        results.push((
            c,
            test(defaults.slippage_bps, defaults.crypto_fee_bps)?,
            test(0.0, 0.0)?,
        ));
    }
    if check {
        println!("{} claims are ready to test", claims.len());
        return Ok(());
    }

    let survives = holm(
        &results
            .iter()
            .map(|(_, r, _)| r.p_value)
            .collect::<Vec<_>>(),
    );
    println!(
        "{:<28} {:<11} {:>7} {:>7}  {:>6} {:>6}  {:>6} {:>6}  {:>6} {:>15}  {:>5} {:>5}  no costs",
        "claim",
        "verdict",
        "a year",
        "held",
        "sharpe",
        "held",
        "worst",
        "held",
        "alpha",
        "95% range",
        "p",
        "fills"
    );
    for ((c, r, free), survives) in results.iter().zip(&survives) {
        println!(
            "{:<28} {:<11} {:>6.1}% {:>6.1}%  {:>6.2} {:>6.2}  {:>5.0}% {:>5.0}%  {:>5.1}% {:>6.1} to {:>5.1}  {:>5.3} {:>5}  {}{}",
            c.name,
            label(r.outcome),
            r.strategy.cagr_pct,
            r.benchmark.cagr_pct,
            r.strategy.sharpe,
            r.benchmark.sharpe,
            r.strategy.max_drawdown_pct,
            r.benchmark.max_drawdown_pct,
            r.alpha_pct,
            r.alpha_ci95[0],
            r.alpha_ci95[1],
            r.p_value,
            r.fills,
            label(free.outcome),
            if *survives { "  survives Holm" } else { "" },
        );
    }
    if let Some(path) = out {
        let doc = json!({
            "end": end,
            "engine_version": provenance::engine_version(),
            "results": results.iter().zip(&survives).map(|((c, r, free), survives)| json!({
                "claim": c,
                "rules": english::describe(&c.strategy),
                "strategy_hash": c.strategy.hash(),
                "result": r,
                "without_costs": free,
                "survives_holm": survives,
            })).collect::<Vec<_>>(),
        });
        std::fs::write(path, serde_json::to_string_pretty(&doc)? + "\n")?;
        println!("wrote {}", path.display());
    }
    Ok(())
}

async fn load(data: &DataClient, c: &Claim, start: NaiveDate, end: NaiveDate) -> Result<Market> {
    let mut symbols = c.strategy.symbols();
    for extra in [c.benchmark.as_str(), CASH] {
        if !symbols.iter().any(|s| s == extra) {
            symbols.push(extra.into());
        }
    }
    let warmup = chrono::Duration::days(market::warmup_days(c.strategy.lookback()));
    market::load(data, &symbols, start - warmup, end).await
}

/// Shows the rules as Kestrel understands them, and that every symbol has enough history. Prints
/// nothing about how the strategy did.
fn describe(c: &Claim, market: &Market, start: NaiveDate) -> Result<()> {
    println!("{} ({}, from {})", c.name, c.published, c.start);
    for line in english::describe(&c.strategy) {
        println!("    {line}");
    }
    for sym in c.strategy.symbols() {
        let bars = market.bars(&sym).context("no data")?;
        let before = bars.iter().filter(|b| b.t < day_start(start)).count();
        ensure!(
            before > c.strategy.lookback() || before >= 252,
            "{}: {sym} has {before} bars before {start}, from {}",
            c.id,
            bars.first()
                .map_or("never".into(), |b| date_of(b.t).to_string())
        );
    }
    Ok(())
}

fn label(o: Outcome) -> &'static str {
    match o {
        Outcome::HeldUp => "held up",
        Outcome::CantTell => "can't tell",
        Outcome::FellShort => "fell short",
    }
}

/// Holm's step-down correction: which results still count after allowing for how many were tested.
fn holm(p: &[f64]) -> Vec<bool> {
    let mut order: Vec<usize> = (0..p.len()).collect();
    order.sort_by(|a, b| p[*a].total_cmp(&p[*b]));
    let mut out = vec![false; p.len()];
    for (rank, i) in order.into_iter().enumerate() {
        if p[i] >= (1.0 - claims::CONFIDENCE) / (p.len() - rank) as f64 {
            break;
        }
        out[i] = true;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn holm_gets_easier_down_the_list_and_stops_at_the_first_miss() {
        assert_eq!(holm(&[0.02, 0.001, 0.2]), vec![true, true, false]);
        assert_eq!(holm(&[0.04, 0.03, 0.001]), vec![false, false, true]);
    }

    #[test]
    fn the_published_claims_are_valid() {
        let text = include_str!("../../../claims/claims.json");
        let claims: Vec<Claim> = serde_json::from_str(text).unwrap();
        assert_eq!(claims.len(), 15);
        for c in claims {
            let issues = validate::validate(&c.strategy);
            assert!(!validate::has_errors(&issues), "{}: {issues:?}", c.id);
        }
    }
}
