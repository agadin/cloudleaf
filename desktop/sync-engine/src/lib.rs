//! Cloudleaf sync engine: three-way, base-tracking sync between two replicas of a project.
//!
//! Replicas: a Cloudleaf server via the `/api/cloudleaf/sync/*` API ([`api::ApiReplica`]) or a plain
//! folder on disk ([`disk::DiskReplica`]). The desktop app runs two pairs per project:
//! cloud ⇄ local server (peer sync) and local server ⇄ folder (mirror). In both pairs side A is the
//! authoritative one: on a true conflict A's version stays in place and B's version is kept as a
//! `name (conflict YYYY-MM-DD HHMM).ext` copy (which then syncs to A like any new file).
pub mod api;
pub mod compile;
pub mod disk;
pub mod engine;
pub mod ignore;
pub mod memory;
pub mod merge;
pub mod orchestrator;
pub mod server;
pub mod state;
pub mod texlive;
pub mod types;

pub use types::*;
