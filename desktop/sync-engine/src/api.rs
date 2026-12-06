//! HTTP client for `/api/cloudleaf/sync/*` and a server project as a [`Replica`].
//!
//! Auth: requests carry the Cloudflare Access cookie supplied by a [`CookieSource`] (the desktop app
//! reads it from the macOS Keychain; the local server needs none). The cookie is never logged.
//! Access answers an expired/missing login with a redirect or an HTML 401/403 → [`SyncError::Auth`].
use crate::engine::{MetaChange, Replica, MAX_UPLOAD};
use crate::types::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Read;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Supplies the `Cookie` header value (e.g. `CF_Authorization=…`) or None.
pub type CookieSource = Arc<dyn Fn() -> Option<String> + Send + Sync>;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteProject {
    pub id: String,
    pub name: String,
    pub access: Option<String>,
    pub can_write: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub trashed: bool,
    pub last_updated: Option<i64>,
    pub cursor: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestEntry {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: Kind,
    pub path: String,
    pub hash: Option<String>,
    pub size: Option<u64>,
    pub version: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub project_id: String,
    pub name: String,
    pub can_write: bool,
    pub cursor: String,
    pub root_folder_id: String,
    #[serde(default)]
    pub compiler: Option<String>,
    #[serde(default)]
    pub root_doc_path: Option<String>,
    pub entries: Vec<ManifestEntry>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SessionUser {
    pub id: String,
    pub email: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub api_version: u32,
    pub user: SessionUser,
    pub csrf_token: String,
    /// Names of the cookies that authenticate this session, when the server reports them (servers in
    /// password-login mode / newer servers). Older servers omit it: the client keeps every cookie of the host.
    #[serde(default)]
    pub auth_cookies: Option<Vec<String>>,
}

struct Resp {
    status: u16,
    content_type: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}
impl Resp {
    fn json(&self) -> Result<Value> {
        serde_json::from_slice(&self.body).map_err(|e| SyncError::Other(format!("bad JSON from server: {e}")))
    }
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

pub struct Client {
    base: String,
    agent: ureq::Agent,
    cookie: Option<CookieSource>,
    csrf: Mutex<Option<String>>,
}

impl Client {
    pub fn new(base: &str, cookie: Option<CookieSource>) -> Self {
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .timeout_connect(Duration::from_secs(8))
            .timeout(Duration::from_secs(300))
            .user_agent(concat!("CloudleafDesktop/", env!("CARGO_PKG_VERSION")))
            .build();
        Client { base: base.trim_end_matches('/').to_string(), agent, cookie, csrf: Mutex::new(None) }
    }
    pub fn base(&self) -> &str {
        &self.base
    }

    fn send(&self, method: &str, path: &str, body: Option<(&str, &[u8])>, csrf: Option<&str>) -> Result<Resp> {
        let url = format!("{}{}", self.base, path);
        let mut req = self.agent.request(method, &url).set("Accept", "application/json, */*");
        if let Some(src) = &self.cookie {
            match src() {
                Some(c) => req = req.set("Cookie", &c),
                None => return Err(SyncError::Auth),
            }
        }
        if let Some(t) = csrf {
            req = req.set("X-Csrf-Token", t);
        }
        let res = match body {
            Some((ct, bytes)) => req.set("Content-Type", ct).send_bytes(bytes),
            None if method == "GET" => req.call(),
            None => req.send_bytes(&[]),
        };
        let resp = match res {
            Ok(r) => r,
            Err(ureq::Error::Status(_, r)) => r,
            Err(ureq::Error::Transport(t)) => return Err(SyncError::Offline(t.to_string())),
        };
        let status = resp.status();
        let content_type = resp.content_type().to_string();
        let headers = resp.headers_names().into_iter().filter_map(|n| resp.header(&n).map(|v| (n.clone(), v.to_string()))).collect();
        let mut body = Vec::new();
        resp.into_reader().take(200 * 1024 * 1024).read_to_end(&mut body).map_err(|e| SyncError::Offline(e.to_string()))?;
        Ok(Resp { status, content_type, headers, body })
    }

    pub fn csrf_token(&self, refresh: bool) -> Result<String> {
        if !refresh {
            if let Some(t) = self.csrf.lock().unwrap().clone() {
                return Ok(t);
            }
        }
        let s = self.session()?;
        *self.csrf.lock().unwrap() = Some(s.csrf_token.clone());
        Ok(s.csrf_token)
    }

    /// Request with auth/CSRF handling and status classification. Returns the response for 2xx and
    /// for statuses listed in `pass` (e.g. 409, 412); maps everything else to SyncError.
    fn call(&self, method: &str, path: &str, body: Option<(&str, &[u8])>, pass: &[u16]) -> Result<Resp> {
        let write = method != "GET";
        let mut attempt = 0;
        loop {
            let token = if write { Some(self.csrf_token(attempt > 0)?) } else { None };
            let r = self.send(method, path, body, token.as_deref())?;
            let is_json = r.content_type.contains("json");
            match r.status {
                200..=299 => return Ok(r),
                s if pass.contains(&s) => return Ok(r),
                300..=399 | 401 => return Err(SyncError::Auth),
                403 if !is_json => return Err(SyncError::Auth),
                403 if write && attempt == 0 && String::from_utf8_lossy(&r.body).contains("csrf") => {
                    attempt += 1;
                    continue;
                }
                403 => return Err(SyncError::ReadOnly),
                404 => return Err(SyncError::NotFound(path.into())),
                409 => return Err(SyncError::Conflict(String::from_utf8_lossy(&r.body).chars().take(200).collect())),
                413 => return Err(SyncError::Skip("file too large for Cloudleaf".into())),
                400 => return Err(SyncError::Skip(String::from_utf8_lossy(&r.body).chars().take(200).collect())),
                502 | 503 | 504 | 520..=527 | 530 => return Err(SyncError::Offline(format!("HTTP {}", r.status))),
                s => return Err(SyncError::Other(format!("HTTP {s}: {}", String::from_utf8_lossy(&r.body).chars().take(200).collect::<String>()))),
            }
        }
    }

    /// Any request (auth/CSRF handled like the sync calls); returns status, content type and body for
    /// 2xx and the usual "application" statuses. Used by the compile runner's cloud engine.
    pub fn raw(&self, method: &str, path: &str, body: Option<(&str, &[u8])>) -> Result<(u16, String, Vec<u8>)> {
        let r = self.call(method, path, body, &[400, 404, 409, 412, 413, 422, 429, 500])?;
        Ok((r.status, r.content_type, r.body))
    }

    fn json_call(&self, method: &str, path: &str, body: Option<&Value>, pass: &[u16]) -> Result<(u16, Value)> {
        let bytes = body.map(|b| serde_json::to_vec(b).unwrap());
        let r = self.call(method, path, bytes.as_deref().map(|b| ("application/json", b)), pass)?;
        let v = if r.body.is_empty() { Value::Null } else { r.json()? };
        Ok((r.status, v))
    }

    pub fn session(&self) -> Result<Session> {
        let r = self.send("GET", "/api/cloudleaf/sync/session", None, None)?;
        match r.status {
            200 if r.content_type.contains("json") => serde_json::from_slice(&r.body).map_err(|e| SyncError::Other(e.to_string())),
            200 | 300..=399 | 401 | 403 => Err(SyncError::Auth),
            502..=504 | 520..=530 => Err(SyncError::Offline(format!("HTTP {}", r.status))),
            404 => Err(SyncError::Other("this server has no folder-sync API (deploy the latest Cloudleaf)".into())),
            s => Err(SyncError::Other(format!("HTTP {s}"))),
        }
    }

    pub fn list_projects(&self) -> Result<Vec<RemoteProject>> {
        #[derive(Deserialize)]
        struct L {
            projects: Vec<RemoteProject>,
        }
        let r = self.call("GET", "/api/cloudleaf/sync/projects", None, &[])?;
        let l: L = serde_json::from_slice(&r.body).map_err(|e| SyncError::Other(e.to_string()))?;
        Ok(l.projects)
    }

    pub fn manifest(&self, pid: &str) -> Result<Manifest> {
        let r = self.call("GET", &format!("/api/cloudleaf/sync/project/{pid}/manifest"), None, &[])?;
        serde_json::from_slice(&r.body).map_err(|e| SyncError::Other(e.to_string()))
    }

    /// Create an empty project with this id. Ok(true) = created, Ok(false) = already exists (ours).
    pub fn create_project(&self, id: &str, name: &str, compiler: Option<&str>) -> Result<bool> {
        let (status, v) = self.json_call("POST", "/api/cloudleaf/sync/projects", Some(&json!({"id": id, "name": name, "compiler": compiler})), &[409])?;
        if status == 409 {
            if v.get("mine").and_then(Value::as_bool) == Some(true) && v.get("deleted").and_then(Value::as_bool) != Some(true) {
                return Ok(false);
            }
            return Err(SyncError::Other("a project with this id exists and is not usable".into()));
        }
        Ok(true)
    }

    /// Set the project's main document by path.
    pub fn set_root_doc(&self, pid: &str, path: &str) -> Result<()> {
        self.json_call("POST", &format!("/api/cloudleaf/sync/project/{pid}/settings"), Some(&serde_json::json!({ "rootDocPath": path })), &[])?;
        Ok(())
    }

    fn item_from(v: &Value) -> Result<Item> {
        let kind: Kind = serde_json::from_value(v.get("type").cloned().unwrap_or(Value::Null)).map_err(|e| SyncError::Other(e.to_string()))?;
        let id = v.get("id").and_then(Value::as_str).map(String::from);
        let hash = v.get("hash").and_then(Value::as_str).map(String::from);
        Ok(Item { kind, id, hash, size: None, mtime: None })
    }
}

fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// One project on a Cloudleaf server.
pub struct ApiReplica {
    pub client: Arc<Client>,
    pub project_id: String,
    pub label: String,
}

impl ApiReplica {
    pub fn new(client: Arc<Client>, project_id: &str, label: &str) -> Self {
        ApiReplica { client, project_id: project_id.into(), label: label.into() }
    }
    fn p(&self, rest: &str) -> String {
        format!("/api/cloudleaf/sync/project/{}{}", self.project_id, rest)
    }
    fn upload(&self, path: &str, bytes: &[u8], base: Option<&str>, by_hash: Option<&str>) -> Result<Option<Item>> {
        let mut q = format!("?path={}", enc(path));
        if let Some(b) = base {
            q.push_str(&format!("&baseHash={b}"));
        }
        if let Some(h) = by_hash {
            q.push_str(&format!("&hash={h}"));
        }
        let r = self.client.call("POST", &self.p(&format!("/upload{q}")), Some(("application/octet-stream", bytes)), &[412])?;
        if r.status == 412 {
            return Ok(None);
        }
        Ok(Some(Client::item_from(&r.json()?)?))
    }
}

impl Replica for ApiReplica {
    fn label(&self) -> String {
        self.label.clone()
    }

    fn snapshot(&mut self, _base: &dyn Fn(&str) -> Option<Item>) -> Result<Snapshot> {
        let m = self.client.manifest(&self.project_id)?;
        let mut s = Snapshot { can_write: m.can_write, cursor: Some(m.cursor.clone()), ..Default::default() };
        for e in m.entries {
            if crate::disk::check_rel(&e.path).is_err() {
                continue;
            }
            let item = if e.kind.is_folder() {
                Item::folder(Some(e.id))
            } else {
                Item { kind: e.kind, id: Some(e.id), hash: e.hash, size: e.size, mtime: None }
            };
            s.items.insert(e.path, item);
        }
        s.meta = Some(Meta { name: m.name, compiler: m.compiler.unwrap_or_default(), root_doc_path: m.root_doc_path });
        Ok(s)
    }

    fn read(&mut self, path: &str, item: &Item) -> Result<Content> {
        let id = item.id.as_deref().ok_or_else(|| SyncError::NotFound(path.into()))?;
        match item.kind {
            Kind::Doc => {
                let r = self.client.call("GET", &self.p(&format!("/doc/{id}")), None, &[])?;
                let hash = r.header("x-cloudleaf-hash").map(String::from).unwrap_or_else(|| git_blob_hash(&r.body));
                Ok(Content { bytes: r.body, hash, kind: Kind::Doc })
            }
            Kind::File => {
                let r = self.client.call("GET", &self.p(&format!("/file/{id}")), None, &[])?;
                let hash = git_blob_hash(&r.body);
                Ok(Content { bytes: r.body, hash, kind: Kind::File })
            }
            Kind::Folder => Err(SyncError::Other("read of a folder".into())),
        }
    }

    fn write(&mut self, path: &str, content: &Content, expect: Option<&Item>) -> Result<Item> {
        if let Some(Item { kind: Kind::Doc, id: Some(id), hash: Some(base), .. }) = expect {
            // OT-safe doc update through ProjectDO; open editors see it live
            let r = self.client.call("PUT", &self.p(&format!("/doc/{id}?baseHash={base}")), Some(("text/plain; charset=utf-8", &content.bytes)), &[400]);
            match r {
                Ok(r) if r.status == 200 => return Client::item_from(&r.json()?),
                Ok(_) => {} // not text any more → replace via upload below
                Err(e) => return Err(e),
            }
        }
        let base = expect.and_then(|e| e.hash.as_deref());
        self.upload(path, &content.bytes, base, None)?.ok_or_else(|| SyncError::Other("upload refused".into()))
    }

    fn try_write_by_hash(&mut self, path: &str, hash: &str, expect: Option<&Item>) -> Result<Option<Item>> {
        self.upload(path, &[], expect.and_then(|e| e.hash.as_deref()), Some(hash))
    }

    fn delete(&mut self, path: &str, item: &Item) -> Result<()> {
        let id = item.id.as_deref().ok_or_else(|| SyncError::NotFound(path.into()))?;
        self.client.json_call("POST", &self.p("/delete"), Some(&json!({"id": id, "baseHash": item.hash})), &[])?;
        Ok(())
    }

    fn mkdir(&mut self, path: &str) -> Result<Item> {
        let (_, v) = self.client.json_call("POST", &self.p("/folder"), Some(&json!({"path": path})), &[])?;
        Client::item_from(&v)
    }

    fn rmdir(&mut self, path: &str, item: &Item) -> Result<bool> {
        let id = item.id.as_deref().ok_or_else(|| SyncError::NotFound(path.into()))?;
        let (status, _) = self.client.json_call("POST", &self.p("/delete"), Some(&json!({"id": id})), &[409])?;
        Ok(status != 409)
    }

    fn rename(&mut self, from: &str, to: &str, item: &Item) -> Result<Item> {
        let id = item.id.as_deref().ok_or_else(|| SyncError::NotFound(from.into()))?;
        let (_, v) = self.client.json_call("POST", &self.p("/move"), Some(&json!({"id": id, "path": to})), &[])?;
        let mut it = Client::item_from(&v)?;
        it.hash = item.hash.clone();
        Ok(it)
    }

    fn has_ids(&self) -> bool {
        true
    }
    fn stores_docs(&self) -> bool {
        true
    }
    fn max_upload(&self) -> Option<u64> {
        Some(MAX_UPLOAD)
    }

    fn set_meta(&mut self, meta: &Meta, changed: &MetaChange) -> Result<()> {
        let mut body = serde_json::Map::new();
        if changed.name {
            body.insert("name".into(), json!(meta.name));
        }
        if changed.compiler && !meta.compiler.is_empty() {
            body.insert("compiler".into(), json!(meta.compiler));
        }
        if changed.root_doc_path {
            body.insert("rootDocPath".into(), json!(meta.root_doc_path));
        }
        self.client.json_call("POST", &self.p("/settings"), Some(&Value::Object(body)), &[])?;
        Ok(())
    }
}
