//! The relay client's TLS (tungstenite and ureq, both on rustls with its
//! default crypto provider) offers a post-quantum hybrid key exchange first:
//! X25519MLKEM768 (ML-KEM, FIPS 203, alongside X25519). That keeps recorded
//! relay traffic safe from a future quantum computer ("harvest now, decrypt
//! later"). This breaks if a dependency change switches rustls to a provider
//! without ML-KEM (ring), or if both providers end up enabled.
#![cfg(feature = "relay-client")]

use rustls::{ClientConfig, NamedGroup, RootCertStore};
use std::sync::Arc;

/// What tungstenite's and ureq's rustls connectors build: the process-default
/// provider from rustls's crate features, with its default key exchange groups.
fn default_client_config() -> ClientConfig {
    let roots = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth()
}

#[test]
fn the_default_tls_provider_prefers_x25519mlkem768() {
    let config = default_client_config();
    let groups: Vec<NamedGroup> = config
        .crypto_provider()
        .kx_groups
        .iter()
        .map(|group| group.name())
        .collect();
    assert_eq!(
        groups.first(),
        Some(&NamedGroup::X25519MLKEM768),
        "key exchange groups, in preference order: {groups:?}"
    );
}

/// A real handshake. `cargo test -p roster-lock --test tls_post_quantum -- --ignored`;
/// ROSTER_LOCK_TLS_CHECK_HOST picks the server (default: the production relay).
/// The server has to support it too: Cloudflare does (cloudflare.com passes);
/// as of 2026-12-27 relay-room.roster-lock.com still resolves to the
/// registrar's parking server, which negotiates secp384r1, so this fails there
/// until the domain is on Cloudflare.
#[test]
#[ignore = "network"]
fn the_relay_negotiates_x25519mlkem768() {
    use std::io::{Read, Write};
    let host = std::env::var("ROSTER_LOCK_TLS_CHECK_HOST")
        .unwrap_or_else(|_| "relay-room.roster-lock.com".to_string());
    let server_name = host.clone().try_into().expect("a valid host name");
    let mut connection =
        rustls::ClientConnection::new(Arc::new(default_client_config()), server_name).unwrap();
    let mut socket = std::net::TcpStream::connect((host.as_str(), 443)).unwrap();
    let mut stream = rustls::Stream::new(&mut connection, &mut socket);
    // Writing drives the handshake; the response itself doesn't matter.
    write!(stream, "HEAD / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n").unwrap();
    let _ = stream.read(&mut [0u8; 64]);
    let group = connection
        .negotiated_key_exchange_group()
        .map(|group| group.name());
    println!("{host}: {group:?}");
    assert_eq!(group, Some(NamedGroup::X25519MLKEM768));
}
