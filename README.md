# DeepSeek Desk

A small desktop client for **chat.deepseek.com** with a local agent: it can run the
`bash` blocks DeepSeek writes on this machine and send the output back.

It does not bundle a second Electron and does not ask you to log in again — it
drives the Chrome you are already signed in with, over the DevTools protocol.

## Run

```bash
# build (uses /usr/lib/electron44, downloads only appimagetool)
./build-appimage.sh

# install to ~/Applications + add a menu entry
./install.sh

# or run straight from the build
./dist/DeepSeek-Desk-x86_64.AppImage
```

## How it connects

1. If `http://127.0.0.1:9222` is already serving a signed-in Chrome, it attaches to it.
2. Otherwise it launches Chrome with the profile copy in
   `~/.cache/deepseek-chrome-profile` (a one-time copy of `~/.config/google-chrome`;
   Chrome 136+ refuses remote debugging on the default profile directory).
3. If that profile is not signed in, the DeepSeek window is shown so you can sign in
   once — after that the chat view reconnects by itself.

Override with `DS_CDP_PORT`, `DS_PROFILE`, `DS_CHROME`.

Chrome is started with occlusion/backgrounding disabled, because DeepSeek's virtual
message list renders nothing while the tab reports itself hidden.

## Using it

- Type in the composer, Enter to send.
- Assistant replies keep their reasoning in a collapsible **Thought process** block.
- Every code block has **Copy** and **Run**; Run executes it here and prints the output.
- **Agent** switch (left rail): every new reply's `bash` block is executed and its
  stdout/stderr/exit code are posted back to DeepSeek automatically, so the model can
  work in a loop — read a file, edit it, run a test, fix what failed.
- All blocks in one reply are executed, then posted back as **one** message: a short
  index (one line per command) with the full stdout/stderr/exit codes in an attached
  `command-output-*.txt` file. The temp file is deleted once DeepSeek accepts it.
  One reply = one request; that is what keeps DeepSeek from throttling the run.
- While an attachment is still uploading, send is retried every 2 s (up to 3 min,
  `DS_UPLOAD_WAIT`) instead of losing the batch; the header shows the wait.
- If the message is not accepted (rate limit / "requests too frequent"), the app waits
  and retries with backoff instead of firing again, and shows the wait in the header.
- The transcript is append-only: DeepSeek unmounts messages that scroll out of its
  viewport, so the app merges what is visible instead of replacing the thread.
- The message list only auto-scrolls while you are already at the bottom; scroll up and
  it stays put, with a **↓ Latest** button to jump back.
- **Open DeepSeek window** raises the real Chrome tab.
- Commands run in `$HOME` with a 120 s timeout. Manual **Run** output is capped at
  4 000 characters; agent results always go out as the attached file above.

Electron does all of it; there is no extra runtime beyond the Electron 44 already on
the system.
