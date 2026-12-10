use futures_util::stream::Stream;
use std::pin::Pin;
use std::sync::{Arc, Mutex, PoisonError};
use std::task::{Context, Poll};
use tough::{Bytes, Transport, TransportError, TransportStream, async_trait};
use url::Url;

type Roots = Arc<Mutex<Vec<Vec<u8>>>>;

#[derive(Debug, Clone)]
pub(crate) struct Recorder {
    inner: Arc<dyn Transport>,
    roots: Roots,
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

struct Tee {
    inner: TransportStream,
    seen: Vec<u8>,
    roots: Roots,
}

impl Stream for Tee {
    type Item = Result<Bytes, TransportError>;

    fn poll_next(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let tee = &mut *self;
        let polled = tee.inner.as_mut().poll_next(context);
        match &polled {
            Poll::Ready(Some(Ok(bytes))) => tee.seen.extend_from_slice(bytes),
            Poll::Ready(None) if !tee.seen.is_empty() => tee.roots.lock().unwrap_or_else(PoisonError::into_inner).push(std::mem::take(&mut tee.seen)),
            Poll::Ready(_) | Poll::Pending => {}
        }
        polled
    }
}

#[async_trait]
impl Transport for Recorder {
    async fn fetch(&self, url: Url) -> Result<TransportStream, TransportError> {
        let stream = self.inner.fetch(url.clone()).await?;
        if !numbered_root(&url) {
            return Ok(stream);
        }
        Ok(Box::pin(Tee {
            inner: stream,
            seen: Vec::new(),
            roots: Arc::clone(&self.roots),
        }))
    }
}
