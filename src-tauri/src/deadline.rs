use jiff::{civil::{Date, DateTime}, tz::TimeZone, Timestamp};

pub(crate) const DEFAULT_ZONE: &str = "Asia/Shanghai";
pub(crate) const ZONE_FIELD: &str = "homeworkbook.deadline_timezone";

pub(crate) fn zone(name: Option<&str>) -> Result<TimeZone, String> {
    TimeZone::get(name.unwrap_or(DEFAULT_ZONE)).map_err(|_| "截止时区无效".into())
}

pub(crate) fn wall_now(name: Option<&str>) -> Result<String, String> {
    Ok(Timestamp::now().to_zoned(zone(name)?).strftime("%Y-%m-%dT%H:%M:%S").to_string())
}

pub(crate) fn timestamp(value: &str, name: Option<&str>) -> Option<i64> {
    if let Ok(value) = value.parse::<Timestamp>() {
        return Some(value.as_second());
    }
    let zone = zone(name).ok()?;
    let wall = if value.len() == 10 {
        value.parse::<Date>().ok()?.tomorrow().ok()?.at(0, 0, 0, 0)
    } else {
        value.parse::<DateTime>().ok()?
    };
    zone.to_zoned(wall).ok().map(|value| value.timestamp().as_second())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_zone_and_dst_resolve_to_the_same_instants_as_the_browser() {
        assert_eq!(timestamp("2026-09-20T23:59:00", None), timestamp("2026-09-20T15:59:00Z", None));
        let eastern = Some("America/New_York");
        assert_eq!(timestamp("2026-03-08T02:30:00", eastern), timestamp("2026-03-08T07:30:00Z", None));
        assert_eq!(timestamp("2026-11-01T01:30:00", eastern), timestamp("2026-11-01T05:30:00Z", None));
    }
}
