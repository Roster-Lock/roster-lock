//! `https://` downloads (and `http://localhost`, for local testing), as the
//! TypeScript http plugin allows. Redirects are followed.

use roster_lock_core::pieces::{DownloadProtocol, Fetched};
use roster_lock_core::Error;

pub struct Http;

impl DownloadProtocol for Http {
    fn name(&self) -> &str {
        "http"
    }

    fn handles(&self, url: &str) -> bool {
        let Ok(uri) = url.parse::<ureq::http::Uri>() else {
            return false;
        };
        match (uri.scheme_str(), uri.host()) {
            (Some("https"), Some(host)) => !host.is_empty(),
            (Some("http"), Some(host)) => host == "localhost",
            _ => false,
        }
    }

    fn fetch(&self, url: &str) -> Result<Fetched, Error> {
        use ureq::ResponseExt;
        let response = ureq::get(url)
            .call()
            .map_err(|e| Error::new(format!("{url}: {e}")))?;
        let pathname = response.get_uri().path().to_string();
        let total_bytes = response.body().content_length();
        Ok(Fetched {
            body: Box::new(response.into_body().into_reader()),
            pathname,
            total_bytes,
        })
    }
}
