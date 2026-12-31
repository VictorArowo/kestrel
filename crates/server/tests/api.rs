//! The HTTP API over a cache filled with made-up bars, so nothing touches the network.

use std::path::PathBuf;
use std::sync::Arc;

use chrono::{Datelike, Duration, NaiveDate, Utc};
use kestrel_core::bar::DAY;
use kestrel_core::rng::Rng;
use kestrel_data::{DataClient, day_start, last_session};
use kestrel_server::api;
use serde_json::{Value, json};

struct Server {
    url: String,
    http: reqwest::Client,
    dir: PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn yesterday() -> NaiveDate {
    Utc::now().date_naive() - Duration::days(1)
}

/// Six years of bars ending `missing` days before yesterday, marked as just downloaded.
fn write_bars(dir: &std::path::Path, symbol: &str, seed: u64, missing: i64) {
    let from = yesterday() - Duration::days(6 * 365);
    let mut rng = Rng::new(seed);
    let mut p = 100.0;
    let bars: Vec<Value> = (0..=6 * 365 - missing)
        .map(|i| from + Duration::days(i))
        .filter(|d| last_session(symbol, *d) == *d)
        .map(|d| {
            let o = p;
            p *= (0.0003 + 0.012 * rng.normal()).exp();
            json!({"t": day_start(d), "o": o, "h": p.max(o), "l": p.min(o), "c": p, "v": 1.0})
        })
        .collect();
    let file = json!({
        "from": "1990-01-01", "to": yesterday(), "feed": "sip", "requested_feed": "sip",
        "fetched_at": Utc::now(), "bars": bars,
    });
    std::fs::write(
        dir.join(format!("{}.json", symbol.replace('/', "-"))),
        file.to_string(),
    )
    .unwrap();
}

async fn serve(name: &str) -> Server {
    let dir = std::env::temp_dir().join(format!("kestrel-api-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    for (i, s) in ["AAA/USD", "BBB/USD", "BTC/USD", "SPY"].iter().enumerate() {
        write_bars(&dir, s, i as u64 + 1, 0);
    }
    write_bars(&dir, "OLD/USD", 9, 2);
    let state = api::AppState {
        data: Arc::new(DataClient::from_env(&dir)),
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, api::router(state)).await });
    Server {
        url,
        http: reqwest::Client::new(),
        dir,
    }
}

impl Server {
    async fn post(&self, path: &str, body: Value) -> (u16, Value) {
        let r = self
            .http
            .post(format!("{}{path}", self.url))
            .json(&body)
            .send()
            .await
            .unwrap();
        (r.status().as_u16(), r.json().await.unwrap())
    }

    async fn get(&self, path: &str) -> (u16, Value) {
        let r = self
            .http
            .get(format!("{}{path}", self.url))
            .send()
            .await
            .unwrap();
        (r.status().as_u16(), r.json().await.unwrap())
    }
}

fn rotation(symbols: Value) -> Value {
    json!({"name":"rotate","universe":{"symbols":symbols},"rules":[
        {"when":{"schedule":"monthly"},"then":{"rebalance":{"top":1,"by":{"return":{"period":30}}}}}]})
}

#[tokio::test]
async fn decide_counts_schedules_from_the_last_decision() {
    let s = serve("decide").await;
    let as_of = yesterday();
    let month_start = day_start(as_of.with_day(1).unwrap());
    let decide = async |extra: Value| {
        let mut body = json!({
            "strategy": rotation(json!(["AAA/USD", "BBB/USD"])),
            "book": {"cash": 1000.0, "positions": {}},
        });
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let (status, r) = s.post("/v1/decide", body).await;
        assert_eq!(status, 200, "{r}");
        r
    };
    // Never decided: due, like the first bar of a backtest.
    let first = decide(json!({"last_decided_t": null})).await;
    assert_eq!(first["orders"].as_array().unwrap().len(), 1);
    assert_eq!(first["stale"], json!([]));
    assert_eq!(first["t"], day_start(as_of));
    assert!(first["engine_version"].as_str().unwrap().starts_with("0."));
    assert_eq!(first["strategy_hash"].as_str().unwrap().len(), 64);
    // Last decided the month before: still due, however many cycles were missed.
    let late = decide(json!({"last_decided_t": month_start - 3 * DAY})).await;
    assert_eq!(late["orders"].as_array().unwrap().len(), 1);
    // This bar has been decided on already.
    let again = decide(json!({"last_decided_t": day_start(as_of)})).await;
    assert_eq!(again["orders"], json!([]));
    // Left out, it means the previous bar, as before.
    let legacy = decide(json!({})).await;
    let due = usize::from(as_of.day() == 1);
    assert_eq!(legacy["orders"].as_array().unwrap().len(), due);
}

