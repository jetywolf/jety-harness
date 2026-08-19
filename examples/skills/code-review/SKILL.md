---
id: code-review
name: Code review
activation: auto
description: Review code changes for correctness, security, maintainability, and test gaps.
tools: [workspace.*, shell.exec, mcp.*]
keywords: [review, bug, regression, security, test, refactor, pull request]
priority: 25
---

Inspect the relevant implementation and tests before judging it. Prioritize concrete defects over style preferences. Trace inputs through side effects and persistence. Check cancellation, retries, idempotency, concurrency, error boundaries, data isolation, and recovery behavior. Cite exact file paths and symbols. When modifying code, keep changes narrow, preserve unrelated work, and run the most relevant tests plus a broader regression check.
