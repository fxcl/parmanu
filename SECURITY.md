# Security policy

## Reporting a vulnerability

Report suspected vulnerabilities privately, not in a public issue: use GitHub's private vulnerability reporting on
this repository, or open an issue that describes the class of problem without a working exploit and asks for a
private channel.

Please include:

- the parmanu version (`anu --version`) and the exact command line;
- the smallest synthetic input that shows the problem — do not attach real sessions, ledgers or credentials;
- what you expected to happen and what happened instead.

## Supported versions

Only the latest release line receives security fixes. There is no support window for older tags.

## Scope notes

The threat model — what leaves the machine, what a session directory contains, where trust is required before a
project's files load, and where undo refuses to write — is documented in [docs/security.md](docs/security.md).
Reports that amount to "the agent did what an unattended `anu -p` / `anu run` invocation was told to do" are
working as documented: those modes deliberately run without permissions.
