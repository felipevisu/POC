const http = require("node:http");

// Authorization: a valid certificate is not enough, the client must be listed here.
const ALLOWED_CLIENTS = new Set(["CN=bff.poc.test"]);

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body) + "\n");
}

http
  .createServer((req, res) => {
    const client = req.headers["x-client-dn"]; // set by nginx

    if (!ALLOWED_CLIENTS.has(client)) {
      console.log("DENIED ", client);
      return send(res, 403, { error: "Client not allowed", client });
    }

    console.log("ALLOWED", client);
    send(res, 200, { message: "Hello from the API", client });
  })
  .listen(3000, () => console.log("API listening on port 3000"));
