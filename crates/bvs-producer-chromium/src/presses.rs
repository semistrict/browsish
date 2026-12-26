//! Which of the viewers' key presses and clicks a frame shows. Each is given to Chromium with the
//! time it was made, no two with the same, and a frame's text caret comes with the time of the last
//! one the page had handled (`TextCaret::last_press`).

use std::collections::VecDeque;

/// Presses are told apart by their times, which Chromium converts to its own clock and back.
const SPACING_US: u64 = 1_000;
const KEPT: usize = 1_024;
/// The clock was set back when the last press is further ahead of it than this.
const MAX_AHEAD_US: u64 = 5_000_000;

struct Press {
    made_us: u64,
    client_id: u64,
    seq: u64,
}

/// The latest presses, oldest first.
#[derive(Default)]
pub struct Presses(VecDeque<Press>);

impl Presses {
    /// Records a press made at about `now_us` (µs since the Unix epoch), and returns the time to
    /// give Chromium for it.
    pub fn note(&mut self, client_id: u64, seq: u64, now_us: u64) -> u64 {
        if self.0.back().is_some_and(|last| last.made_us > now_us + MAX_AHEAD_US) {
            self.0.clear();
        }
        let made_us = self.0.back().map_or(now_us, |last| now_us.max(last.made_us + SPACING_US));
        if self.0.len() == KEPT {
            self.0.pop_front();
        }
        self.0.push_back(Press { made_us, client_id, seq });
        made_us
    }

    /// The `seq` of the last press of `client_id` up to the one made at `made_us`, 0 if there is
    /// none.
    pub fn last_of(&self, client_id: u64, made_us: u64) -> u64 {
        let until = made_us.saturating_add(SPACING_US / 2);
        let press = self.0.iter().rev().find(|p| p.client_id == client_id && p.made_us <= until);
        press.map_or(0, |p| p.seq)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_time_names_the_last_press_of_each_client_up_to_it() {
        let mut presses = Presses::default();
        let times: Vec<u64> = [(1, 10), (2, 5), (1, 11), (1, 12)]
            .map(|(client_id, seq)| presses.note(client_id, seq, 7_000_000))
            .to_vec();
        assert!(times.is_sorted_by(|a, b| a + SPACING_US <= *b), "made at once: {times:?}");

        for error in [-300, 0, 300] {
            let at = |i: usize| times[i].checked_add_signed(error).unwrap();
            assert_eq!(presses.last_of(1, at(0)), 10);
            assert_eq!(presses.last_of(2, at(0)), 0);
            assert_eq!(presses.last_of(1, at(1)), 10);
            assert_eq!(presses.last_of(2, at(3)), 5);
            assert_eq!(presses.last_of(1, at(2)), 11);
            assert_eq!(presses.last_of(1, at(3)), 12);
        }
        assert_eq!(presses.last_of(1, 0), 0, "Chromium has handled none yet");
    }

    #[test]
    fn a_clock_set_back_starts_over() {
        let mut presses = Presses::default();
        presses.note(1, 1, 9_000_000_000);
        assert_eq!(presses.note(1, 2, 1_000_000), 1_000_000);
        assert_eq!(presses.last_of(1, 1_000_000), 2);
    }

    #[test]
    fn old_presses_are_forgotten() {
        let mut presses = Presses::default();
        let first = presses.note(1, 1, 0);
        for seq in 2..=KEPT as u64 + 1 {
            presses.note(1, seq, 0);
        }
        assert_eq!(presses.last_of(1, first), 0);
    }
}
