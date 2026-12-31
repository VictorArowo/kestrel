//! The engine's HTTP API. It is stateless: the web app owns users, strategies and portfolios and
//! calls this for anything that needs market data or computation.

use std::sync::Arc;

use axum::extract::{Query, Request, State};
use axum::http::StatusCode;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{Duration, NaiveDate, Utc};
use kestrel_core::backtest::{self, BacktestConfig, Book};
use kestrel_core::claims;
use kestrel_core::eval::Evaluator;
use kestrel_core::optimize::{self, OptimizeSpec};
use kestrel_core::provenance::engine_version;
use kestrel_core::research::{self, Windows};
use kestrel_core::strategy::{self, Strategy};
use kestrel_core::validate::{self, Issue, Severity};
use kestrel_core::verdict::WalkForwardSummary;
use kestrel_core::{english, indicators as ind};
use kestrel_data::{CorporateAction, DataClient, Kind, date_of, day_start};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::claims::CASH;
use crate::market;

#[derive(Clone)]
pub struct AppState {
    pub data: Arc<DataClient>,
}

pub fn router(state: AppState) -> Router {
    let v1 = Router::new()
        .route("/v1/symbols", get(symbols))
        .route("/v1/snapshot", get(snapshot))
        .route("/v1/bars", get(bars))
        .route("/v1/actions", get(actions))
        .route("/v1/reserve", get(reserve))
        .route("/v1/validate", post(validate_strategy))
        .route("/v1/backtest", post(run_backtest))
        .route("/v1/optimize", post(run_optimize))
        .route("/v1/final-test", post(run_final_test))
        .route("/v1/decide", post(run_decide))
        .route("/v1/claim", post(run_claim))
        .layer(middleware::from_fn(require_token));
    Router::new()
        .route(
            "/health",
            get(|| async { Json(json!({ "ok": true, "engine_version": engine_version() })) }),
        )
        .merge(v1)
        .with_state(state)
}

/// When `KESTREL_ENGINE_TOKEN` is set (in production), every API call needs it as a bearer token.
/// The engine spends Alpaca quota and CPU, so only the web app should be able to call it.
async fn require_token(request: Request, next: Next) -> Response {
    let Ok(expected) = std::env::var("KESTREL_ENGINE_TOKEN") else {
        return next.run(request).await;
    };
    let given = request
        .headers()
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    // Compare in constant time so the token can't be guessed byte by byte.
    let ok = given.is_some_and(|g| {
        g.len() == expected.len()
            && g.bytes()
                .zip(expected.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0
    });
    if ok {
        next.run(request).await
    } else {
        (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "missing or wrong engine token" })),
        )
            .into_response()
    }
}

pub struct ApiError {
    status: StatusCode,
    body: Value,
}

impl ApiError {
    fn bad_request(message: impl Into<String>) -> Self {
        ApiError {
            status: StatusCode::BAD_REQUEST,
            body: json!({ "error": message.into() }),
        }
    }

    fn invalid(issues: Vec<Issue>) -> Self {
        ApiError {
            status: StatusCode::UNPROCESSABLE_ENTITY,
            body: json!({ "error": "the strategy has errors", "issues": issues }),
        }
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        ApiError {
            status: StatusCode::BAD_GATEWAY,
            body: json!({ "error": format!("{e:#}") }),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.status, Json(self.body)).into_response()
    }
}

type ApiResult<T> = Result<Json<T>, ApiError>;

fn parse_strategy(v: Value) -> Result<(Strategy, Vec<Issue>), ApiError> {
    let s = strategy::parse(v).map_err(|e| {
        ApiError::invalid(vec![Issue {
            path: e.path,
            message: e.message,
            severity: Severity::Error,
        }])
    })?;
    let issues = validate::validate(&s);
    if validate::has_errors(&issues) {
        return Err(ApiError::invalid(issues));
    }
    Ok((s, issues))
}

