# Dahua Stereo People-Counting Cameras — RPC2 API Notes

Practical notes on querying people-count statistics from **Dahua IPC-HDW8341X-3D** (and similar stereo counting cameras) directly via their JSON-RPC2 HTTP API — no NVR, no SDK required.

## Camera model

Tested on:
- **Dahua IPC-HDW8341X-3D** (stereo fisheye people counter, 2018-era firmware)
- Queried as standalone camera heads over a local network

Likely applicable to other Dahua stereo counting heads on similar firmware generations.

---

## The RPC2 API

Dahua cameras expose a JSON-RPC2 API on port 80. Two endpoints are relevant:

| Endpoint | Purpose |
|---|---|
| `POST /RPC2_Login` | Authentication (both challenge step and response step) |
| `POST /RPC2` | All other method calls after login |

### Critical: sessions are tied to the TCP connection

The camera's firmware binds the RPC2 session to the specific TCP socket it was established on. **Both the challenge request and the credential response must be sent on the same open socket.** Opening a new connection to `/RPC2` silently fails — even with a valid session ID.

Use `Connection: keep-alive` and hold the socket open between requests. A raw `net.Socket` (Node.js) works well for this.

---

## Authentication — two-step A-MD5 challenge/response

### Step 1 — get challenge (on the socket you'll keep open)

```
POST /RPC2_Login HTTP/1.1
Content-Type: application/json
Connection: keep-alive

{
  "method": "global.login",
  "params": { "userName": "admin", "password": "", "clientType": "Web3.0" },
  "id": 1,
  "session": null
}
```

Response:
```json
{
  "session": "abc123...",
  "params": {
    "realm": "Login to ....",
    "random": "xxxxxxxxxxxxxxxx",
    "authorization": "<sha1-hash>"
  }
}
```

- `realm` and `random` are used to build the password hash
- `authorization` is the camera's stored `SHA1(username:realm:password)` — useful when debugging wrong-password rejections

### Step 2 — send credential (on the **same socket**)

```
ha1  = MD5(username + ":" + realm + ":" + password).toUpperCase()
hash = MD5(username + ":" + random + ":" + ha1).toUpperCase()
```

```
POST /RPC2_Login HTTP/1.1   ← /RPC2_Login again, not /RPC2
Content-Type: application/json
Connection: keep-alive

{
  "method": "global.login",
  "params": {
    "userName": "admin",
    "password": "<computed hash>",
    "clientType": "Web3.0",
    "loginType": "Direct"
  },
  "id": 2,
  "session": "<session from step 1>"
}
```

On success: `{ "result": true, ... }`

> **Note:** step 2 also goes to `/RPC2_Login`, not `/RPC2`. This matches the browser's behaviour. Some older firmware variants accept `/RPC2` for step 2 — try `/RPC2_Login` first.

### Login lockout

After ~5 failed attempts the camera locks the account for **5 minutes** (`remainLockSecond: 300`).  
Every further failed attempt resets the timer. If your client is restarting in a loop, the lockout never clears — stop all connection attempts and wait the full 5 minutes before retrying.

---

## Fetching people-count statistics

The service is `videoStatServer`, using a startFind / doFind pattern.

### Day totals

```json
// 1. startFind
{
  "method": "videoStatServer.startFind",
  "params": {
    "Channels":   [1],
    "StartTime":  "2024-01-15 00:00:00",
    "EndTime":    "2024-01-18 00:00:00",
    "ReportType": "Day",
    "Object":     "All"
  },
  "id": 10,
  "session": "<session-id>"
}
// Response: { "params": { "Token": 42, "TotalCount": 3 } }

// 2. doFind
{
  "method": "videoStatServer.doFind",
  "params": { "Token": 42, "BeginIndex": 0, "Count": 100 },
  "id": 11,
  "session": "<session-id>"
}
```

Each result row:
```json
{
  "StartTime":        "2024-01-15 00:00:00",
  "EndTime":          "2024-01-16 00:00:00",
  "EnteredSubtotal":  432,
  "ExitedSubtotal":   388,
  "Channel":          1
}
```

**These are absolute day totals** — not incremental. Each row is the full day count regardless of when you query.

### Hourly breakdowns

Same call with `"ReportType": "Hour"` and a narrower time window.

### Channel numbering

On a standalone camera head the counting channel is almost always **channel 1** (the local device channel), regardless of what channel number an NVR assigns to it. If you previously used an NVR with channels 5 or 6, those are NVR virtual channels — the camera head itself always uses channel 1.

---

## Key gotchas

| Issue | Detail |
|---|---|
| Session tied to TCP socket | Both login steps and all subsequent calls must share the same open socket. |
| Step 2 goes to /RPC2_Login | Both auth steps use `/RPC2_Login`. Only post-login calls use `/RPC2`. |
| 5-minute lockout | ~5 failed logins → 300-second lockout. Each new attempt resets the timer. Stop and wait. |
| Socket drop mid-fetch | Camera occasionally drops the socket during `doFind`. Reconnect and retry — data is unaffected. |
| NVR vs camera credentials | NVR admin password ≠ camera head admin password. They are set independently. |
| Time strings are local time | Camera uses `"YYYY-MM-DD HH:MM:SS"` in local time with no timezone. Normalise on receipt if your system spans DST transitions. |

---

## Direct camera vs NVR

The cameras can be queried directly over a local network — no NVR required. Point your client at each camera head's IP address, use channel 1, and use the camera's own credentials.

See [`dahua-rpc2-example.js`](dahua-rpc2-example.js) for a complete working Node.js example.
