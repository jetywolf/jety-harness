const baseUrl = process.env.JETY_URL ?? "http://127.0.0.1:4317";
const token = process.env.JETY_API_TOKEN;
const response = await fetch(`${baseUrl}/v1/chat/completions`, {
  method: "POST",
  headers: {
    "content-type": "application/json",
    ...(token ? { authorization: `Bearer ${token}` } : {})
  },
  body: JSON.stringify({
    model: "general",
    messages: [{ role: "user", content: process.argv.slice(2).join(" ") || "Hello" }],
    stream: false,
    user: "example-user"
  })
});
if (!response.ok) throw new Error(await response.text());
console.log(JSON.stringify(await response.json(), null, 2));
