//! What can go wrong with a pod, in terms an app can act on.
//!
//! No message carries an address or a token, so errors are safe to log.

/// Why a pod operation failed.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PodError {
  /// The pod or the sign-in provider can't be reached, or says it is overloaded. Worth retrying.
  #[error("the pod can't be reached right now")]
  Offline,
  /// Only a matching copy in a different month is unavailable.
  #[error("a previous copy can't be checked right now")]
  PreviousUnavailable,
  /// The session has ended. Only signing in again helps.
  #[error("the pod session has ended")]
  SignedOut,
  /// The person cancelled in the browser.
  #[error("the sign-in was cancelled")]
  Declined,
  /// Nobody finished the sign-in in time.
  #[error("the sign-in took too long")]
  TimedOut,
  /// The pod refuses this account.
  #[error("the pod refused access")]
  Forbidden,
  /// Access to the library worked, but a particular file could not be created.
  #[error("the pod refused to create a file here")]
  WriteRefused,
  #[error("not found in the pod")]
  NotFound,
  /// Something else is already stored there, or it changed meanwhile.
  #[error("the pod already has something else there")]
  Conflict,
  #[error("the pod is full")]
  Full,
  /// The file is larger than the pod, or this app, accepts.
  #[error("the file is too large")]
  TooLarge,
  /// The account's profile leads to no storage.
  #[error("no storage was found for this account")]
  NoStorage,
  /// Others can see the library's folder, so nothing more was put in it.
  #[error("other people can see the library's folder")]
  Shared,
  /// Whether others can see the library's folder couldn't be told.
  #[error("it isn't clear who can see the library's folder")]
  MaybeShared,
  /// Not a kind of file the library holds.
  #[error("this kind of file isn't kept in the library")]
  Unsupported,
  /// The address the person typed leads to no Solid sign-in.
  #[error("no Solid sign-in was found at that address")]
  NotSolid,
  /// The server answered with something this crate can't accept. Says what, never where.
  #[error("unexpected answer: {0}")]
  Unexpected(String),
}

impl PodError {
  pub(crate) fn unexpected(what: impl Into<String>) -> PodError {
    PodError::Unexpected(what.into())
  }
}

impl From<reqwest::Error> for PodError {
  /// Transport failures are all "try later"; the detail is logged without its address.
  fn from(error: reqwest::Error) -> PodError {
    let error = error.without_url();
    log::debug!("pod request failed: {error}");
    if error.is_builder() { PodError::unexpected("the request could not be built") } else { PodError::Offline }
  }
}
