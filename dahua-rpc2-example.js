/**
 * Dahua RPC2 people-counting — minimal Node.js example
 *
 * Logs in to a Dahua stereo people-counting camera directly (no NVR)
 * and fetches daily entry/exit totals for the past 7 days.
 *
 * Tested on: Dahua IPC-HDW8341X-3D
 * Node.js >= 14, no npm dependencies required.
 *
 * Usage:
 *   CAMERA_HOST=10.0.0.69 CAMERA_USER=admin CAMERA_PASS=yourpassword node dahua-rpc2-example.js
 */

"use strict";

const net    = require("net");
const crypto = require("crypto");

const HOST = process.env.CAMERA_HOST || "10.0.0.69";
const PORT = parseInt(process.env.CAMERA_PORT || "80");
const USER = process.env.CAMERA_USER || "admin";
const PASS = process.env.CAMERA_PASS || "";

// ---------------------------------------------------------------------------
// Low-level HTTP over a persistent TCP socket
// ---------------------------------------------------------------------------

function tcpOpen(host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port }, () => resolve(sock));
    sock.setTimeout(15_000);
    sock.on("timeout", () => { sock.destroy(); reject(new Error("TCP connect timeout")); });
    sock.on("error", reject);
  });
}

/**
 * Read exactly one HTTP/1.1 response from a keep-alive socket.
 * Uses Content-Length so the connection stays open after this resolves.
 */
function readHttpResponse(socket) {
  return new Promise((resolve, reject) => {
    let buf = "", headersDone = false, statusCode = 0;
    let headers = {}, contentLength = -1, bodyStart = 0, settled = false;

    const cleanup = () => {
      socket.removeListener("data",  onData);
      socket.removeListener("close", onClose);
      socket.removeListener("error", onError);
    };
    const settle = (fn) => { if (!settled) { settled = true; cleanup(); fn(); } };

    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      if (!headersDone) {
        const sep = buf.indexOf("\r\n\r\n");
        if (sep === -1) return;
        bodyStart = sep + 4; headersDone = true;
        const lines = buf.slice(0, sep).split("\r\n");
        const sm = lines[0]?.match(/HTTP\/[\d.]+\s+(\d+)/);
        if (sm) statusCode = parseInt(sm[1]);
        for (const l of lines.slice(1)) {
          const ci = l.indexOf(":");
          if (ci > 0) headers[l.slice(0, ci).trim().toLowerCase()] = l.slice(ci + 1).trim();
        }
        contentLength = parseInt(headers["content-length"] ?? "-1");
      }
      if (headersDone && contentLength >= 0 && buf.length - bodyStart >= contentLength)
        settle(() => resolve({ status: statusCode, body: buf.slice(bodyStart, bodyStart + contentLength) }));
    };
    const onClose = () => settle(() => {
      if (headersDone) resolve({ status: statusCode, body: buf.slice(bodyStart) });
      else reject(new Error("Socket closed before HTTP headers received"));
    });
    const onError = (err) => settle(() => reject(new Error(`Socket error: ${err.message}`)));

    socket.on("data", onData).on("close", onClose).on("error", onError);
  });
}

async function rpc2Post(socket, path, body) {
  const text = JSON.stringify(body);
  const req = [
    `POST ${path} HTTP/1.1`,
    `Host: ${HOST}`,
    `Content-Type: application/json`,
    `Content-Length: ${Buffer.byteLength(text, "utf8")}`,
    `Connection: keep-alive`,
    "", text,
  ].join("\r\n");
  const p = readHttpResponse(socket);
  socket.write(req, "utf8");
  const res = await p;
  return JSON.parse(res.body);
}

// ---------------------------------------------------------------------------
// Auth — two-step A-MD5 on the SAME persistent socket
// ---------------------------------------------------------------------------

function md5upper(s) {
  return crypto.createHash("md5").update(s).digest("hex").toUpperCase();
}

/**
 * Open a TCP connection and log in using two-step A-MD5 challenge/response.
 *
 * KEY POINT: both login steps go to /RPC2_Login on the SAME socket.
 * The session is bound to the TCP connection — opening a new socket
 * silently invalidates the session.
 *
 * Returns { socket, sessionId }.
 */
async function login() {
  const sock = await tcpOpen(HOST, PORT);
  sock.on("error", (e) => console.error("Socket error:", e.message));

  // Step 1 — get challenge
  const s1 = await rpc2Post(sock, "/RPC2_Login", {
    method: "global.login",
    params: { userName: USER, password: "", clientType: "Web3.0" },
    id: 1, session: null,
  });
  const { realm, random } = s1.params;
  const sessionId = s1.session;
  console.log(`Challenge: realm="${realm}" random="${random}"`);

  // Step 2 — respond with hash, on the SAME socket and SAME endpoint
  const ha1      = md5upper(`${USER}:${realm}:${PASS}`);
  const password = md5upper(`${USER}:${random}:${ha1}`);

  const s2 = await rpc2Post(sock, "/RPC2_Login", {
    method: "global.login",
    params: { userName: USER, password, clientType: "Web3.0", loginType: "Direct" },
    id: 2, session: sessionId,
  });

  if (!s2.result) {
    sock.destroy();
    throw new Error(`Login rejected: ${JSON.stringify(s2)}`);
  }
  console.log("Login OK");
  return { socket: sock, sessionId };
}

// ---------------------------------------------------------------------------
// People-count report
// ---------------------------------------------------------------------------

/**
 * Fetch daily entry/exit totals for [startDate, endDate).
 *
 * Channel 1 is the standard counting channel on a standalone camera head.
 * If you queried via an NVR before, the NVR channel numbers (e.g. 5, 6)
 * do not apply here — the camera head itself always uses channel 1.
 *
 * Returns [{ date: "YYYY-MM-DD", entries: N, exits: N }].
 */
async function fetchDayTotals(socket, sessionId, startDate, endDate) {
  // Camera expects local-time strings, no timezone
  const fmt = (d) => d.toISOString().replace("T", " ").slice(0, 19);

  // startFind — creates a result set on the camera
  const found = await rpc2Post(socket, "/RPC2", {
    method: "videoStatServer.startFind",
    params: {
      Channels:   [1],
      StartTime:  fmt(startDate),
      EndTime:    fmt(endDate),
      ReportType: "Day",
      Object:     "All",
    },
    id: 10, session: sessionId,
  });

  const token = found.params?.Token;
  const total = found.params?.TotalCount ?? 0;
  console.log(`startFind: token=${token} totalCount=${total}`);
  if (total === 0) return [];

  // doFind — retrieve the rows
  const result = await rpc2Post(socket, "/RPC2", {
    method: "videoStatServer.doFind",
    params: { Token: token, BeginIndex: 0, Count: total },
    id: 11, session: sessionId,
  });

  return (result.params?.Infos ?? []).map((r) => ({
    date:    r.StartTime.slice(0, 10),
    entries: r.EnteredSubtotal ?? 0,
    exits:   r.ExitedSubtotal  ?? 0,
  }));
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

(async () => {
  const { socket, sessionId } = await login();
  try {
    const end   = new Date();
    const start = new Date(end);
    start.setDate(start.getDate() - 7);

    const rows = await fetchDayTotals(socket, sessionId, start, end);
    console.log("\nDay totals (last 7 days):");
    for (const r of rows) {
      console.log(`  ${r.date}  entries=${r.entries}  exits=${r.exits}`);
    }
  } finally {
    socket.destroy();
  }
})().catch(console.error);
