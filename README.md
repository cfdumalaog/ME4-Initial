# ME4 Initial

This is a small, local-first web service for the ME4 requirement: answer from a
folder of reference documents, optionally use the configured OpenAI-compatible
model and voice endpoints, show existing GitHub activity, and provide a safe
computer-use demo.

The UI is voice-first: an always-on browser voice loop uses mic-level VAD to
buffer speech and automatically sends the utterance after silence. The center
reactor circle responds to microphone and TTS activity, while text input remains
available as a secondary fallback.

## Run

Requires Node.js 20 or newer and no npm dependencies:

```text
node server.mjs
```

Open <http://127.0.0.1:4173>. `npm start` and `npm run check` are also available
when npm is enabled on the host.

The supplied documents belong in `reference/`. The service indexes text,
Markdown, CSV, JSON, HTML/XML, and common source files directly. It uses
`pdftotext` for PDFs and `tar`/`unzip` for DOCX/PPTX/XLSX when those utilities
are installed. Unsupported files remain visible in the file list but are not
used as context.

## Configuration

The existing `secrets.txt` is read locally, but its values are never sent to the
browser or written to logs. Environment variables override it; see
`.env.example` for names. The adapter accepts an OpenAI-compatible server root,
`/v1` root, or a full endpoint and calls chat completions, audio transcription,
and audio speech when supported by that provider.

Without a model endpoint the service still runs and returns an extractive,
source-labelled answer from the reference files. Browser Web Speech recognition
and SpeechSynthesis provide a no-server voice fallback. Optional web lookup is
off by default and can be enabled with `ME4_ENABLE_WEB_SEARCH=true`.

GitHub activity uses `GITHUB_TOKEN` (or the local `GitHub` secret) to request the
authenticated user's recent public events. The token is never returned.

Computer actions are deliberately allowlisted: the UI can plan and, after a
confirmation, open an `http(s)` URL or copy text. It does not run shell commands,
send arbitrary keystrokes, or delete files.

## Raspberry Pi notes

The server uses only Node built-ins and keeps indexing in-process, so it is
appropriate for a Pi 5 with 4 GB RAM. It binds to loopback by default. If you
need LAN access, set `HOST=0.0.0.0` and put it behind authentication/TLS on the
trusted network.
