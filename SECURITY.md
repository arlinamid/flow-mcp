# Security

## Reporting a problem

On [arlinamid/flow-mcp](https://github.com/arlinamid/flow-mcp), use **Security** → **Report a vulnerability**
when private reporting is available. If that option is unavailable, open an issue asking the maintainer
for a private reporting channel. Keep the vulnerability details and any credentials out of the public issue.

Please include what you found, how to reproduce it, and which version (`package.json`) or commit you used.

## What flow-mcp has access to

flow-mcp drives Google Flow in a **dedicated Chrome profile** (`~/.flow-mcp/chrome-profile`), and you sign in to it
yourself. Anyone who can run code as your user can use that signed-in session and your Flow credits, just as they
could with any browser profile. flow-mcp never asks for, stores or types your Google password.

- **Studio panel:** a local web server on `127.0.0.1:8787`. The page and tool routes need the token from
  `~/.flow-mcp/token`. The unauthenticated `/api/health` route reports the process version, PID, start time, build time and kind. The
  server runs in a background process (the Flow driver) started by the first app that needs Flow; it stops 10 minutes
  after the last app has gone. `/api/handoff`, which restarts it on a newer build, needs the token like every other route.
  On Windows it is started through WMI, and the starting app's environment is handed to it in a file in `~/.flow-mcp`
  (owner-only permissions) that it deletes as soon as it has read it.
  Requests with a foreign `Host` header are refused. Keep that port on loopback.
- **Spending:** generating video, editing, extending and continuing spend Flow credits. In apps that support approval
  prompts, you approve every spend yourself. Elsewhere, `max_credits` caps each job, and edits need an explicit
  acknowledgement.
- **Files:** downloads land in `~/.flow-mcp/downloads` and your output folder. Your own `Downloads` folder is only a
  fallback: a file is taken from there only if it appeared after the download started and is a picture, a video or
  a ZIP, and it is **copied**, never moved. "Move to Trash" in the panel only touches files inside the output folder.
- **Keys:** a Google AI Studio key (optional, for narration) is stored in `~/.flow-mcp/gemini-key` with owner-only
  permissions. It is entered in the panel and never passes through the AI assistant.
- **Uploads:** flow-mcp never answers Flow's "Rights to use this video" question for you.
- **Updates:** `flow_update` runs `git fetch` to check, and only after you approve it, `git pull --ff-only`, `npm install`
  (only when the dependencies changed) and `npm run build` from the branch your copy already follows. Nothing updates
  by itself, and the panel's Update button asks first too.

## Supported versions

Only the latest release gets fixes.
