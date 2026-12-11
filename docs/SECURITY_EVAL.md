# Security rules: evaluation

Measured on 2026-12-11 against DataDog's [malicious-software-packages-dataset](https://github.com/DataDog/malicious-software-packages-dataset) and popular Python repos, with [GuardDog](https://github.com/DataDog/guarddog) 3.2.0 as the baseline. Reproduce with `benchmark/security/run.py` and `benchmark/security/guarddog_run.py`; the sample lists are in `benchmark/security/*-samples.txt`.

A package or repo counts as **flagged** when it has at least one security finding of medium or high severity. Low findings are shown on the map but do not flag anything. Findings in tests, docs, examples and dev tooling are always low, because that code is not installed with the package.

## Results

Two separate samples of 100 PyPI packages published with malicious intent, one package version each, drawn at random in proportion to the dataset's discovery years (2022 to 2026). The rules were tuned on the first set and its 30 good repos. The held-out set and its 15 good repos were then run once, without changing anything.

| | Malicious caught | Good repos flagged |
| --- | --- | --- |
| Understanding, tuning set | 93 / 100 | 4 / 30 |
| Understanding, held-out set | **92 / 100** | **0 / 15** |
| GuardDog, tuning set (any `threat-*` rule) | 80 / 100 | 26 / 30 |
| GuardDog, held-out set (any `threat-*` rule) | 82 / 100 | 8 / 15 |
| GuardDog, held-out set (any rule at all) | 93 / 100 | 15 / 15 |

After the held-out run, one rule was added for reverse shells (`nc ... -e /bin/sh`, `/dev/tcp/`), which the held-out set showed was missing. That takes the held-out score to 93 / 100 with 0 / 15 good repos flagged, but the 92 above is the honest unseen number.

On the held-out set, Understanding caught 10 packages that GuardDog's threat rules missed, and GuardDog caught 1 that Understanding missed (the reverse shell above). Seven were caught by neither: four typosquats whose sample is just an empty `setup.py`, two samples with no code at all, and one package whose only payload is a dependency on another malicious package. A code scanner cannot see these; catching them needs package-name and dependency checks (see the plan).

## Fresh held-out check (2026-12-11)

After all the tuning above, a third set was drawn that nothing had been tuned on:
60 more malicious PyPI packages (none from the earlier 200; seed 2027) and 60 more popular
Python repos (search results 301 to 500, minus the 300 already used). Each was run once.

| | Result |
| --- | --- |
| Malicious caught | **55 / 60** (91.7%) |
| Good repos flagged | **5 / 60** (8.3%) |

The 5 misses and 5 flags, and why each is out of reach for rules on code, are in
`docs/LIMITS.md`.

## False alarms on 300 popular Python repos

The 45 good repos above are too few to say how often honest code gets flagged, so 300 popular Python repos were added: the top results of a GitHub search for Python repos by stars, cloned shallowly and read only, never run. Every third repo was held out (100 repos); the other 200 were used to find and fix the rules that misfired. The list is `benchmark/security/clean-python-repos.txt` and the runner `benchmark/security/clean_sweep.py`.

| Popular Python repos | Flagged before | Flagged after |
| --- | --- | --- |
| Tuning set (200) | 86 (43%) | 12 (6%) |
| Held-out set (100), run once | | **14 (14%)** |

The malware numbers did not move: 93 / 100 on both malware sets before and after.