fn parse_date(s: &str) -> Result<NaiveDate, ApiError> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d")
        .map_err(|_| ApiError::bad_request(format!("`{s}` isn't a YYYY-MM-DD date")))
}

fn yesterday() -> NaiveDate {
    Utc::now().date_naive() - Duration::days(1)
}

fn period(start: &str, end: Option<&str>) -> Result<(NaiveDate, NaiveDate), ApiError> {
    let start = parse_date(start)?;
    let end = end
        .map(parse_date)
        .transpose()?
        .unwrap_or_else(yesterday)
        .min(yesterday());
    if start >= end {
        return Err(ApiError::bad_request("start must be before end"));
    }
    if end - start < Duration::days(30) {
        return Err(ApiError::bad_request("use a period of at least a month"));
    }
    Ok((start, end))
}

#[derive(Deserialize)]
struct SymbolsQuery {
    #[serde(default)]
    q: String,
    kind: Option<String>,
    limit: Option<usize>,
}

async fn symbols(Query(q): Query<SymbolsQuery>) -> ApiResult<Value> {
    let kind = match q.kind.as_deref() {
        Some("stock") => Some(Kind::Stock),
        Some("etf") => Some(Kind::Etf),
        Some("crypto") => Some(Kind::Crypto),
        _ => None,
    };
    let hits: Vec<_> = kestrel_data::search(&q.q, kind)
        .into_iter()
        .take(q.limit.unwrap_or(25))
        .collect();
    Ok(Json(json!({ "symbols": hits })))
}

#[derive(Deserialize)]
struct SymbolQuery {
    symbol: String,
    start: Option<String>,
    end: Option<String>,
}

async fn bars(State(st): State<AppState>, Query(q): Query<SymbolQuery>) -> ApiResult<Value> {
    let end = q
        .end
        .as_deref()
        .map(parse_date)
        .transpose()?
        .unwrap_or_else(yesterday);
    let start = q
        .start
        .as_deref()
        .map(parse_date)
        .transpose()?
        .unwrap_or(end - Duration::days(365));
    let bars = st.data.daily_bars(&q.symbol, start, end).await?;
    Ok(Json(json!({ "symbol": q.symbol, "bars": bars })))
}

#[derive(Deserialize)]
struct ActionsQuery {
    /// Comma-separated.
    symbols: String,
    start: String,
    end: Option<String>,
}

#[derive(Serialize)]
struct ActionsResponse {
    actions: Vec<CorporateAction>,
}

/// Splits and dividends by ex-date, both ends included. `end` defaults to today.
async fn actions(
    State(st): State<AppState>,
    Query(q): Query<ActionsQuery>,
) -> ApiResult<ActionsResponse> {
    let symbols: Vec<String> = q
        .symbols
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if symbols.is_empty() {
        return Err(ApiError::bad_request("give at least one symbol"));
    }
    let start = parse_date(&q.start)?;
    let end = q
        .end
        .as_deref()
        .map(parse_date)
        .transpose()?
        .unwrap_or_else(|| Utc::now().date_naive());
    let actions = st.data.corporate_actions(&symbols, start, end).await?;
    Ok(Json(ActionsResponse { actions }))
}

#[derive(Deserialize)]
struct ReserveQuery {
    start: String,
    end: Option<String>,
}

/// Splits a span into the part research may use and the part kept for the final test.
async fn reserve(Query(q): Query<ReserveQuery>) -> ApiResult<Value> {
    let (start, end) = period(&q.start, q.end.as_deref())?;
    let w = research::reserve(day_start(start), day_start(end)).map_err(ApiError::bad_request)?;
    let day = |t| date_of(t).to_string();
    Ok(Json(json!({
        "start": day(w.start),
        "research_end": day(w.research_end),
        "final_start": day(w.final_start),
        "final_end": day(w.final_end),
    })))
}

