use std::sync::{Arc, Mutex, PoisonError};
use tough::{Bytes, IntoVec, Transport, TransportError, TransportStream, async_trait};
use url::Url;

#[derive(Debug, Clone)]
pub(crate) struct Recorder {
    inner: Arc<dyn Transport>,
    roots: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl Recorder {
    pub(crate) fn new(inner: impl Transport + 'static) -> Self {
        Self {
            inner: Arc::new(inner),
            roots: Arc::default(),
        }
    }

    pub(crate) fn roots(&self) -> Vec<Vec<u8>> {
        self.roots.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }
}

fn numbered_root(url: &Url) -> bool {
    url.path_segments()
        .and_then(|mut segments| segments.next_back())
        .and_then(|name| name.strip_suffix(".root.json"))
        .is_some_and(|version| !version.is_empty() && version.bytes().all(|byte| byte.is_ascii_digit()))
}

#[async_trait]
impl Transport for Recorder {
    async fn fetch(&self, url: Url) -> Result<TransportStream, TransportError> {
        let stream = self.inner.fetch(url.clone()).await?;
        if !numbered_root(&url) {
            return Ok(stream);
        }
        let bytes = stream.into_vec().await?;
        self.roots.lock().unwrap_or_else(PoisonError::into_inner).push(bytes.clone());
        Ok(Box::pin(futures_util::stream::iter([Ok(Bytes::from(bytes))])))
    }
}
