//! Solid pods for desktop apps.
//!
//! A pod is storage a person chooses and controls, reached over HTTP. This crate signs a person in
//! to their pod in their own browser and keeps a library of creative files there:
//!
//! - [`auth`]: the Solid-OIDC sign-in (authorization code with PKCE, a loopback redirect, and
//!   tokens bound to a key only this device holds).
//! - [`library`]: files stored under the SHA-256 of their content, each with a description beside
//!   it that other Solid apps can read.
//! - [`asset`]: that description, to and from RDF.
//!
//! It never writes access rules, never overwrites or renames a file, and never logs addresses or
//! tokens. It knows nothing about ArtCraft or any user interface.

#![deny(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::unimplemented, clippy::todo, clippy::unreachable)]
#![cfg_attr(test, allow(clippy::unwrap_used, clippy::panic))]
#![forbid(unsafe_code)]

pub mod access;
pub mod asset;
pub mod auth;
pub mod library;

mod acp;
mod dpop;
mod error;
mod filetype;
mod formats;
mod http;
mod links;
mod loopback;
mod profile;
mod rdf;
mod type_index;

pub use error::PodError;
pub use filetype::{FileType, identify};

/// This crate's result type.
pub type Result<T> = std::result::Result<T, PodError>;
