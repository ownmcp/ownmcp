use ownmcp_supervisor::Phase;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

const IDLE_AFTER: Duration = if cfg!(feature = "update-drill") {
    Duration::from_secs(30)
} else {
    Duration::from_mins(10)
};

pub const fn is_open(visible: bool, minimized: bool) -> bool {
    visible || minimized
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Work {
    #[default]
    Unknown,
    Running,
    EndedAt(Instant),
    GivenUp,
}

#[derive(Default)]
pub struct Idle(Mutex<Work>);

impl Idle {
    fn work(&self) -> MutexGuard<'_, Work> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn hear(&self, busy: bool, now: Instant) {
        *self.work() = if busy { Work::Running } else { Work::EndedAt(now) };
    }

    pub fn observe(&self, phase: Phase) {
        match phase {
            Phase::Running => {}
            Phase::Stopped => *self.work() = Work::GivenUp,
            Phase::Starting | Phase::Restarting | Phase::Paused | Phase::ShuttingDown | Phase::Ended => *self.work() = Work::Unknown,
        }
    }

    pub fn is_idle(&self, now: Instant) -> bool {
        match *self.work() {
            Work::Unknown | Work::Running => false,
            Work::EndedAt(ended) => now.saturating_duration_since(ended) >= IDLE_AFTER,
            Work::GivenUp => true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{Idle, is_open};
    use ownmcp_supervisor::Phase;
    use std::time::{Duration, Instant};

    const MINUTE: Duration = Duration::from_mins(1);

    #[test]
    fn ten_minutes_count_from_the_end_of_the_last_work() {
        let (idle, start) = (Idle::default(), Instant::now());
        let at = |minutes| idle.is_idle(start + MINUTE * minutes);
        let unheard = at(60);
        idle.hear(false, start);
        let quiet = [9, 10].map(at);
        idle.hear(true, start + MINUTE * 11);
        let working = at(60);
        idle.hear(false, start + MINUTE * 60);
        assert_eq!((unheard, quiet, working, [69, 70].map(at)), (false, [false, true], false, [false, true]));
    }

    #[test]
    fn a_short_piece_of_work_starts_the_ten_minutes_again() {
        let (idle, start) = (Idle::default(), Instant::now());
        idle.hear(false, start);
        idle.hear(false, start + MINUTE * 5);
        assert_eq!([14, 15].map(|minutes| idle.is_idle(start + MINUTE * minutes)), [false, true]);
    }

    #[test]
    fn only_a_hidden_window_is_closed() {
        assert_eq!(
            [(true, false), (true, true), (false, true), (false, false)].map(|(visible, minimized)| is_open(visible, minimized)),
            [true, true, true, false]
        );
    }

    #[test]
    fn a_new_engine_has_to_speak_first_and_one_that_gave_up_is_idle() {
        let (idle, start) = (Idle::default(), Instant::now());
        let later = start + MINUTE * 60;
        idle.hear(false, start);
        idle.observe(Phase::Running);
        let running = idle.is_idle(later);
        let left = [Phase::Restarting, Phase::Starting, Phase::Running, Phase::Stopped, Phase::Starting].map(|phase| {
            idle.observe(phase);
            idle.is_idle(later)
        });
        assert_eq!((running, left), (true, [false, false, false, true, false]));
    }
}
