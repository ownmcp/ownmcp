use std::collections::VecDeque;
use std::time::{Duration, Instant};

pub struct Crashes {
    window: Duration,
    limit: usize,
    times: VecDeque<Instant>,
}

impl Crashes {
    pub fn new(window: Duration, limit: u32) -> Crashes {
        Crashes {
            window,
            limit: usize::try_from(limit).unwrap_or(usize::MAX),
            times: VecDeque::new(),
        }
    }

    pub fn record(&mut self, now: Instant) -> bool {
        self.times.push_back(now);
        while self.times.front().is_some_and(|first| now.duration_since(*first) > self.window) {
            self.times.pop_front();
        }
        self.times.len() >= self.limit
    }

    pub fn count(&self) -> u32 {
        u32::try_from(self.times.len()).unwrap_or(u32::MAX)
    }

    pub fn clear(&mut self) {
        self.times.clear();
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Beat {
    Quiet,
    Ping,
    Hung,
}

struct Silence {
    watched: Duration,
    until: Instant,
}

pub struct Heartbeat {
    every: Duration,
    hang_after: Duration,
    silence: Option<Silence>,
    pinged: Option<Instant>,
}

impl Heartbeat {
    pub fn new(every: Duration, hang_after: Duration) -> Heartbeat {
        Heartbeat {
            every,
            hang_after,
            silence: None,
            pinged: None,
        }
    }

    pub fn ready(&mut self, now: Instant) {
        self.silence = Some(Silence {
            watched: Duration::ZERO,
            until: now,
        });
    }

    pub fn answer(&mut self, now: Instant) {
        if self.silence.is_some() {
            self.ready(now);
        }
    }

    pub fn beat(&mut self, now: Instant) -> Beat {
        if let Some(silence) = &mut self.silence {
            silence.watched += now.duration_since(silence.until).min(self.every);
            silence.until = now;
            if silence.watched >= self.hang_after {
                return Beat::Hung;
            }
        }
        if self.pinged.is_some_and(|pinged| now.duration_since(pinged) < self.every) {
            return Beat::Quiet;
        }
        self.pinged = Some(now);
        Beat::Ping
    }
}

#[cfg(test)]
mod tests {
    use super::{Beat, Crashes, Heartbeat};
    use crate::Timing;
    use std::time::{Duration, Instant};

    const PRODUCT: Timing = Timing::PRODUCT;

    fn at(start: Instant, seconds: u64) -> Instant {
        start + Duration::from_secs(seconds)
    }

    fn parks(crashes_at: &[u64]) -> Vec<bool> {
        let start = Instant::now();
        let mut crashes = Crashes::new(PRODUCT.burst_window, PRODUCT.burst_limit);
        crashes_at.iter().map(|seconds| crashes.record(at(start, *seconds))).collect()
    }

    #[test]
    fn five_crashes_inside_the_window_park_the_engine() {
        assert_eq!(parks(&[0, 20, 40, 60, 80]), [false, false, false, false, true]);
    }

    #[test]
    fn five_crashes_spread_over_more_than_the_window_do_not_park() {
        assert_eq!(parks(&[20, 60, 100, 140, 180]), [false; 5]);
    }

    #[test]
    fn a_crash_exactly_one_window_old_still_counts() {
        assert_eq!(parks(&[0, 30, 60, 90, 120]), [false, false, false, false, true]);
    }

    #[test]
    fn a_crash_just_over_one_window_old_no_longer_counts() {
        let start = Instant::now();
        let mut crashes = Crashes::new(PRODUCT.burst_window, PRODUCT.burst_limit);
        let parked: Vec<bool> = [0, 30_000, 60_000, 90_000, 120_001]
            .map(|millis| crashes.record(start + Duration::from_millis(millis)))
            .into();
        assert_eq!(parked, [false; 5]);
    }

    #[test]
    fn five_starts_that_never_get_ready_park_the_engine() {
        let start = Instant::now();
        let mut crashes = Crashes::new(PRODUCT.burst_window, PRODUCT.burst_limit);
        let parked: Vec<bool> = (1..=5)
            .map(|failed| crashes.record(start + (PRODUCT.ready_within + PRODUCT.restart_delay) * failed))
            .collect();
        assert_eq!(parked, [false, false, false, false, true]);
    }

    #[test]
    fn a_cleared_count_starts_again() {
        let start = Instant::now();
        let mut crashes = Crashes::new(PRODUCT.burst_window, PRODUCT.burst_limit);
        for seconds in 0..4 {
            crashes.record(at(start, seconds));
        }
        crashes.clear();
        assert_eq!((crashes.record(at(start, 5)), crashes.count()), (false, 1));
    }

    fn beats(heartbeat: &mut Heartbeat, start: Instant, seconds: std::ops::RangeInclusive<u64>) -> Vec<Beat> {
        seconds.map(|second| heartbeat.beat(at(start, second))).collect()
    }

    fn pings_then_hung(pings: usize) -> Vec<Beat> {
        std::iter::repeat_with(|| Beat::Ping).take(pings).chain([Beat::Hung]).collect()
    }

    #[test]
    fn the_engine_is_pinged_once_per_interval_and_hangs_after_the_bound_without_an_answer() {
        let start = Instant::now();
        let mut heartbeat = Heartbeat::new(PRODUCT.ping_every, PRODUCT.hang_after);
        heartbeat.ready(start);
        let halves: Vec<Beat> = (0..30)
            .map(|half| half * 500)
            .chain([14_999, 15_000])
            .map(|millis| heartbeat.beat(start + Duration::from_millis(millis)))
            .collect();
        let expected: Vec<Beat> = std::iter::repeat_with(|| [Beat::Ping, Beat::Quiet])
            .take(15)
            .flatten()
            .chain([Beat::Quiet, Beat::Hung])
            .collect();
        assert_eq!(halves, expected);
    }

    #[test]
    fn the_hang_bound_starts_when_the_engine_is_ready() {
        let start = Instant::now();
        let mut heartbeat = Heartbeat::new(PRODUCT.ping_every, PRODUCT.hang_after);
        heartbeat.answer(at(start, 1));
        beats(&mut heartbeat, start, 2..=17);
        let starting = heartbeat.beat(at(start, 18));
        heartbeat.ready(at(start, 18));
        assert_eq!((starting, beats(&mut heartbeat, start, 19..=33)), (Beat::Ping, pings_then_hung(14)));
    }

    #[test]
    fn an_answer_moves_the_hang_bound() {
        let start = Instant::now();
        let mut heartbeat = Heartbeat::new(PRODUCT.ping_every, PRODUCT.hang_after);
        heartbeat.ready(start);
        beats(&mut heartbeat, start, 1..=10);
        heartbeat.answer(at(start, 10));
        assert_eq!(beats(&mut heartbeat, start, 11..=25), pings_then_hung(14));
    }

    #[test]
    fn after_an_hour_without_a_beat_the_engine_is_asked_again_and_an_answer_keeps_it() {
        let start = Instant::now();
        let mut heartbeat = Heartbeat::new(PRODUCT.ping_every, PRODUCT.hang_after);
        heartbeat.ready(start);
        let before = heartbeat.beat(at(start, 1));
        let after = heartbeat.beat(at(start, 3_601));
        heartbeat.answer(at(start, 3_601));
        assert_eq!([before, after, heartbeat.beat(at(start, 3_602))], [Beat::Ping, Beat::Ping, Beat::Ping]);
    }

    #[test]
    fn an_engine_silent_before_and_after_an_hour_without_a_beat_hangs_after_fifteen_watched_seconds() {
        let start = Instant::now();
        let mut heartbeat = Heartbeat::new(PRODUCT.ping_every, PRODUCT.hang_after);
        heartbeat.ready(start);
        let before = heartbeat.beat(at(start, 1));
        assert_eq!((before, beats(&mut heartbeat, start, 3_601..=3_614)), (Beat::Ping, pings_then_hung(13)));
    }
}
