// Lightweight dedicated worker that decodes PNG/JPEG/WebP/AVIF bytes into transferable
// ImageBitmaps off the render/main thread. Especially important in WebKit/Safari where
// calling createImageBitmap() on the main/render thread decodes synchronously inside the
// calling thread's event loop (blocking frames on PNG/JPEG inflate).

interface DecodeReq {
  id: number;
  data: ArrayBuffer;
  mime: string;
}

type DecodeRes =
  | { id: number; ok: true; bitmap: ImageBitmap }
  | { id: number; ok: false };

const scope = self as unknown as {
  postMessage(msg: DecodeRes, transfer?: Transferable[]): void;
};

self.addEventListener("message", async (ev: MessageEvent<DecodeReq>) => {
  const { id, data, mime } = ev.data;
  try {
    const bitmap = await createImageBitmap(new Blob([data], { type: mime }));
    scope.postMessage({ id, ok: true, bitmap }, [bitmap]);
  } catch {
    scope.postMessage({ id, ok: false });
  }
});
