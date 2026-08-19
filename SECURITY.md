# Security policy

Do not publish secrets or a working exploit against a deployed instance in a public issue.

For a maintained fork, configure a private security-reporting address and include:

- affected commit or version;
- deployment assumptions;
- reproduction steps;
- expected and actual authorization boundary;
- whether external side effects occurred;
- suggested mitigation if known.

Review [docs/SECURITY.md](docs/SECURITY.md) for the threat model and hardening checklist.

The reference implementation is a single-operator foundation. Its static bearer token and caller-supplied user/workspace IDs are not a public multi-tenant authorization system.
