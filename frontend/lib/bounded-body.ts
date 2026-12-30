// Cap streaming bodies too, including requests without a Content-Length header.
export async function boundedBody(request: Request, limit: number) {
  if (Number(request.headers.get('content-length')) > limit) return null;
  const reader = request.body?.getReader();
  if (!reader) return request;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    parts.push(new Uint8Array(value));
  }
  return new Request(request.url, {
    method: request.method, headers: request.headers, body: new Blob(parts),
  });
}
