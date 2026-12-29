const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const CERTS = process.env.CERTS_DIR || "/certs";
const API_URL = process.env.API_URL || "https://api.poc.test:8443";
const page = fs.readFileSync(path.join(__dirname, "public", "index.html"));

// The mTLS client: this is what replaces curl's --cacert, --cert and --key.
const mtlsAgent = new https.Agent({
  ca: fs.readFileSync(path.join(CERTS, "root-ca.crt")), // who we trust
  cert: fs.readFileSync(path.join(CERTS, "bff-fullchain.crt")), // who we are
  key: fs.readFileSync(path.join(CERTS, "bff.key")), // proof that it is us
});

function callApi() {
  return new Promise((resolve, reject) => {
    const req = https.get(API_URL, { agent: mtlsAgent, timeout: 5000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode, body }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("API timeout")));
    req.on("error", reject);
  });
}

// Fake login, for the POC only: no password, sessions kept in memory.
const sessions = new Set();
const COOKIE = "session";

function getSession(req) {
  const match = (req.headers.cookie || "").match(/(?:^|;\s*)session=([^;]+)/);
  return match && sessions.has(match[1]) ? match[1] : null;
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body) + "\n");
}

async function handle(req, res) {
  const route = `${req.method} ${req.url}`;

  if (route === "GET /") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(page);
  }

  if (route === "POST /login") {
    const id = randomUUID();
    sessions.add(id);
    return sendJson(res, 200, { message: "Logged in" }, {
      "Set-Cookie": `${COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/`,
    });
  }

  if (route === "POST /logout") {
    sessions.delete(getSession(req));
    return sendJson(res, 200, { message: "Logged out" }, {
      "Set-Cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
    });
  }

  if (route === "GET /bff/hello") {
    // User check: happens here, before the API is ever called.
    if (!getSession(req)) return sendJson(res, 401, { error: "Not logged in" });

    try {
      const api = await callApi();
      console.log("API answered", api.status);
      if (api.status !== 200) return sendJson(res, 502, { error: `API refused the BFF (${api.status})` });
      return sendJson(res, 200, JSON.parse(api.body));
    } catch (err) {
      console.error("API call failed:", err.message);
      return sendJson(res, 502, { error: "Could not reach the API" });
    }
  }

  sendJson(res, 404, { error: "Not found" });
}

http.createServer(handle).listen(3001, () => console.log("BFF listening on port 3001"));
