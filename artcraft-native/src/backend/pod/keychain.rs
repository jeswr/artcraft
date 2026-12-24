//! The pod session's secrets, in the operating system's own keychain: Windows Credential Manager,
//! the macOS Keychain, or the Secret Service on Linux and the BSDs. They never go to a file. On a
//! computer without a keychain the pod stays connected until the app closes.

use sha2::{Digest, Sha256};
use solid_pod::auth::{Account, Secrets};

/// Every entry the app writes for pods is under this name, so they can be found and removed.
const SERVICE: &str = "ai.storyteller.artcraft.solid-pod";

/// Keeps one session's secrets per handle. A trait so the rest can be tested without a keychain.
pub trait SecretStore: Send + Sync {
  fn get(&self, handle: &str) -> Result<Option<Secrets>, String>;
  fn put(&self, handle: &str, secrets: &Secrets) -> Result<(), String>;
  /// Removes an entry; already gone is success.
  fn remove(&self, handle: &str) -> Result<(), String>;
}

/// The entry's name: a digest, so the keychain's own window doesn't list who uses which pod.
pub fn handle(username: &str, account: &Account) -> String {
  let digest = Sha256::digest(format!("{username}\n{}\n{}", account.issuer, account.web_id));
  digest.iter().take(16).map(|byte| format!("{byte:02x}")).collect()
}

/// The platform's keychain.
pub struct Keychain;

impl Keychain {
  fn entry(handle: &str) -> Result<keyring_core::Entry, String> {
    // Installs the platform's store on the first call.
    keyring::Entry::store_status().as_ref().map_err(ToString::to_string)?;
    #[cfg(target_os = "windows")]
    {
      // The default would let the entry travel with a roaming profile; this key is for one computer.
      let modifiers = std::collections::HashMap::from([("persistence", "Local")]);
      keyring_core::Entry::new_with_modifiers(SERVICE, handle, &modifiers).map_err(|err| err.to_string())
    }
    #[cfg(not(target_os = "windows"))]
    keyring_core::Entry::new(SERVICE, handle).map_err(|err| err.to_string())
  }
}

impl SecretStore for Keychain {
  fn get(&self, handle: &str) -> Result<Option<Secrets>, String> {
    match Self::entry(handle)?.get_secret() {
      // The parser's message could quote the entry.
      Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|_| "the entry can't be read".to_owned()),
      Err(keyring_core::Error::NoEntry) => Ok(None),
      Err(err) => Err(err.to_string()),
    }
  }

  fn put(&self, handle: &str, secrets: &Secrets) -> Result<(), String> {
    let bytes = serde_json::to_vec(secrets).map_err(|_| "the entry can't be written".to_owned())?;
    Self::entry(handle)?.set_secret(&bytes).map_err(|err| err.to_string())
  }

  fn remove(&self, handle: &str) -> Result<(), String> {
    match Self::entry(handle)?.delete_credential() {
      Ok(()) | Err(keyring_core::Error::NoEntry) => Ok(()),
      Err(err) => Err(err.to_string()),
    }
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  #[ignore = "writes to this computer's keychain"]
  fn a_session_survives_in_the_real_keychain() {
    let handle = format!("test-{}", std::process::id());
    let secrets = |key: &str| serde_json::from_value::<Secrets>(serde_json::json!({ "refresh_token": "r".repeat(1500), "key": key })).unwrap();
    assert_eq!(Keychain.get(&handle).unwrap().map(|_| ()), None);
    for key in ["first", "renewed"] {
      Keychain.put(&handle, &secrets(key)).unwrap();
      assert_eq!(serde_json::to_value(Keychain.get(&handle).unwrap().unwrap()).unwrap(), serde_json::to_value(secrets(key)).unwrap());
    }
    Keychain.remove(&handle).unwrap();
    assert!(Keychain.get(&handle).unwrap().is_none());
    Keychain.remove(&handle).unwrap();
  }
}
