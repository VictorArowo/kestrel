//! The client against a stand-in for Alpaca that replies with recorded shapes.

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use axum::extract::Query;
use axum::routing::get;
use axum::{Json, Router};
use serde_json::{Value, json};

use super::*;

fn bar(day: i64, o: f64, c: f64) -> Bar {
    Bar {
        t: day * DAY,
        o,
        h: o.max(c),
        l: o.min(c),
        c,
        v: 1.0,
    }
}

fn d(s: &str) -> NaiveDate {
    s.parse().unwrap()
}

/// A client pointed at `router`, with an empty cache.
async fn client(router: Router) -> DataClient {
    static NEXT: AtomicU32 = AtomicU32::new(0);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let data_url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await });
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    DataClient {
        http: reqwest::Client::new(),
        keys: Some(("test".into(), "test".into())),
        feed: "sip".into(),
        cache_dir: std::env::temp_dir().join(format!("kestrel-data-{}-{n}", std::process::id())),
        data_url,
    }
}

#[test]
fn crypto_history_restarts_after_a_relisting() {
    let bars = vec![
        bar(0, 10.0, 11.0),
        bar(1, 11.0, 12.0),
        bar(400, 12.0, 150.0),
        bar(401, 150.0, 148.0),
    ];
    let kept = drop_before_relisting(bars);
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].t, 401 * DAY);
}

#[test]
fn continuous_history_is_untouched() {
    let bars: Vec<Bar> = (0..10).map(|d| bar(d, 1.0, 1.0)).collect();
    assert_eq!(drop_before_relisting(bars).len(), 10);
}

/// Alpaca hasn't published the last session's bar on the first request and has on the second.
#[tokio::test]
async fn a_missing_newest_bar_is_fetched_again() {
    let calls = Arc::new(Mutex::new(0));
    let counter = calls.clone();
    let end = Utc::now().date_naive() - Duration::days(1);
    let newest = last_session("ZZZ", end);
    let router = Router::new().route(
        "/v2/stocks/bars",
        get(move || async move {
            let call = {
                let mut n = counter.lock().unwrap();
                *n += 1;
                *n
            };
            let first = newest - Duration::days(40);
            let bars: Vec<Value> = (0..=40)
                .map(|i| first + Duration::days(i))
                .filter(|day| last_session("ZZZ", *day) == *day && (*day < newest || call > 1))
                .map(|day| json!({"t": format!("{day}T05:00:00Z"), "o":1, "h":1, "l":1, "c":1, "v":1}))
                .collect();
            Json(json!({"bars": {"ZZZ": bars}, "next_page_token": null}))
        }),
    );
    let c = client(router).await;
    let start = newest - Duration::days(30);
    let get = || async { c.daily_bars("ZZZ", start, end).await.unwrap() };

    let got = get().await;
    assert!(is_stale("ZZZ", got.last().map(|b| b.t), end));
    let path = c.cache_path("ZZZ");
    let mut file = read_cache(&path).await.unwrap();
    assert_eq!(file.last_bar, Some(date_of(got.last().unwrap().t)));
    assert_eq!(file.feed.as_deref(), Some("sip"));
    // Asked a moment ago, so it waits before asking again.
    get().await;
    assert_eq!(*calls.lock().unwrap(), 1);

    file.fetched_at = Some(Utc::now() - Duration::minutes(6));
    write_cache(&path, &file).await;
    let got = get().await;
    assert_eq!(*calls.lock().unwrap(), 2);
    assert!(!is_stale("ZZZ", got.last().map(|b| b.t), end));
    // Complete now, so it's served from the cache however old it gets.
    let mut file = read_cache(&path).await.unwrap();
    file.fetched_at = Some(Utc::now() - Duration::days(1));
    write_cache(&path, &file).await;
    get().await;
    assert_eq!(*calls.lock().unwrap(), 2);
    std::fs::remove_dir_all(&c.cache_dir).unwrap();
}

/// The audit's probe: a file written before these fields existed, whose `to` claims a day whose
/// bar never arrived, must not be trusted.
#[test]
fn an_old_cache_file_is_judged_by_its_bars() {
    let file: CacheFile = serde_json::from_value(json!({
        "from": "2024-01-01", "to": "2024-03-08",
        "bars": [{"t": day_start(d("2024-03-06")), "o":1.0,"h":1.0,"l":1.0,"c":1.0,"v":1.0}]
    }))
    .unwrap();
    let ok = |symbol, start, end| file.answers(symbol, d(start), d(end), "sip", Utc::now());
    assert!(!ok("ZZZ", "2024-02-01", "2024-03-08"));
    assert!(ok("ZZZ", "2024-02-01", "2024-03-06"));
    assert!(!ok("ZZZ", "2023-12-01", "2024-03-06"));
}

