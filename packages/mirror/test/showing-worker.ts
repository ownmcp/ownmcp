import type { Reply, Request } from "../store-worker.ts";
import "../store-worker.ts";

declare const self: Worker & { onmessage: (event: MessageEvent<Request>) => void; postMessage: (reply: Reply & { readonly key?: Uint8Array }) => void };

const [answers, tells] = [self.onmessage.bind(self), self.postMessage.bind(self)];
let key: Uint8Array | undefined;

self.postMessage = (reply) => tells({ ...reply, ...(key === undefined ? {} : { key }) });

self.onmessage = (event) => {
  key = event.data.place?.key;
  answers(event);
};
