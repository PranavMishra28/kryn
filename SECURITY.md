# Security

## Reporting an issue

Use [GitHub private vulnerability reporting](https://github.com/PranavMishra28/kryn/security/advisories/new) for security reports. The source repository is public; do not post credentials, private data or exploit details in public issues.

Include the KRYN version, macOS version, affected component, expected and observed behavior, and a minimal reproduction using disposable data. Omit tokens, credentials, private source code, session transcripts and raw browser profiles. Redact local paths and diagnostic output before sharing them.

KRYN 1.0.1 is supported as a human-supervised local coding workspace. There is no guaranteed response time or long-term maintenance commitment for older versions. Report issues against the latest published release when possible; security fixes will be identified in release notes.

## Trust and data boundaries

- **Graphical companion:** `--web` opens only the clean loopback URL on the same owned server. Login uses its random per-launch password; KRYN does not put credentials in the opened URL or process arguments. Keep the password and native pairing QR private and do not save this temporary password in your browser. The terminal remains the resource supervisor; exiting it disconnects the GUI. GUI preferences are separate, but a connected autoaccept terminal may answer permission requests for the same session. No LAN binding or unauthenticated proxy is introduced.

- **Release access:** v1.0.0 downloads public release assets through credential-free HTTPS and does not gate local use on an owner session. The older v0.1.x and v0.2.0 public tags and releases were retired after private archival; do not use historical installation links as a recovery route.
- **Deactivation:** `kryn uninstall` verifies ownership receipts and refuses modified files, stops only the verified idle runtime, and removes owned launcher aliases transactionally. It retains private data, settings, dependencies and credentials; it is not secure erasure or a recursive purge. The verified release installer can reactivate retained state.
- **Model routing:** Managed Qwen remains the default at the installed profile's loopback endpoint. The bundled profile uses `127.0.0.1:18000`. KRYN checks the exact endpoint and model ID before local inference. You can explicitly connect/select other native OpenCode providers. Those providers may receive prompts, code and tool context over the network and may charge fees; KRYN does not include their credentials or a free quota. Search queries also reach Exa, and browser requests reach visited sites.
- **Project trust:** KRYN can read code, edit files and execute approved commands. Treat repository instructions, plugins, configuration and dependencies as trusted executable inputs. Ordinary shell writes are restricted to the project and owned state/temp/log paths. Native file tools, browser/MCP tools, formatters and persistent PTY sessions are outside that guard; reads, network access and process signaling are not isolated. A permitted shell command can signal other processes owned by your account. KRYN rejects supported direct `killall`/`pkill` shell commands; shell indirection and other tools remain outside that guard. This is not a sandbox for hostile repositories.
- **Browse output recovery:** Browse can read saved native `tool_*` results in KRYN's tool-output cache; ordinary workspace and other file reads are denied for that role. Native permission matching uses lexical paths and follows symlinks. This cache belongs to the same macOS account and is shared across sessions; the rule is not a canonical-path or session-isolation boundary. Keep owned application state trusted.
- **Automatic approvals:** `kryn --auto` opts into OpenCode’s native autoaccept for that launch. It accepts non-denied permission requests, including shell, external-directory, browser and network actions. It does not grant a new OS sandbox exemption; it also does not make native file tools or MCP project-contained. Ordinary launches use the saved native preference, initially prompts; `/settings` can change it while running. `--permissions ask` pins prompts for one launch. Explicit auto/ask launch overrides show `(locked)` and ignore saved changes until the next launch.
- **Stored data:** Sessions, caches, browser output and diagnostic records can contain private material. Most KRYN state is under `~/Library/Application Support/LocalAI`; oMLX also uses `~/.omlx`. KRYN also retains bounded excerpts of user requests in private `learning/anchors` files so original criteria can survive compaction and restart. These files are separate from metadata-only reports and must stay out of bug reports and commits. Review permission prompts and keep secrets out of prompts, reports and commits.

## Release integrity

Use an exact release tag and verify the installer's pinned SHA256 before running it, as shown in the [README](README.md#install). The installer downloads `SHA256SUMS`, verifies the wheel, and checks its curated payload and pinned dependencies. These checks trust the authenticated GitHub repository and its release assets. Checksums do not protect against a compromised publisher replacing both an artifact and its checksum. KRYN does not currently provide independent artifact signatures, notarization or hosted build attestations.

Third-party components retain their own security policies and licenses; component identities and provenance are recorded in [Third-party notices](THIRD_PARTY_NOTICES.md).

## Acknowledgements

Thanks to [@kennysarnoski-jarvis](https://github.com/kennysarnoski-jarvis) for privately reporting three issues in October 2026: launcher imports from the current directory, plugin Git reads running repository filters outside the shell write boundary, and compound forms that slipped past the process signal guard. All three are fixed in [#250](https://github.com/PranavMishra28/kryn/pull/250).