#[test]
fn a_different_feed_or_a_dead_symbol_is_handled() {
    let mut file = CacheFile {
        from: d("2024-01-01"),
        to: d("2024-06-28"),
        last_bar: Some(d("2024-02-01")),
        feed: Some("iex".into()),
        requested_feed: Some("sip".into()),
        fetched_at: Some(Utc::now() - Duration::hours(3)),
        bars: vec![],
    };
    let ok = |f: &CacheFile, end, feed| f.answers("ZZZ", d("2024-01-02"), d(end), feed, Utc::now());
    // Months without a bar: probably delisted, so twice a day is often enough to check.
    assert!(ok(&file, "2024-06-28", "sip"));
    file.fetched_at = Some(Utc::now() - Duration::hours(13));
    assert!(!ok(&file, "2024-06-28", "sip"));
    // The answer came from the fallback feed, but it's still the answer to asking for sip.
    assert!(ok(&file, "2024-02-01", "sip"));
    assert!(!ok(&file, "2024-02-01", "iex"));
}

#[tokio::test]
async fn reads_splits_and_dividends() {
    let queries = Arc::new(Mutex::new(Vec::new()));
    let log = queries.clone();
    let router = Router::new().route(
        "/v1/corporate-actions",
        get(move |Query(q): Query<std::collections::HashMap<String, String>>| async move {
            let second = q.contains_key("page_token");
            log.lock().unwrap().push(q);
            Json(if second {
                json!({"corporate_actions": {"reverse_splits": [
                    {"id":"r1","symbol":"GE","old_cusip":"a","new_cusip":"b","old_rate":8,"new_rate":1,"process_date":"2021-08-02","ex_date":"2021-08-02"}
                ], "cash_dividends": [
                    // Repeated across pages.
                    {"id":"c1","symbol":"AAPL","cusip":"037833100","rate":0.205,"special":false,"foreign":false,"process_date":"2021-02-11","ex_date":"2021-02-05"}
                ]}, "next_page_token": null})
            } else {
                json!({"corporate_actions": {
                    "forward_splits": [
                        {"id":"f1","symbol":"AAPL","cusip":"037833100","old_rate":1,"new_rate":4,"process_date":"2020-08-31","ex_date":"2020-08-31","record_date":"2020-08-24","payable_date":"2020-08-28"},
                        {"id":"f2","symbol":"NVDA","cusip":"67066G104","old_rate":"1","new_rate":"4","process_date":"2021-07-20","ex_date":"2021-07-20"},
                        {"id":"f3","symbol":"NVDA","old_rate":0,"new_rate":4,"ex_date":"2021-07-21"}],
                    "cash_dividends": [
                        {"id":"c1","symbol":"AAPL","cusip":"037833100","rate":0.205,"special":false,"foreign":false,"process_date":"2021-02-11","ex_date":"2021-02-05"},
                        {"id":"c2","symbol":"AAPL","rate":0.22,"process_date":"2022-01-10","ex_date":"2022-01-02"},
                        {"id":"c3","symbol":"AAPL","rate":0.22,"process_date":"2021-05-13"},
                        {"id":"c4","symbol":"AAPL","rate":0.5,"currency":"CAD","ex_date":"2021-05-13"}],
                    "stock_dividends": [{"id":"s1","symbol":"GE","cusip":"x","rate":0.05,"process_date":"2021-03-01","ex_date":"2021-03-01"}],
                    "name_changes": [{"id":"n1","old_symbol":"FB","new_symbol":"META"}]
                }, "next_page_token": "abc"})
            })
        }),
    );
    let c = client(router).await;
    let symbols: Vec<String> = ["AAPL", "NVDA", "GE", "BTC/USD"].map(String::from).to_vec();
    let got = c
        .corporate_actions(&symbols, d("2020-08-01"), d("2021-12-31"))
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&got).unwrap(),
        json!([
            {"symbol":"AAPL","kind":"split","date":"2020-08-31","ratio":4.0},
            {"symbol":"AAPL","kind":"dividend","date":"2021-02-05","cash_per_share":0.205},
            {"symbol":"GE","kind":"split","date":"2021-03-01","ratio":1.05},
            {"symbol":"NVDA","kind":"split","date":"2021-07-20","ratio":4.0},
            {"symbol":"GE","kind":"split","date":"2021-08-02","ratio":0.125},
        ])
    );
    let q = queries.lock().unwrap();
    assert_eq!(q[0]["symbols"], "AAPL,NVDA,GE");
    // Wide enough to catch a dividend processed weeks after its ex-date.
    assert_eq!(q[0]["end"], "2022-04-10");
    assert_eq!(q[1]["page_token"], "abc");
}

#[tokio::test]
async fn an_unreadable_actions_response_is_an_error() {
    let router = Router::new().route(
        "/v1/corporate-actions",
        get(|| async { Json(json!({"message":"?"})) }),
    );
    let c = client(router).await;
    let (a, b) = (d("2021-01-01"), d("2021-12-31"));
    assert!(c.corporate_actions(&["AAPL".into()], a, b).await.is_err());
    // Nothing to ask about, so nothing is asked.
    assert_eq!(
        c.corporate_actions(&["BTC/USD".into()], a, b)
            .await
            .unwrap(),
        vec![]
    );
}
