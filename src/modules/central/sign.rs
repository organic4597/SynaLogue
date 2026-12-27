//! Signatures the operator server makes: compact JWS with Ed25519 (RFC 7515,
//! 8037) for registry requests and the address proof, and the two-key message
//! of a key rotation. The signature itself is `ed25519-dalek`.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signer, SigningKey};
use serde::Serialize;
use sha2::{Digest, Sha256};

pub(crate) const REQUEST_HEADER: &str = r#"{"alg":"EdDSA","typ":"synalogue-server+jwt"}"#;
pub(crate) const PROOF_HEADER: &str = r#"{"alg":"EdDSA","typ":"synalogue-proof+jwt"}"#;

pub(crate) fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn public_key(key: &SigningKey) -> String {
    b64(key.verifying_key().as_bytes())
}

fn jws(key: &SigningKey, header: &str, claims: &impl Serialize) -> String {
    // Plain data: serialising it cannot fail.
    let claims = serde_json::to_vec(claims).unwrap_or_default();
    let message = format!("{}.{}", b64(header.as_bytes()), b64(&claims));
    let signature = b64(&key.sign(message.as_bytes()).to_bytes());
    format!("{message}.{signature}")
}

#[derive(Serialize)]
pub(crate) struct RequestClaims<'a> {
    pub(crate) iss: &'a str,
    pub(crate) aud: &'a str,
    pub(crate) htm: &'a str,
    pub(crate) htu: &'a str,
    pub(crate) bsh: &'a str,
    pub(crate) iat: i64,
    pub(crate) exp: i64,
    pub(crate) jti: &'a str,
}

pub(crate) fn body_hash(body: &[u8]) -> String {
    b64(&Sha256::digest(body))
}

pub(crate) fn request_token(key: &SigningKey, claims: &RequestClaims<'_>) -> String {
    jws(key, REQUEST_HEADER, claims)
}

#[derive(Serialize)]
pub(crate) struct ProofClaims<'a> {
    pub(crate) iss: &'a str,
    pub(crate) aud: &'a str,
    pub(crate) purpose: &'a str,
    pub(crate) nonce: &'a str,
    pub(crate) origin: &'a str,
    pub(crate) iat: i64,
    pub(crate) exp: i64,
}

pub(crate) fn proof_token(key: &SigningKey, claims: &ProofClaims<'_>) -> String {
    jws(key, PROOF_HEADER, claims)
}

/// `old_signature` and `new_signature` of a key rotation.
pub(crate) fn rotation_signatures(
    server_id: &str,
    old: &SigningKey,
    new: &SigningKey,
) -> (String, String) {
    let message = format!(
        "synalogue-key-rotation-v1\n{server_id}\n{}\n{}",
        public_key(old),
        public_key(new)
    );
    (
        b64(&old.sign(message.as_bytes()).to_bytes()),
        b64(&new.sign(message.as_bytes()).to_bytes()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier};

    fn key(first: u8) -> SigningKey {
        SigningKey::from_bytes(&[first; 32])
    }

    fn decode(part: &str) -> Vec<u8> {
        URL_SAFE_NO_PAD.decode(part).unwrap()
    }

    fn signed_by(key: &SigningKey, message: &[u8], signature: &str) -> bool {
        let signature = Signature::from_slice(&decode(signature)).unwrap();
        key.verifying_key().verify(message, &signature).is_ok()
    }

    #[test]
    fn reg_21_a_request_token_is_a_signed_jws_over_its_claims() {
        let bsh = body_hash(b"");
        let token = request_token(
            &key(7),
            &RequestClaims {
                iss: "someserver",
                aud: "https://central.example.test",
                htm: "GET",
                htu: "/v1/servers/self",
                bsh: &bsh,
                iat: 100,
                exp: 160,
                jti: "once",
            },
        );
        let (message, signature) = token.rsplit_once('.').unwrap();
        let (header, claims) = message.split_once('.').unwrap();
        assert_eq!(decode(header), REQUEST_HEADER.as_bytes());
        let claims: serde_json::Value = serde_json::from_slice(&decode(claims)).unwrap();
        assert_eq!(claims["htu"], "/v1/servers/self");
        assert_eq!(claims["bsh"], bsh.as_str());
        assert_eq!(claims["exp"], 160);
        assert!(signed_by(&key(7), message.as_bytes(), signature));
        assert!(!signed_by(&key(8), message.as_bytes(), signature));
    }

    #[test]
    fn reg_20_a_rotation_is_signed_by_both_keys() {
        let (old, new) = (key(1), key(2));
        let message = format!(
            "synalogue-key-rotation-v1\nsomeserver\n{}\n{}",
            public_key(&old),
            public_key(&new)
        );
        let (by_old, by_new) = rotation_signatures("someserver", &old, &new);
        assert!(signed_by(&old, message.as_bytes(), &by_old));
        assert!(signed_by(&new, message.as_bytes(), &by_new));
    }
}
