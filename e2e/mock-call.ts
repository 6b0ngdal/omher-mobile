const port = Number(process.env.OMHER_MOCK_PORT || 5308);

/** One control request per connection. Broadcasts can precede the reply, even for a reset. */
export async function mock<T = void>(op: string, params: Record<string, unknown> = {}): Promise<T> {
  const request = JSON.stringify({ ...params, op, id: "control" });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=e2e`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Mock timed out: ${op}`)), 10_000);
      ws.onerror = () => reject(new Error(`Mock connection failed: ${op}`));
      ws.onclose = () => reject(new Error(`Mock closed before replying: ${op}`));
      ws.onopen = () => ws.send(request);
      ws.onmessage = ({ data }) => {
        try {
          const msg = JSON.parse(String(data));
          if (msg.id !== "control" || msg.event) return;
          if (msg.ok !== true) reject(Object.assign(new Error(`Mock refused: ${op}`), { code: msg.error?.code }));
          else resolve(msg.result);
        } catch (error) {
          reject(error);
        }
      };
    });
  } finally {
    clearTimeout(timer);
    ws.close();
  }
}