/// A quick read on one symbol as of `end`, so the agent can ground its ideas in market conditions
/// without seeing past the research period.
async fn snapshot(State(st): State<AppState>, Query(q): Query<SymbolQuery>) -> ApiResult<Value> {
    let end = q
        .end
        .as_deref()
        .map(parse_date)
        .transpose()?
        .unwrap_or_else(yesterday)
        .min(yesterday());
    let bars = st
        .data
        .daily_bars(&q.symbol, end - Duration::days(420), end)
        .await?;
    let Some(last) = bars.last() else {
        return Err(ApiError::bad_request(format!(
            "no recent data for {}",
            q.symbol
        )));
    };
    let close: Vec<f64> = bars.iter().map(|b| b.c).collect();
    let n = close.len();
    let at = |v: Vec<f64>| v.last().copied().filter(|x| x.is_finite());
    // Trading days per period differ between stocks and crypto, so look back by calendar date.
    let ret_since = |days: i64| {
        let t = last.t - days * 86_400;
        let i = bars.partition_point(|b| b.t <= t).checked_sub(1)?;
        Some((last.c / bars[i].c - 1.0) * 100.0)
    };
    let year: Vec<f64> = bars
        .iter()
        .filter(|b| b.t > last.t - 365 * 86_400)
        .map(|b| b.c)
        .collect();
    let info = kestrel_data::lookup(&q.symbol);
    Ok(Json(json!({
        "symbol": q.symbol,
        "name": info.map(|i| i.name.clone()),
        "sector": info.map(|i| i.sector.clone()),
        "date": kestrel_data::date_of(last.t).to_string(),
        "close": last.c,
        "return_1m_pct": ret_since(30),
        "return_3m_pct": ret_since(91),
        "return_6m_pct": ret_since(182),
        "return_1y_pct": ret_since(365),
        "sma_50": at(ind::sma(&close, 50)),
        "sma_200": at(ind::sma(&close, 200)),
        "rsi_14": at(ind::rsi(&close, 14)),
        "volatility_20d_pct": at(ind::volatility(&close, 20)),
        "high_52w": year.iter().copied().fold(f64::NAN, f64::max),
        "low_52w": year.iter().copied().fold(f64::NAN, f64::min),
        "bars": n,
    })))
}

#[derive(Deserialize)]
struct ValidateRequest {
    strategy: Value,
}

#[derive(Serialize)]
struct ValidateResponse {
    ok: bool,
    issues: Vec<Issue>,
    description: Vec<String>,
    strategy: Option<Strategy>,
    strategy_hash: Option<String>,
    symbols: Vec<String>,
}

async fn validate_strategy(Json(req): Json<ValidateRequest>) -> ApiResult<ValidateResponse> {
    let s = match strategy::parse(req.strategy) {
        Ok(s) => s,
        Err(e) => {
            return Ok(Json(ValidateResponse {
                ok: false,
                issues: vec![Issue {
                    path: e.path,
                    message: e.message,
                    severity: Severity::Error,
                }],
                description: vec![],
                strategy: None,
                strategy_hash: None,
                symbols: vec![],
            }));
        }
    };
    let issues = validate::validate(&s);
    Ok(Json(ValidateResponse {
        ok: !validate::has_errors(&issues),
        issues,
        description: english::describe(&s),
        symbols: s.symbols(),
        strategy_hash: Some(s.hash()),
        strategy: Some(s),
    }))
}

#[derive(Deserialize)]
struct BacktestRequest {
    strategy: Value,
    start: String,
    end: Option<String>,
    initial_cash: Option<f64>,
    slippage_bps: Option<f64>,
    benchmark: Option<String>,
    delist_haircut_pct: Option<f64>,
    /// Variants tried on this idea so far, this one included.
    trials: Option<usize>,
}

/// Enough to place a strategy among random selections to within a few percent.
const RANDOM_RUNS: usize = 200;

