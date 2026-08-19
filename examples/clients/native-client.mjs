const baseUrl = process.env.JETY_URL ?? "http://127.0.0.1:4317";
const token = process.env.JETY_API_TOKEN;
const headers = {
  "content-type": "application/json",
  ...(token ? { authorization: `Bearer ${token}` } : {})
};

const started = await fetch(`${baseUrl}/v1/runs`, {
  method: "POST",
  headers,
  body: JSON.stringify({
    agentId: "general",
    message: process.argv.slice(2).join(" ") || "Explain the current workspace.",
    stream: true
  })
});
if (!started.ok) throw new Error(await started.text());
const { runId, eventsUrl } = await started.json();
console.error(`run=${runId}`);

const stream = await fetch(new URL(eventsUrl, baseUrl), {
  headers: token ? { authorization: `Bearer ${token}` } : {}
});
if (!stream.ok || !stream.body) throw new Error(await stream.text());

const decoder = new TextDecoder();
let buffer = "";
for await (const chunk of stream.body) {
  buffer += decoder.decode(chunk, { stream: true });
  while (buffer.includes("\n\n")) {
    const index = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, index);
    buffer = buffer.slice(index + 2);
    const data = frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6);
    if (!data) continue;
    const event = JSON.parse(data);
    if (event.type === "model.text_delta") process.stdout.write(String(event.data.delta ?? ""));
    if (["run.completed", "run.failed", "run.cancelled", "run.interrupted"].includes(event.type)) process.stdout.write("\n");
  }
}
