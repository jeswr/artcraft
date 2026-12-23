//! Proof of possession (RFC 9449): every request is signed with a key only this device holds, so a
//! stolen token is of no use on its own.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use rand::RngCore;
use serde_json::json;
use sha2::{Digest, Sha256};
use url::Url;

use crate::{PodError, Result};

/// The device's signing key.
pub(crate) struct DpopKey {
  key: SigningKey,
}

impl DpopKey {
  pub fn generate() -> Result<DpopKey> {
    let mut bytes = [0u8; 32];
    // A random string is a valid key except with probability 2^-32, so one retry in practice never happens.
    for _ in 0..8 {
      rand::rng().fill_bytes(&mut bytes);
      if let Ok(key) = SigningKey::from_slice(&bytes) {
        return Ok(DpopKey { key });
      }
    }
    Err(PodError::unexpected("no signing key could be made"))
  }

  /// The key as text, for the keychain.
  pub fn to_text(&self) -> String {
    B64.encode(self.key.to_bytes())
  }

  pub fn from_text(text: &str) -> Result<DpopKey> {
    let bytes = B64.decode(text).map_err(|_| PodError::SignedOut)?;
    let key = SigningKey::from_slice(&bytes).map_err(|_| PodError::SignedOut)?;
    Ok(DpopKey { key })
  }

  /// A signed proof for one request. `access_token` is given on requests that carry one.
  pub fn proof(&self, method: &str, url: &Url, access_token: Option<&str>, nonce: Option<&str>) -> String {
    let point = self.key.verifying_key().to_sec1_point(false);
    let coordinate = |bytes: Option<&p256::FieldBytes>| bytes.map(|bytes| B64.encode(bytes)).unwrap_or_default();
    let header = json!({ "typ": "dpop+jwt", "alg": "ES256", "jwk": { "kty": "EC", "crv": "P-256", "x": coordinate(point.x()), "y": coordinate(point.y()) } });
    let mut target = url.clone();
    target.set_query(None);
    target.set_fragment(None);
    let mut claims = json!({ "jti": random_text(16), "htm": method, "htu": target.as_str(), "iat": chrono::Utc::now().timestamp() });
    if let Some(token) = access_token {
      claims["ath"] = B64.encode(Sha256::digest(token.as_bytes())).into();
    }
    if let Some(nonce) = nonce {
      claims["nonce"] = nonce.into();
    }
    let signed = format!("{}.{}", B64.encode(header.to_string()), B64.encode(claims.to_string()));
    let signature: Signature = self.key.sign(signed.as_bytes());
    format!("{signed}.{}", B64.encode(signature.to_bytes()))
  }
}

/// `bytes` random bytes as URL-safe text.
pub(crate) fn random_text(bytes: usize) -> String {
  let mut buffer = vec![0u8; bytes];
  rand::rng().fill_bytes(&mut buffer);
  B64.encode(buffer)
}

#[cfg(test)]
mod tests {
  use super::*;
  use p256::ecdsa::VerifyingKey;
  use p256::ecdsa::signature::Verifier;
  use serde_json::Value;

  fn part(proof: &str, index: usize) -> Vec<u8> {
    B64.decode(proof.split('.').nth(index).unwrap()).unwrap()
  }

  #[test]
  fn a_proof_names_the_request_and_verifies_with_its_own_key() {
    let key = DpopKey::generate().unwrap();
    let url = Url::parse("https://pod.example/a/b?x=1#frag").unwrap();
    let proof = key.proof("PUT", &url, Some("token"), Some("n1"));

    let header: Value = serde_json::from_slice(&part(&proof, 0)).unwrap();
    assert_eq!(header["typ"], "dpop+jwt");
    assert_eq!(header["alg"], "ES256");
    let claims: Value = serde_json::from_slice(&part(&proof, 1)).unwrap();
    assert_eq!(claims["htm"], "PUT");
    assert_eq!(claims["htu"], "https://pod.example/a/b", "no query or fragment");
    assert_eq!(claims["ath"], "PEaenWxYddN6Q_NT1PiOYfz4EsZu7jRXRlpAsNpBU-A");
    assert_eq!(claims["nonce"], "n1");

    let mut point = vec![4];
    point.extend(B64.decode(header["jwk"]["x"].as_str().unwrap()).unwrap());
    point.extend(B64.decode(header["jwk"]["y"].as_str().unwrap()).unwrap());
    let signed = proof.rsplit_once('.').unwrap().0;
    let signature = Signature::from_slice(&part(&proof, 2)).unwrap();
    VerifyingKey::from_sec1_bytes(&point).unwrap().verify(signed.as_bytes(), &signature).unwrap();
  }

  #[test]
  fn the_key_survives_the_keychain() {
    let key = DpopKey::generate().unwrap();
    let back = DpopKey::from_text(&key.to_text()).unwrap();
    assert_eq!(key.to_text(), back.to_text());
    assert!(DpopKey::from_text("not a key").is_err());
  }

  #[test]
  fn proofs_are_never_reused() {
    let key = DpopKey::generate().unwrap();
    let url = Url::parse("https://pod.example/").unwrap();
    assert_ne!(key.proof("GET", &url, None, None), key.proof("GET", &url, None, None));
  }
}
