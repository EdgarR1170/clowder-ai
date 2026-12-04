# UU Remote Portrait Workspace

[中文说明](README.md)

A standard Clowder AI plugin (`official.uu-remote`) tailored for streaming Clowder to your phone over NetEase UU Remote. When enabled, it serves a portrait-optimized `/remote` workspace on `127.0.0.1` loopback and adds a sidebar entry with live attention badges so you can inspect cat runs, approve requests safely, and send instructions one-handed without disrupting your desktop layout.

## Key Capabilities

1. **Non-destructive Portrait Companion Window**: Launches an independent `430×932` chromeless app window (`http://127.0.0.1:48125/remote`) so your multi-pane desktop workspace stays untouched while UU Remote captures a crisp 9:19.5 portrait view.
2. **Top-Anchored Composer (No Soft-Keyboard Occlusion)**: Because a mobile streaming client's virtual keyboard covers the bottom ~42% of the phone display without shrinking the host browser viewport, `/remote` anchors its active composer in the upper 56% of the screen with server-truth routing preview and tap-to-mention `@cat` pills.
3. **Zero-Typing Quick Chips & Hold-to-Approve Safety**: One-tap bottom progression chips handle everyday nudges without typing, while pending approvals require a `0.6s` press-and-hold progress ring to prevent accidental swipe taps over video streams.

## Security & Privacy Boundary

- **Strict Loopback Binding**: Listens exclusively on `127.0.0.1` (default port `48125`), never `0.0.0.0`. Remote transport encryption and device authentication remain owned by NetEase UU Remote.
- **Local CSRF & Rebinding Guards**: Validates `Host`, `Origin`, and a per-boot random CSRF token on every write request.
- **Physical Privacy**: Enable UU Remote's **Privacy Screen (Host Black Screen)** when controlling your PC away from your desk.

## Configuration

- **`port`**: Loopback port (default `48125`, `1024–65535`, excluding Clowder and Redis reserved ports). Updates hot-reload automatically.
- **`holdToApproveMs`**: Hold duration in milliseconds before an approval write fires (default `600`; `0` switches to a two-step confirmation bar).
- **`quickPhrases`**: Comma-separated quick progression chips displayed in the bottom thumb bar.
- **Open Portrait Companion Window**: Opens `http://127.0.0.1:<port>/remote` in a `430×932` Edge/Chrome app window.