impl BacktestRequest {
    fn config(&self, start: NaiveDate, end: NaiveDate) -> BacktestConfig {
        let mut cfg = BacktestConfig::new(day_start(start), day_start(end));
        if let Some(c) = self.initial_cash {
            cfg.initial_cash = c;
        }
        if let Some(s) = self.slippage_bps {
            cfg.slippage_bps = s;
        }
        if let Some(h) = self.delist_haircut_pct {
            cfg.delist_haircut_pct = h;
        }
        if let Some(n) = self.trials {
            cfg.trials = n.max(1);
        }
        cfg.random_runs = RANDOM_RUNS;
        cfg.benchmark = self.benchmark.clone();
        cfg
    }
}

async fn run_backtest(
    State(st): State<AppState>,
    Json(req): Json<BacktestRequest>,
) -> ApiResult<Value> {
    let (s, issues) = parse_strategy(req.strategy.clone())?;
    let (start, end) = period(&req.start, req.end.as_deref())?;
    let cfg = req.config(start, end);
    let market = market::for_strategy(&st.data, &s, &cfg.benchmark_for(&s), start, end, 0).await?;
    let description = english::describe(&s);
    let result = tokio::task::spawn_blocking(move || backtest::run(&s, &market, &cfg))
        .await
        .map_err(|e| ApiError::bad_request(e.to_string()))?
        .map_err(ApiError::bad_request)?;
    Ok(Json(
        json!({ "description": description, "warnings": issues, "result": result }),
    ))
}

#[derive(Deserialize)]
struct ClaimRequest {
    strategy: Value,
    /// First day wanted. Later if the symbols need more history first.
    start: String,
    /// How many versions have been tried, this one included.
    #[serde(default = "one")]
    tries: usize,
}

fn one() -> usize {
    1
}

/// Tests rules as they stand on everything since `start`, against holding the same symbols. No
/// tuning and no holdout: see `kestrel_core::claims`.
async fn run_claim(State(st): State<AppState>, Json(req): Json<ClaimRequest>) -> ApiResult<Value> {
    let (s, _) = parse_strategy(req.strategy)?;
    let end = yesterday();
    let wanted = parse_date(&req.start)?;
    let market = market::for_strategy(&st.data, &s, CASH, wanted, end, 0)
        .await
        .map_err(|e| match unknown_symbol(&e.to_string(), &s.symbols()) {
            // Alpaca answered and has nothing: the visitor's typo, not our outage.
            Some(sym) => ApiError::bad_request(format!(
                "there's no price history for {sym}; check the symbol"
            )),
            None => e.into(),
        })?;
    // Every symbol has to be warmed up on day one, or a young one would sit out and look cautious.
    let ready = s
        .symbols()
        .iter()
        .map(|sym| {
            let bars = market.bars(sym).unwrap_or(&[]);
            bars.get(s.lookback().min(MAX_WARMUP))
                .map(|b| b.t)
                .ok_or_else(|| {
                    ApiError::bad_request(format!(
                        "{sym} doesn't have enough history for these rules"
                    ))
                })
        })
        .collect::<Result<Vec<_>, _>>()?;
    let first = ready
        .into_iter()
        .fold(day_start(wanted), |latest, t| latest.max(t));
    let last = day_start(end);
    if last - first < 365 * 86_400 {
        return Err(ApiError::bad_request(
            "there's less than a year of data to test on; pick an earlier date or symbols with more history",
        ));
    }
    let description = english::describe(&s);
    let (result, curves) = tokio::task::spawn_blocking(move || {
        let r = backtest::run(&s, &market, &BacktestConfig::new(first, last))?;
        claims::judge(&r, &r.equal_weight, &market, CASH, req.tries.clamp(1, 1000))
    })
    .await
    .map_err(|e| ApiError::bad_request(e.to_string()))?
    .map_err(ApiError::bad_request)?;
    Ok(Json(
        json!({ "description": description, "result": result, "curves": curves }),
    ))
}

