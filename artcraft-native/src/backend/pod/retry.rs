//! How long to wait after a failed attempt. A restart must not send a burst of requests to a
//! server already having trouble.

use std::time::Duration;

const FIRST: Duration = Duration::from_secs(60);
const HOUR: Duration = Duration::from_secs(60 * 60);
const WEEK: Duration = Duration::from_secs(7 * 24 * 60 * 60);

pub(super) fn ordinary(count: u8) -> Duration {
  delay(count).min(HOUR)
}

/// A media server error doesn't use up an item's limited tries, so these can go on for months.
pub(super) fn media(waits: u8) -> Duration {
  delay(waits).min(WEEK)
}

fn delay(count: u8) -> Duration {
  FIRST.saturating_mul(4u32.saturating_pow(u32::from(count.saturating_sub(1))))
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn an_unavailable_file_backs_off_well_past_the_first_hours() {
    assert!(media(2) > media(1));
    assert!(media(6) > media(4));
    assert!(media(8) > ordinary(8) * 24);
    assert!(media(u8::MAX) >= media(8), "even after the counter saturates");
  }
}
