# Security boundary

Gapmeter v0.1 provides a workspace path jail and conservative shell-command
checks. These controls prevent common accidental escapes; they are not a
security boundary against hostile code.

In particular:

- shell expansions, interpreters, and installed executables can bypass lexical
  command inspection;
- the path jail rejects symlink traversal, but a process can create or use OS
  facilities outside the five built-in filesystem operations;
- environment variables and provider credentials must be scoped to the run;
- external network mutations are outside the v0.1 tool contract.

Provider credentials are read from the environment and are never part of the
resolved run configuration. Tool and Git checkpoint subprocesses receive an
allowlisted environment that excludes provider credentials. Traces do retain
task text, model messages, tool outputs, and possibly source-file contents, so
run-data directories must be treated as potentially sensitive. The
`--max-usd` boundary is an estimate enforced after each provider response; it
cannot prevent that response itself from crossing the configured amount.

Run benchmark and other untrusted workloads inside Harbor-managed containers
with an appropriate network policy. Never treat the host-side jail as a
replacement for container, VM, or OS-level isolation.

Please report security issues privately to the repository owner until a public
security-contact address is established.