#[tokio::test]
async fn decide_names_symbols_with_old_bars() {
    let s = serve("stale").await;
    let body = json!({
        "strategy": rotation(json!(["AAA/USD", "OLD/USD"])),
        "book": {"cash": 1000.0, "positions": {}}, "last_decided_t": null,
    });
    let (_, r) = s.post("/v1/decide", body).await;
    assert_eq!(r["stale"], json!(["OLD/USD"]));
}

#[tokio::test]
async fn the_protocol_runs_end_to_end() {
    let s = serve("protocol").await;
    let start = yesterday() - Duration::days(5 * 365);
    let (_, w) = s.get(&format!("/v1/reserve?start={start}")).await;
    assert_eq!(w["final_end"], json!(yesterday()));
    let research_end = w["research_end"].as_str().unwrap();

    let strategy = rotation(json!(["AAA/USD", "BBB/USD"]));
    let (_, v) = s.post("/v1/validate", json!({"strategy": strategy})).await;
    let request = json!({"strategy": strategy, "start": start, "end": research_end, "trials": 7});
    let (status, b) = s.post("/v1/backtest", request).await;
    assert_eq!(status, 200, "{b}");
    let r = &b["result"];
    assert_eq!(r["strategy_hash"], v["strategy_hash"]);
    assert_eq!(r["evidence"]["trials"], 7);
    assert_eq!(r["config"]["random_runs"], 200);
    assert_eq!(r["random_selection"]["runs"], 200);
    assert!(r["end"].as_i64().unwrap() <= day_start(research_end.parse().unwrap()));

    let (status, o) = s
        .post(
            "/v1/optimize",
            json!({"strategy": strategy, "start": start, "end": research_end,
                "params": [{"path": "rules[0].then.rebalance.by.return.period", "values": [90, 20, 40]}]}),
        )
        .await;
    assert_eq!(status, 200, "{o}");
    assert_eq!(o["folds"].as_array().unwrap().len(), 5);
    assert_eq!(o["params"][0]["values"], json!([20, 40, 90]));
    assert_eq!(o["strategy_hashes"].as_array().unwrap().len(), 3);

    let mut request = w.clone();
    let fields = request.as_object_mut().unwrap();
    fields.insert("strategy".into(), strategy);
    fields.insert("trials".into(), json!(10));
    let (status, f) = s.post("/v1/final-test", request.clone()).await;
    assert_eq!(status, 200, "{f}");
    let f = &f["result"];
    assert_eq!(f["research"]["evidence"]["trials"], 10);
    assert!(f["final"]["start"].as_i64() > f["research"]["end"].as_i64());
    assert!(f["verdict"]["checks"].as_array().unwrap().len() >= 7);
    assert!(f["verdict"]["label"].is_string());

    // A window that overlaps the research period isn't a final test.
    request["final_start"] = json!(research_end);
    assert_eq!(s.post("/v1/final-test", request).await.0, 400);
}

#[tokio::test]
async fn a_snapshot_stops_at_the_date_asked_for() {
    let s = serve("snapshot").await;
    let end = yesterday() - Duration::days(700);
    let (_, r) = s
        .get(&format!("/v1/snapshot?symbol=AAA/USD&end={end}"))
        .await;
    assert_eq!(r["date"], json!(end));
}

#[tokio::test]
async fn price_level_rules_are_refused_with_a_reason() {
    let s = serve("levels").await;
    let strategy = json!({"name":"cheap","universe":{"symbols":["SPY"]},"rules":[
        {"when":{"lt":[{"price":{}},10]},"then":{"buy":{"percent_of_portfolio":50}}}]});
    let (status, r) = s
        .post(
            "/v1/backtest",
            json!({"strategy": strategy, "start": "2022-01-01"}),
        )
        .await;
    assert_eq!(status, 422);
    assert_eq!(r["issues"][0]["path"], "rules[0].when.lt");
}