/// The symbol a data error is about, if it means that symbol doesn't exist.
fn unknown_symbol(error: &str, symbols: &[String]) -> Option<String> {
    let missing = error.starts_with("no data for ") || error.contains("invalid symbol");
    missing
        .then(|| {
            symbols
                .iter()
                .find(|sym| {
                    error
                        .split(|c: char| !(c.is_ascii_alphanumeric() || "./-".contains(c)))
                        .any(|word| word == sym.as_str())
                })
                .cloned()
        })
        .flatten()
}

/// Bars of history a symbol needs before the test starts. Slow-forgetting indicators ask for more
/// than some symbols have, and a year is plenty for what's left of their starting value to fade.
const MAX_WARMUP: usize = 252;

#[derive(Deserialize)]
struct OptimizeRequest {
    #[serde(flatten)]
    backtest: BacktestRequest,
    #[serde(flatten)]
    spec: OptimizeSpec,
}

async fn run_optimize(
    State(st): State<AppState>,
    Json(req): Json<OptimizeRequest>,
) -> ApiResult<Value> {
    let (s, _) = parse_strategy(req.backtest.strategy.clone())?;
    let (start, end) = period(&req.backtest.start, req.backtest.end.as_deref())?;
    let cfg = req.backtest.config(start, end);
    // Varying a period can lengthen the warm-up, so load enough for the longest.
    let widest = optimize::widest_lookback(&s, &req.spec);
    let market =
        market::for_strategy(&st.data, &s, &cfg.benchmark_for(&s), start, end, widest).await?;
    let spec = req.spec;
    let result = tokio::task::spawn_blocking(move || optimize::optimize(&s, &market, &cfg, &spec))
        .await
        .map_err(|e| ApiError::bad_request(e.to_string()))?
        .map_err(ApiError::bad_request)?;
    Ok(Json(serde_json::to_value(result).expect("serialisable")))
}

#[derive(Deserialize)]
struct FinalTestRequest {
    strategy: Value,
    start: String,
    research_end: String,
    final_start: String,
    final_end: String,
    /// Variants tried on this idea in total.
    trials: usize,
    walk_forward: Option<WalkForwardSummary>,
    initial_cash: Option<f64>,
    slippage_bps: Option<f64>,
}

/// Runs one strategy over the research period and the reserved window, and judges it. The engine
/// keeps no state, so making sure this happens once per idea is up to the caller.
async fn run_final_test(
    State(st): State<AppState>,
    Json(req): Json<FinalTestRequest>,
) -> ApiResult<Value> {
    let (s, issues) = parse_strategy(req.strategy)?;
    let (start, research_end) = period(&req.start, Some(&req.research_end))?;
    let (final_start, final_end) = period(&req.final_start, Some(&req.final_end))?;
    if final_start <= research_end {
        return Err(ApiError::bad_request(
            "the final test must start after the research period ends",
        ));
    }
    let windows = Windows {
        start: day_start(start),
        research_end: day_start(research_end),
        final_start: day_start(final_start),
        final_end: day_start(final_end),
    };
    let mut cfg = BacktestConfig::new(windows.start, windows.final_end);
    cfg.trials = req.trials.max(1);
    cfg.random_runs = RANDOM_RUNS;
    if let Some(c) = req.initial_cash {
        cfg.initial_cash = c;
    }
    if let Some(b) = req.slippage_bps {
        cfg.slippage_bps = b;
    }
    let benchmark = cfg.benchmark_for(&s);
    let market = market::for_strategy(&st.data, &s, &benchmark, start, final_end, 0).await?;
    let description = english::describe(&s);
    let result = tokio::task::spawn_blocking(move || {
        research::final_test(&s, &market, &cfg, windows, req.walk_forward)
    })
    .await
    .map_err(|e| ApiError::bad_request(e.to_string()))?
    .map_err(ApiError::bad_request)?;
    Ok(Json(
        json!({ "description": description, "warnings": issues, "result": result }),
    ))
}

