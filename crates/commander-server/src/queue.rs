use crate::{wire, Result};
use commander_protocol::CommanderServerReply as Reply;
use std::collections::VecDeque;
use std::sync::Mutex;
use tokio::io::AsyncWrite;
use tokio::sync::Notify;

#[derive(Default)]
struct Buffer {
    frames: VecDeque<Reply>,
    event_count: usize,
    closed: bool,
}

impl Buffer {
    fn drop_oldest(&mut self) {
        let index = self
            .frames
            .iter()
            .position(|f| matches!(f, Reply::Event { .. }))
            .unwrap();
        let Some(Reply::Event {
            request_id,
            subscription_id,
            event,
        }) = self.frames.remove(index)
        else {
            unreachable!()
        };
        self.event_count -= 1;
        for frame in &mut self.frames {
            if let Reply::EventsDropped {
                request_id: id,
                subscription_id: sub,
                dropped_count,
                last_event_seq,
                ..
            } = frame
            {
                if request_id == *id && subscription_id == *sub {
                    *dropped_count += 1;
                    *last_event_seq = Some(event.event_seq());
                    return;
                }
            }
        }
        self.frames.insert(
            index,
            Reply::EventsDropped {
                request_id,
                subscription_id,
                dropped_count: 1,
                last_event_seq: Some(event.event_seq()),
                reason: "event queue full".into(),
            },
        );
    }
}

pub struct Queue {
    buffer: Mutex<Buffer>,
    readable: Notify,
    writable: Notify,
    limit: usize,
}

impl Queue {
    pub fn new(limit: usize) -> Self {
        Self {
            buffer: Mutex::default(),
            readable: Notify::new(),
            writable: Notify::new(),
            limit,
        }
    }

    pub fn push(&self, frame: Reply) {
        let mut buffer = self.buffer.lock().unwrap();
        if matches!(frame, Reply::Event { .. }) {
            if buffer.event_count >= self.limit {
                buffer.drop_oldest();
            }
            buffer.event_count += 1;
        }
        buffer.frames.push_back(frame);
        self.readable.notify_one();
    }

    // Only the connection's request reader waits for control capacity.
    pub async fn ready(&self) {
        loop {
            let full = {
                let b = self.buffer.lock().unwrap();
                b.frames.len() - b.event_count >= 64
            };
            if !full {
                return;
            }
            self.writable.notified().await;
        }
    }

    pub fn close(&self) {
        self.buffer.lock().unwrap().closed = true;
        self.readable.notify_one();
    }

    pub async fn drain(&self, mut writer: impl AsyncWrite + Unpin) -> Result<()> {
        loop {
            let frame = {
                let mut b = self.buffer.lock().unwrap();
                let frame = b.frames.pop_front();
                if matches!(frame, Some(Reply::Event { .. })) {
                    b.event_count -= 1;
                }
                if frame.is_none() && b.closed {
                    return Ok(());
                }
                frame
            };
            if let Some(frame) = frame {
                self.writable.notify_one();
                if let Err(e) = wire::write(&mut writer, &frame).await {
                    if e.code != "FRAME_TOO_LARGE" {
                        return Err(e);
                    }
                    let request_id = match frame {
                        Reply::Event { request_id, .. } => request_id,
                        Reply::Result { request_id, .. } => Some(request_id),
                        _ => None,
                    };
                    wire::write(
                        &mut writer,
                        &Reply::Error {
                            request_id,
                            code: e.code.into(),
                            message: e.message,
                            details: None,
                        },
                    )
                    .await?;
                }
            } else {
                self.readable.notified().await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use commander_protocol::CommanderEvent;

    #[tokio::test]
    async fn stalled_writer_only_loses_old_events() {
        let queue = Queue::new(1);
        let fast = Queue::new(10);
        let pong = Reply::Pong {
            request_id: "control".into(),
            at: crate::now(),
        };
        queue.push(pong.clone());
        for event_seq in 1..=10 {
            let frame = Reply::Event {
                request_id: None,
                subscription_id: Some("observer".into()),
                event: Box::new(CommanderEvent::ProjectCreated {
                    request_id: "req".into(),
                    project_id: "project".into(),
                    event_seq,
                    at: crate::now(),
                }),
            };
            queue.push(frame.clone());
            fast.push(frame);
        }
        queue.close();
        fast.close();
        let mut bytes = Vec::new();
        queue.drain(&mut bytes).await.unwrap();
        let frames: Vec<Reply> = String::from_utf8(bytes)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0], pong);
        assert!(matches!(
            frames[1],
            Reply::EventsDropped {
                dropped_count: 9,
                last_event_seq: Some(9),
                ..
            }
        ));
        assert!(matches!(&frames[2],Reply::Event{event,..} if event.event_seq()==10));
        assert_eq!(fast.buffer.lock().unwrap().event_count, 10);
    }
}
