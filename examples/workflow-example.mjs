import { loadRuntimeConfig, createHarness } from "../dist/src/index.js";

const { config } = await loadRuntimeConfig(new URL("./multi-agent.config.json", import.meta.url).pathname);
const harness = await createHarness(config, { connectMcp: false });
try {
  const parent = await harness.runtime.run({
    agentId: "general",
    message: "Initialize a workflow trace."
  }, { stream: false });

  harness.workflows.register({
    id: "research-review",
    name: "Research and independent review",
    maxParallelism: 2,
    steps: [
      {
        id: "research",
        type: "agent",
        agentId: "researcher",
        message: "Research this question: {{input.question}}"
      },
      {
        id: "review",
        type: "agent",
        agentId: "reviewer",
        message: "Review the following research for unsupported claims:\n{{steps.research.text}}",
        dependsOn: ["research"]
      }
    ]
  });

  const controller = new AbortController();
  const result = await harness.workflows.execute("research-review", {
    runId: parent.run.id,
    sessionId: parent.session.id,
    agentId: "general",
    input: { question: process.argv.slice(2).join(" ") || "What is an agent harness?" },
    signal: controller.signal
  });
  console.log(JSON.stringify(result, null, 2));
} finally {
  await harness.close();
}