What the fixes were, in short: findings in tests, docs, examples and CI files are low; encoded pictures, fonts, audio and keys are not "hidden data"; decoding a value that arrives at run time (an argument, a token's field) is not hiding anything; DNS lookups are not downloads; `/dev/tcp/` to localhost is not a reverse shell; a hidden PowerShell window only counts with code that fetches or runs more code; zero-width characters inside quoted text are fine; a `setup.py` that defines its own `setup()` is not a packaging script.

What the 14 held-out flags are:

- **Defensible** (6): yt-dlp and youtube-dl (extractors that talk to bare IP addresses), sqlmap (uses a request catcher for out-of-band tests, as designed), XX-Net (a DNS proxy with hard-coded resolvers), browser-use (a worker that runs code it receives over the network), Claude-BugHunter (a bare address in scope checks).
- **Install-time hooks** (1): coqui-ai/TTS replaces setup.py's build steps, which runs its own code at install.
- **False alarms** (7): deer-flow and unsloth keep known attack strings in a scanner and a lint script; superset's release script downloads and runs a checker; freqtrade asks git for its version on import; tinygrad keeps a test signature; reflex pings 1.1.1.1; Umi-OCR's Qt translation files (`.ts`, but XML, not TypeScript) were read as code.

After the held-out run, Qt translation files and well-known public DNS addresses were fixed; with those, the held-out set is at 11 / 100 (Umi-OCR, reflex and XX-Net drop out). The 14 is the honest unseen number.

## JavaScript and TypeScript

The same checks for npm packages and JS/TS repos, through the new adapter, plus rules for npm itself: `preinstall`, `install` and `postinstall` scripts and what they run (followed through `npm run` and into the files and imports a hook starts, within the same package), dependencies fetched from a web address, detached processes started at install, `eval`/`Function`/`vm` on decoded or downloaded text, javascript-obfuscator string arrays and `_0x` names, reverse shells, shell start-up files written at install, and encoded text that decodes to commands or addresses.

Malware: 100 + 100 npm packages from the same DataDog dataset, drawn the same way. Good repos: the top 120 JS/TS repos on GitHub by stars, half held out. Lists: `npm-tuning-samples.txt`, `npm-heldout-samples.txt` and `clean-js-repos.txt` in `benchmark/security/`.

| | Malicious caught | Good repos flagged |
| --- | --- | --- |
| Tuning sets | 66 / 100 | 1 / 60 (was 17 / 53 before tuning) |
| Held-out sets, run once | **62 / 100** | **4 / 60** |

The held-out good repos flagged: vscode (a VS Code task that runs on folder open, which is real), lemo-opuscar (a demo script that downloads and then runs a program), playwright (its browser-download install script loads most of the library, so all of it was treated as install code) and career-ops (an inline `postinstall` that reads one setting). The last two are fixed: install code is now followed only inside its own package and at most four steps, and an inline hook only counts when it reaches the network, runs commands or reads the whole environment. That makes the held-out set 2 / 60, with malware numbers unchanged.

Of the 38 held-out npm packages missed, about 20 are registry spam (packages published by the thousand to farm tea.xyz rewards or fill the registry, with a script that only republishes itself) and 6 have no code at all. The rest are mostly packages whose payload is in a dependency or loaded at run time. Spam and dependency payloads need registry checks, not code rules.

## Dependencies and the registry

`understanding registry` (or `analyze --registry`) looks each declared dependency up on PyPI and npm. Run on the 38 held-out npm packages the code rules missed, it flagged 8 more, mostly because npm had already replaced them with its "security holding package"; that makes the held-out npm set about 70 / 100. Spam packages that are still published look like any small package, and still slip through.

False alarms: 0 of 25 popular Python repos and 1 of 30 popular JS repos were flagged. The one was a `package.json` inside a test-fixtures folder naming an unpublished package; findings in tests, docs and examples are now shown as low, so it no longer flags the repo.

The OSV malware lookup (`api.osv.dev`) could not be reached from the session that built this, so it is tested only against a stand-in. Look-alike names found without the registry are shown as low: on 146 popular repos, 6 depended on real packages that happen to sit one letter from a popular one (`jtorch`, `efinance`).

## What the good-repo flags are

The 4 good repos flagged in the tuning set:

- **poetry** and **pydantic**: a GitHub workflow runs on `pull_request_target` and checks out the pull request's own code. This is a real, well-known risk ("pwn request"), even if these projects guard it in other ways. It is a risk to the project rather than to its users, so it is now shown as low and no longer flags a repo.
- **tqdm**: its Telegram integration posts to a Telegram bot. That is legitimate, and also the most common way stealers send data out.
- **yt-dlp**: site extractors talk to bare IP addresses and a file host.

These are reasons to read the code, not proof of anything, and that is how the map presents them.

## Caveats

- **The dataset favours GuardDog.** DataDog says most of its samples were found with GuardDog, so GuardDog's detection rate here is likely higher than it would be on malware found some other way.
- **GuardDog was run on whole repos**, tests and docs included, because that is what Understanding reads. GuardDog is built for published packages, which usually leave tests out, so its good-repo numbers would be lower on packages.
- **GuardDog's metadata rules** (typosquatting, maintainer e-mail domains) need registry access and were not part of this comparison. Only source-code rules were compared.
- **100 + 100 samples and 45 repos is small.** A difference of a few packages is within noise.
- **Precision is per repo, not per finding.** Some flagged repos have several findings and some of those are noise.
- **The 300 Python repos are popular ones**, chosen by stars. Less polished code may trip the rules more often.
- **The 114 tuning repos that were clean under the old rules were not re-run** after the JS rules were added; the held-out run covers that change.
- **npm misses are mostly spam.** DataDog labels spam packages as malicious; a code scanner cannot tell a spam package from an empty one.

## Rules

| Rule | Looks for | Severity |
| --- | --- | --- |
| SEC-INSTALL | setup.py using the network at install time (high); setup.py replacing the install step, unusual build backends (medium); setup.py starting programs or writing files (low) | high to low |
| SEC-DOWNLOAD-RUN | downloaded data passed to exec/eval or a new process; download commands run from code; hidden PowerShell, LOLBins, reverse shells, code strings that fetch and run more code; `curl \| sh` in scripts (low) | high |
| SEC-OBFUSCATED | exec/eval of decoded data; hidden addresses or commands; large encoded blobs; known obfuscators; junk-code padding | high, medium |
| SEC-IMPORT-TIME | a package module that contacts the network or starts a program as soon as it is imported | medium |
| SEC-SECRETS | stealer libraries (browser cookies, Windows password decryption); paths to SSH keys, cloud credentials, browser profiles and wallets, high when the same function sends data out, low otherwise | high, low |
| SEC-NETWORK | Discord webhooks, Telegram bots, request catchers; bare public IPs, paste sites, shorteners and tunnels when the same function sends data | medium, low |
| SEC-RECON | host or user details collected where data is sent out | medium |
| SEC-AUTORUN | VS Code tasks that run on folder open; `pull_request_target` workflows that check out the PR's code (low: the project's own risk, shown but not flagged); git hooks; make targets that download | high to low |
| SEC-HIDDEN-TEXT | bidi control characters, zero-width characters outside strings, code pushed off-screen | medium |
| SEC-OVERSIZED | Python files too big to read (medium for setup.py and `__init__.py`) | medium, low |
| SEC-BINARY | compiled programs or libraries committed with the source | low |

Likely bugs, painted orange: mutable default arguments, `is` against a literal, asserts on a tuple, duplicate dict keys, `return`/`break` in `finally`, bare `except: pass`, unreachable code, and functions silently redefined. Run on the six benchmark repos, these found one unreachable line in a Flask test fixture (written on purpose) and nothing else.
