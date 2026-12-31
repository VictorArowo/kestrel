//! Which days have a daily bar, so a missing one can be told apart from a market that was shut.

use chrono::{Datelike, Duration, NaiveDate, Weekday};
use kestrel_core::bar::is_crypto;

/// The last day at or before `date` that should have a bar. Crypto trades every day; stocks
/// follow the New York Stock Exchange.
///
/// An unscheduled closure (a day of mourning, a storm) isn't known here until it's added below.
/// Until then the symbol reads as stale for a day, which costs a repeat download and a warning.
pub fn last_session(symbol: &str, date: NaiveDate) -> NaiveDate {
    if is_crypto(symbol) {
        return date;
    }
    let mut d = date;
    while !is_stock_session(d) {
        d -= Duration::days(1);
    }
    d
}

pub fn is_stock_session(d: NaiveDate) -> bool {
    !matches!(d.weekday(), Weekday::Sat | Weekday::Sun) && !is_holiday(d)
}

/// One-off closures since 2016: the funerals of Presidents Bush and Carter.
const SPECIAL_CLOSURES: [(i32, u32, u32); 2] = [(2018, 12, 5), (2025, 1, 9)];

fn is_holiday(d: NaiveDate) -> bool {
    let (y, m, day) = (d.year(), d.month(), d.day());
    let nth = |month, weekday, n| NaiveDate::from_weekday_of_month_opt(y, month, weekday, n);
    // A fixed date on a Saturday is taken on Friday, and on a Sunday on Monday.
    let observed = |month, date| {
        let h = NaiveDate::from_ymd_opt(y, month, date).unwrap();
        match h.weekday() {
            Weekday::Sat => h - Duration::days(1),
            Weekday::Sun => h + Duration::days(1),
            _ => h,
        }
    };
    let last_monday_in_may = nth(5, Weekday::Mon, 5).or_else(|| nth(5, Weekday::Mon, 4));
    let new_year = NaiveDate::from_ymd_opt(y, 1, 1).unwrap();
    // The exchange doesn't close on 31 December when New Year's Day is a Saturday.
    (new_year.weekday() != Weekday::Sat && d == observed(1, 1))
        || Some(d) == nth(1, Weekday::Mon, 3)
        || Some(d) == nth(2, Weekday::Mon, 3)
        || d == easter(y) - Duration::days(2)
        || Some(d) == last_monday_in_may
        || (y >= 2022 && d == observed(6, 19))
        || d == observed(7, 4)
        || Some(d) == nth(9, Weekday::Mon, 1)
        || Some(d) == nth(11, Weekday::Thu, 4)
        || d == observed(12, 25)
        || SPECIAL_CLOSURES.contains(&(y, m, day))
}

/// Western Easter Sunday (the anonymous Gregorian algorithm).
fn easter(y: i32) -> NaiveDate {
    let a = y % 19;
    let (b, c) = (y / 100, y % 100);
    let (d, e) = (b / 4, b % 4);
    let g = (8 * b + 13) / 25;
    let h = (19 * a + b - d - g + 15) % 30;
    let (i, k) = (c / 4, c % 4);
    let l = (32 + 2 * e + 2 * i - h - k) % 7;
    let m = (a + 11 * h + 22 * l) / 451;
    let n = h + l - 7 * m + 114;
    NaiveDate::from_ymd_opt(y, (n / 31) as u32, (n % 31 + 1) as u32).unwrap()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> NaiveDate {
        s.parse().unwrap()
    }

    #[test]
    fn knows_the_exchange_holidays() {
        for closed in [
            "2016-01-01",
            "2016-03-25",
            "2017-01-02",
            "2018-12-05",
            "2021-07-05",
            "2021-12-24",
            "2022-06-20",
            "2023-04-07",
            "2024-05-27",
            "2024-11-28",
            "2025-01-09",
            "2025-04-18",
            "2026-01-19",
            "2026-02-16",
            "2026-07-03",
            "2026-09-07",
            "2026-12-25",
        ] {
            assert!(!is_stock_session(d(closed)), "{closed}");
        }
        // Not observed, not yet a holiday, and ordinary days beside holidays.
        for open in [
            "2021-12-31",
            "2020-06-19",
            "2024-11-29",
            "2026-12-24",
            "2026-12-31",
        ] {
            assert!(is_stock_session(d(open)), "{open}");
        }
    }

    #[test]
    fn finds_the_last_session() {
        assert_eq!(last_session("SPY", d("2026-12-27")), d("2026-12-24"));
        assert_eq!(last_session("BTC/USD", d("2026-12-27")), d("2026-12-27"));
    }
}