#[derive(Deserialize)]
struct DecideRequest {
    strategy: Value,
    book: Book,
    /// The last completed trading day to decide on. Defaults to yesterday.
    as_of: Option<String>,
    /// The bar this portfolio last decided on, in unix seconds. Schedules fire if a period began
    /// since then, so a missed cycle doesn't cost a month. `null` means it has never decided, when
    /// every schedule is due, as on the first bar of a backtest. Leaving it out assumes the
    /// previous bar was decided on.
    #[serde(default, deserialize_with = "present")]
    last_decided_t: Option<Option<i64>>,
}

/// Tells `"key": null` apart from no key at all.
fn present<'de, D, T>(d: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::deserialize(d).map(Some)
}

/// What a live strategy wants to do now: `backtest::decide` on the latest completed bar, so paper
/// trading makes exactly the decisions a backtest would have made on the same data.
async fn run_decide(
    State(st): State<AppState>,
    Json(req): Json<DecideRequest>,
) -> ApiResult<Value> {
    let (s, _) = parse_strategy(req.strategy)?;
    let as_of = req
        .as_of
        .as_deref()
        .map(parse_date)
        .transpose()?
        .unwrap_or_else(yesterday)
        .min(yesterday());
    let mut symbols: Vec<String> = s.symbols();
    for sym in req.book.positions.keys() {
        if !symbols.contains(sym) {
            symbols.push(sym.clone());
        }
    }
    let warmup = market::warmup_days(s.lookback()) + 10;
    let market = market::load(&st.data, &symbols, as_of - Duration::days(warmup), as_of).await?;

    // The same timeline a backtest uses: every date any universe symbol has a bar.
    let mut dates: Vec<i64> = s
        .universe
        .symbols
        .iter()
        .filter_map(|sym| market.bars(sym))
        .flat_map(|bars| bars.iter().map(|b| b.t))
        .filter(|t| *t <= day_start(as_of))
        .collect();
    dates.sort_unstable();
    dates.dedup();
    let Some(&t) = dates.last() else {
        return Err(ApiError::bad_request("no bars for this universe yet"));
    };
    let prev_t = match req.last_decided_t {
        Some(last) => last,
        None => dates.len().checked_sub(2).map(|i| dates[i]),
    };
    let stale: Vec<String> = symbols
        .iter()
        .filter(|sym| {
            let last = market.bars(sym).and_then(|b| b.last()).map(|b| b.t);
            kestrel_data::is_stale(sym, last, as_of)
        })
        .cloned()
        .collect();

    let book = req.book;
    let result = tokio::task::spawn_blocking(move || {
        let ev = Evaluator::new(&market);
        // A bar that's already been decided on has nothing more to say.
        let orders = if prev_t.is_some_and(|p| p >= t) {
            vec![]
        } else {
            backtest::decide(&s, &ev, &book, t, prev_t)
        };
        let prices: std::collections::BTreeMap<String, Option<f64>> = symbols
            .iter()
            .map(|sym| (sym.clone(), market.close_at(sym, t)))
            .collect();
        json!({
            "t": t,
            "date": kestrel_data::date_of(t).to_string(),
            "prev_t": prev_t,
            "orders": orders,
            "equity": book.equity(&market, t),
            "prices": prices,
            "stale": stale,
            "engine_version": engine_version(),
            "strategy_hash": s.hash(),
        })
    })
    .await
    .map_err(|e| ApiError::bad_request(e.to_string()))?;
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_typo_is_told_apart_from_an_outage() {
        let symbols = ["SPY".to_string(), "ZZZZ".to_string()];
        let about = |e: &str| unknown_symbol(e, &symbols);
        assert_eq!(
            about("no data for ZZZZ between 2016-01-01 and 2026-12-30; check the symbol"),
            Some("ZZZZ".into())
        );
        assert_eq!(
            about("Alpaca returned 400: invalid symbol: ZZZZ"),
            Some("ZZZZ".into())
        );
        assert_eq!(about("Alpaca returned 500 for ZZZZ"), None);
        // One of ours is missing: that's an outage.
        assert_eq!(
            about("no data for BIL between 2016-01-01 and 2026-12-30"),
            None
        );
    }
}
