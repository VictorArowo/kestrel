//! Splits and dividends, from Alpaca's corporate actions endpoint
//! (<https://docs.alpaca.markets/reference/corporateactions-1>).
//!
//! Bars here are adjusted for these, but a paper portfolio holds real share counts and real entry
//! prices, so whoever keeps its books needs to know when one happened.

use std::collections::HashSet;

use anyhow::{Context, Result, anyhow, bail};
use chrono::{Duration, NaiveDate};
use kestrel_core::bar::is_crypto;
use serde::Serialize;
use serde_json::Value;

use crate::DataClient;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionKind {
    Split,
    Dividend,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CorporateAction {
    pub symbol: String,
    pub kind: ActionKind,
    /// The ex-date: the first day the price reflects it.
    pub date: NaiveDate,
    /// New shares per old share: 4 for a 4-for-1 split, 0.1 for a 1-for-10 reverse split, 1.05
    /// for a 5% stock dividend.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ratio: Option<f64>,
    /// US dollars.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cash_per_share: Option<f64>,
}

const TYPES: &str =
    "forward_split,reverse_split,stock_dividend,cash_dividend,capital_gains_distribution";

impl DataClient {
    /// Splits and dividends whose ex-date is in `start..=end`, oldest first. Crypto has none.
    pub async fn corporate_actions(
        &self,
        symbols: &[String],
        start: NaiveDate,
        end: NaiveDate,
    ) -> Result<Vec<CorporateAction>> {
        let stocks: Vec<&str> = symbols
            .iter()
            .map(String::as_str)
            .filter(|s| !is_crypto(s))
            .collect();
        if stocks.is_empty() || start > end {
            return Ok(vec![]);
        }
        let Some((key, secret)) = &self.keys else {
            bail!("corporate actions need Alpaca API keys");
        };
        let symbols = stocks.join(",");
        // Alpaca filters by processing date, which for a dividend is around when it's paid, weeks
        // after the ex-date. Ask for more and filter by ex-date below.
        let from = (start - Duration::days(10)).to_string();
        let to = (end + Duration::days(100)).to_string();
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut page: Option<String> = None;
        loop {
            let mut query = vec![
                ("symbols", symbols.as_str()),
                ("types", TYPES),
                ("start", &from),
                ("end", &to),
                ("limit", "1000"),
                // An action can take effect before Alpaca has finished processing it.
                ("data_quality", "all"),
            ];
            if let Some(p) = &page {
                query.push(("page_token", p));
            }
            let resp = self
                .http
                .get(format!("{}/v1/corporate-actions", self.data_url))
                .query(&query)
                .header("APCA-API-KEY-ID", key)
                .header("APCA-API-SECRET-KEY", secret)
                .send()
                .await
                .context("fetching corporate actions")?;
            let status = resp.status();
            if !status.is_success() {
                let body = resp.text().await.unwrap_or_default();
                return Err(anyhow!(
                    "Alpaca returned {status} for corporate actions: {}",
                    body.trim()
                ));
            }
            let body: Value = resp.json().await.context("decoding corporate actions")?;
            parse(&body, &mut seen, &mut out)?;
            match body["next_page_token"].as_str() {
                Some(p) if !p.is_empty() => page = Some(p.to_string()),
                _ => break,
            }
        }
        out.retain(|a| a.date >= start && a.date <= end && stocks.contains(&a.symbol.as_str()));
        out.sort_by(|a, b| (a.date, &a.symbol, a.kind).cmp(&(b.date, &b.symbol, b.kind)));
        Ok(out)
    }
}

/// Reads one page. A single record that's missing something is skipped with a warning rather than
/// losing the rest, but a response without `corporate_actions` is an error: "nothing happened"
/// and "we couldn't tell" must not look the same.
fn parse(body: &Value, seen: &mut HashSet<String>, out: &mut Vec<CorporateAction>) -> Result<()> {
    let groups = body["corporate_actions"]
        .as_object()
        .ok_or_else(|| anyhow!("Alpaca's corporate actions response has an unexpected shape"))?;
    for (group, records) in groups {
        for r in records.as_array().into_iter().flatten() {
            if let Some(id) = r["id"].as_str()
                && !seen.insert(id.to_string())
            {
                continue;
            }
            match read(group, r) {
                Some(Some(a)) => out.push(a),
                Some(None) => {}
                None => {
                    tracing::warn!(group, record = %r, "skipping an incomplete corporate action")
                }
            }
        }
    }
    Ok(())
}

/// None if the record can't be read, Some(None) if it isn't one we report.
fn read(group: &str, r: &Value) -> Option<Option<CorporateAction>> {
    let positive = |key: &str| number(&r[key]).filter(|n| *n > 0.0);
    let (kind, ratio, cash) = match group {
        "forward_splits" | "reverse_splits" => {
            let ratio = positive("new_rate")? / positive("old_rate")?;
            (ActionKind::Split, Some(ratio), None)
        }
        "stock_dividends" => (ActionKind::Split, Some(1.0 + positive("rate")?), None),
        "cash_dividends" => (ActionKind::Dividend, None, Some(positive("rate")?)),
        "capital_gains_distributions" => {
            let rate = |key| number(&r[key]).unwrap_or(0.0);
            let total = rate("long_term_rate") + rate("short_term_rate");
            (ActionKind::Dividend, None, Some(total).filter(|t| *t > 0.0))
        }
        _ => return Some(None),
    };
    let currency = r["currency"].as_str().unwrap_or("");
    if cash.is_some() && !matches!(currency, "" | "USD") {
        return None;
    }
    if kind == ActionKind::Dividend && cash.is_none() {
        return None;
    }
    Some(Some(CorporateAction {
        symbol: r["symbol"].as_str()?.to_string(),
        kind,
        date: r["ex_date"].as_str()?.get(..10)?.parse().ok()?,
        ratio,
        cash_per_share: cash,
    }))
}

/// Alpaca sends some rates as numbers and some as strings.
fn number(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.trim().parse().ok())
        .filter(|n| n.is_finite())
}
